import { clientUpdateRequired } from "../web/device-versions.js";
import { ComputerImageReads } from "./imageReads.js";
import { Capabilities, type liveChannel } from "./channel.js";
import { randomBytes, randomUUID } from "node:crypto";
import { serve, type ServerWebSocket } from "bun";
import { raceWithAbort } from "../files/cancel.js";
import type { Logger } from "../logger.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import { DeviceError } from "./errors.js";

const MESSAGE_BYTES = 16 * 1024 * 1024;
export const DEVICE_FRAME_BYTES = Math.ceil((MESSAGE_BYTES + 16) / 3) * 4;
type Reply = { id: string; ok: boolean; size?: number; folder?: string; data?: string; end?: boolean; packet?: unknown; executorError?: unknown };
type Operation = { action: "prepare" | "open" | "write" | "stat" | "key" | "preview" | "snapshot" | "upload" | "publish" | "discard-upload"; mode: DeviceWorkspace["mode"]; folder: string;
  stage?: boolean; snapshot?: string; snapshotSha256?: string; session?: string; peer?: string; path?: string; data?: string; offset?: number; end?: boolean; limit?: number };
type Control = { action: "refresh" | "update-client" | "update-codex" };
type Session = { packet(value: unknown): void; fail(error: DeviceError): void };

// A resumed App Server can append a read grant for its own temporary
// executable shim. That directory belongs to the server, never to the PC.
// Keep the client's exact Auto policy check intact and only remove this grant.
type SandboxEntry = { access?: string; path?: { type?: string; path?: string } };
function stripServerShim(filesystem?: { type?: string; entries?: SandboxEntry[] }) {
  if (filesystem?.type !== "restricted" || !Array.isArray(filesystem.entries)) return;
  filesystem.entries = filesystem.entries.filter(entry =>
    !(entry?.access === "read" && entry.path?.type === "path" && typeof entry.path.path === "string"
      && /^file:\/\/\/.*\/bot-device-codex-[\w-]+\/tmp\/arg0-[\w-]+\/codex-arg0[\w-]+$/.test(entry.path.path)));
}
type CloseReason = "heartbeat" | "transport" | "access" | "revoked" | "replaced" | "protocol" | "shutdown" | "peer" | "authorization";

// A device can reconnect while an earlier inference is still finishing.
// Keep only its cancellation handles, independent of the live socket.
export class OfflineTurns {
  private readonly turns = new Map<string, Map<AbortController, string>>();

  register(id: string, connectionId: string, turn: AbortController) {
    const group = this.turns.get(id) ?? new Map<AbortController, string>();
    this.turns.set(id, group);
    group.set(turn, connectionId);
    return () => {
      group.delete(turn);
      if (!group.size && this.turns.get(id) === group) this.turns.delete(id);
    };
  }

  cancel(id: string, error: DeviceError, connectionId?: string) {
    const group = this.turns.get(id);
    if (!group) return;
    for (const [turn, origin] of group) {
      if (connectionId !== undefined && origin !== connectionId) continue;
      group.delete(turn);
      turn.abort(error);
    }
    if (!group.size) this.turns.delete(id);
  }

  close() {
    for (const id of this.turns.keys()) this.cancel(id, new DeviceError("disconnected"));
  }
}

export class DeviceConnection {
  private readonly pending = new Map<string, (reply: Reply) => void>();
  private readonly streams = new Map<string, Session>();
  private readonly closed = new AbortController();
  private transportLost = false;
  private offlineTurns?: OfflineTurns;
  readonly signal = this.closed.signal;
  private timer?: ReturnType<typeof setInterval>;
  private socket?: Pick<ServerWebSocket, "sendText" | "ping" | "close">;
  private lastSeen = Date.now();
  private missed = 0;

  autoEnabled = false;
  fullEnabled = false;
  windowsSandbox?: DeviceWorkspace["windowsSandbox"];

  constructor(readonly id: string, readonly userId: number,
    private readonly auth: ReturnType<typeof liveChannel> & { platform?: DeviceWorkspace["platform"] },
    private readonly logger?: Pick<Logger, "debug" | "warn">) {}

  readonly connectionId = randomUUID();
  private onReady?: (unlink: boolean) => void;
  private handshakeTimeout?: ReturnType<typeof setTimeout>;
  private capabilities?: ReturnType<typeof Capabilities.parse>;
  get verifiedToolImageSnapshots() { return this.capabilities?.verifiedToolImageSnapshots === true; }
  get uploadRevisions() { return this.capabilities?.uploadRevisions === true; }
  get updateRequired() { return !!this.capabilities && clientUpdateRequired(this.capabilities.clientVersion); }
  get verified() { return !!this.capabilities; }
  get busy() { return !!(this.streams.size || this.pending.size); }

  status() {
    const caps = this.capabilities;
    return { online: true, autoEnabled: this.autoEnabled, fullEnabled: this.fullEnabled, verified: this.verified,
      connectionId: this.connectionId, busy: this.busy, clientVersion: caps?.clientVersion, codexVersion: caps?.codexVersion || undefined,
      clientUpdate: !!caps?.clientUpdate, codexUpdate: !!caps?.codexUpdate };
  }

  // Only a client which answered this fresh challenge may replace an existing connection.
  authenticate(socket: NonNullable<DeviceConnection["socket"]>, ready: (unlink: boolean) => void) {
    this.socket = socket;
    this.onReady = ready;
    this.handshakeTimeout = setTimeout(() => this.close(1008, "protocol"), 15_000);
    if (!socket.sendText(this.auth.challenge)) this.close(1011, "transport");
  }

  connect(socket: NonNullable<DeviceConnection["socket"]>, allowed: () => Promise<boolean>, offlineTurns = new OfflineTurns()) {
    this.socket = socket;
    this.offlineTurns = offlineTurns;
    this.pong();
    let checking = false;
    this.timer = setInterval(() => {
      // Count pings actually sent. A delayed server timer after a pause must
      // give the peer a chance to respond before treating it as disconnected.
      if (this.missed >= 3 && Date.now() - this.lastSeen >= 60_000) return this.close(1001, "heartbeat");
      this.missed++;
      try { socket.ping(); } catch { return this.close(1011, "transport"); }
      if (checking) return;
      checking = true;
      void allowed().then(ok => {
        if (!ok) this.close(1008, "access");
      }).catch(() => this.close(1011, "authorization")).finally(() => { checking = false; });
    }, 20_000);
  }

  pong() { this.lastSeen = Date.now(); this.missed = 0; }

  close(code = 1001, reason: CloseReason = "shutdown") {
    const transportLost = reason === "peer" || reason === "heartbeat" || reason === "transport";
    const failure = new DeviceError(reason === "revoked" || reason === "access" ? reason : reason === "protocol" ? "invalid" : "disconnected");
    // A late close can still end turns from this socket. Only revocation
    // and confirmed loss of access apply across different connections.
    if (!transportLost) {
      const deviceWide = reason === "revoked" || reason === "access";
      this.offlineTurns?.cancel(this.id, failure, deviceWide ? undefined : this.connectionId);
    }
    if (this.signal.aborted) return;
    clearTimeout(this.handshakeTimeout);
    clearInterval(this.timer);
    if (reason === "revoked" && this.verified) {
      try { this.socket?.sendText(this.auth.channel.encode('{"action":"revoke"}')); } catch { /* peer has gone */ }
    }
    // No peer-provided text, commands, credentials, filenames or user identifiers.
    this.logger?.[this.pending.size || this.streams.size || reason === "heartbeat" || reason === "protocol" ? "warn" : "debug"](
      "computer connection closed", { reason, code, idleMs: Date.now() - this.lastSeen, missed: this.missed,
        sessions: this.streams.size, pending: this.pending.size });
    this.transportLost = transportLost;
    this.closed.abort(failure);
    this.streams.clear();
    if (reason !== "peer") this.socket?.close(code);
  }

  receive(raw: string) {
    this.signal.throwIfAborted();
    if (this.onReady && raw.length > 2048) throw new DeviceError("invalid");
    const plain = this.auth.channel.decode(raw);
    if (Buffer.byteLength(plain) > MESSAGE_BYTES) throw new DeviceError("oversized");
    // A locally initiated disconnect proves ownership with the same fresh
    // encrypted challenge. Never advertise that socket as a runnable PC.
    if (this.onReady && plain === '{"action":"disconnect"}') {
      const ready = this.onReady;
      this.onReady = undefined;
      ready(true);
      return;
    }
    const message = JSON.parse(plain);
    if (this.onReady || message.action === "capabilities") {
      const caps = Capabilities.parse(message);
      const windows = this.auth.platform === "windows";
      if (this.id && windows !== !!caps.sandbox) throw new DeviceError("invalid");
      this.capabilities = caps;
      // Keep the authenticated control channel available for updates and unpairing.
      this.autoEnabled = !this.updateRequired;
      this.windowsSandbox = caps.sandbox || undefined;
      this.fullEnabled = !this.updateRequired && caps.full;
      this.pong();
      clearTimeout(this.handshakeTimeout);
      const ready = this.onReady;
      this.onReady = undefined;
      ready?.(false);
      return;
    }
    const reply: Reply = message;
    if (typeof reply.id !== "string") throw new Error("Malformed device reply.");
    this.pong();
    if (reply.executorError !== undefined) {
      // A failed child belongs to one invocation. A late report from an
      // already-closed session must not affect any other command or turn.
      const reason = reply.executorError;
      this.streams.get(reply.id)?.fail(new DeviceError(reason === "closed" || reason === "sandbox" ? reason : "invalid"));
    } else if (reply.packet !== undefined) this.streams.get(reply.id)?.packet(reply.packet);
    else if (typeof reply.ok === "boolean") this.pending.get(reply.id)?.(reply);
    else throw new Error("Invalid computer response.");
  }

  confirmDisconnect() {
    if (this.signal.aborted) return;
    this.send({ action: "revoke" });
    this.close(1000, "shutdown");
  }

  private send(message: object) {
    this.signal.throwIfAborted();
    const frame = JSON.stringify(message);
    if (Buffer.byteLength(frame) > MESSAGE_BYTES) throw new DeviceError("oversized");
    try {
      // Bun returns -1 when a message entered the backpressure queue.
      if (this.socket?.sendText(this.auth.channel.encode(frame))) return;
    } catch { /* Treat transport failures like a dropped frame. */ }
    this.close(1011, "transport");
    this.signal.throwIfAborted();
  }

  async request(op: Operation | Control, signal?: AbortSignal) {
    if (this.updateRequired && op.action !== "update-client") throw new DeviceError("outdated");
    const id = randomUUID();
    const timeout = AbortSignal.timeout(30_000);
    const active = AbortSignal.any([this.signal, timeout, ...(signal ? [signal] : [])]);
    active.throwIfAborted();
    const result = new Promise<Reply>(resolve => this.pending.set(id, resolve));
    try {
      this.send({ id, ...op });
      const reply = await raceWithAbort(result, active);
      if (!reply.ok && op.action.startsWith("update-")) throw new DeviceError("busy");
      if (!reply.ok) throw new DeviceError(op.action === "open" ? "startup" : "folder");
      return reply;
    } catch (error) {
      if (timeout.aborted && active.reason === timeout.reason) {
        this.logger?.warn("computer request timed out", { action: op.action, idleMs: Date.now() - this.lastSeen });
        throw new DeviceError("timeout");
      }
      throw error;
    } finally { this.pending.delete(id); }
  }

  cancel(session: string) {
    if (this.signal.aborted) return;
    try { this.send({ id: randomUUID(), action: "close", session }); }
    catch { /* A disconnected client already discards the session. */ }
  }

  // App Server is a WebSocket client. Only this invocation holds the random bearer.
  // The desktop dials out, so the computer never needs a listening port.
  async withExecutor<T>(device: DeviceWorkspace, signal: AbortSignal | undefined,
    operation: (endpoint: { execServerUrl: string; authBearerToken: string; signal: AbortSignal; imageReads?: ComputerImageReads; turnStarted(notify: () => void): void }) => Promise<T>) {
    this.signal.throwIfAborted();
    const imageReads = new ComputerImageReads(device);
    const sessions = new Map<string, ServerWebSocket<RelayData> | undefined>();
    const authBearerToken = randomBytes(32).toString("base64url");
    const lost = new AbortController();
    const active = signal ? AbortSignal.any([lost.signal, signal]) : lost.signal;
    active.throwIfAborted();
    const connection = this;
    let notifyOffline: (() => void) | undefined;
    let unregisterOffline: (() => void) | undefined;
    let offline = false;
    const disconnected = () => {
      // Only a running inference can continue without the computer. Preserve
      // hard stops on revocation, policy failure, replacement and shutdown.
      if (!notifyOffline || !this.transportLost || active.aborted) return lost.abort(this.signal.reason);
      offline = true;
      unregisterOffline = this.offlineTurns?.register(this.id, this.connectionId, lost);
      this.logger?.warn("computer turn continuing offline", { platform: device.platform, mode: device.mode });
      notifyOffline();
      // End in-flight commands without inventing exit codes or retrying them.
      for (const socket of sessions.values()) socket?.close(1011);
    };
    const release = (session: string) => {
      if (!sessions.delete(session)) return;
      this.streams.delete(session);
      this.cancel(session);
    };
    const relay = serve({
      hostname: "127.0.0.1", port: 0, development: false,
      async fetch(request, server) {
        if (sessions.size >= 8 || active.aborted || request.headers.has("origin")
          || request.headers.get("authorization") !== "Bearer " + authBearerToken) return new Response(null, { status: 403 });
        const session = randomUUID();
        sessions.set(session, undefined);
        // The App Server reconnects to resume its exec-server session. A
        // rejected HTTP upgrade causes repeated retries. Accept the authenticated
        // socket and reject the RPC instead, without opening a new executor.
        if (offline) {
          if (server.upgrade(request, { data: { session } })) return;
          release(session);
          return new Response(null, { status: 503 });
        }
        const failed = new AbortController();
        const fail = (error: DeviceError) => {
          if (offline || !sessions.has(session)) return;
          const socket = sessions.get(session);
          connection.logger?.warn("computer executor ended", { reason: error.reason, platform: device.platform,
            mode: device.mode, phase: socket ? "connected" : "opening" });
          release(session);
          failed.abort(error);
          if (!sessions.size) lost.abort(error);
          socket?.close(1011);
        };
        // Register before sending open. A short-lived child may exit in the
        // gap between the desktop's acknowledgement and our local upgrade.
        connection.streams.set(session, {
          fail,
          packet(packet) {
            const socket = sessions.get(session);
            if (!socket || !packet || typeof packet !== "object") return fail(new DeviceError("invalid"));
            imageReads.reply(session, packet);
            try { if (!socket.sendText(JSON.stringify(packet))) fail(new DeviceError("closed")); }
            catch { fail(new DeviceError("closed")); }
          },
        });
        const opening = AbortSignal.any([active, failed.signal]);
        try {
          await connection.request({ action: "open", mode: device.mode, folder: device.folder, session }, opening);
          if (!opening.aborted) {
            if (server.upgrade(request, { data: { session } })) return;
            fail(new DeviceError("closed"));
          }
        } catch (error) {
          if (!opening.aborted) fail(error instanceof DeviceError ? error : new DeviceError("startup"));
        }
        release(session);
        return new Response(null, { status: 503 });
      },
      websocket: {
        data: {} as RelayData,
        maxPayloadLength: MESSAGE_BYTES, backpressureLimit: MESSAGE_BYTES * 2,
        closeOnBackpressureLimit: true, idleTimeout: 0,
        open(socket) { sessions.set(socket.data.session, socket); },
        message(socket, raw) {
          if (active.aborted) return;
          const stream = connection.streams.get(socket.data.session);
          try {
            const packet = JSON.parse(raw.toString());
            if (offline) {
              if (typeof packet.id === "number" || typeof packet.id === "string") {
                socket.sendText(JSON.stringify({ id: packet.id, error: { code: -32603,
                  message: "Paired computer disconnected. Computer access is unavailable for this turn. Any unconfirmed command outcome is unknown. Do not repeat it." } }));
              }
              return;
            }
            if (!stream) return;
            // A PC is untrusted. Never let it register MCP servers or inject host configuration.
            if (packet.method === "environmentConfig/read") {
              socket.sendText(JSON.stringify({ id: packet.id, result: { userHomeDir: null, codexHomeDir: "file:///.codex", hostname: null,
                config: { layers: [], cloudInsertionIndex: 0 }, requirements: { layers: [], cloudInsertionIndex: 0 } } }));
              return;
            }
            if (device.mode === "auto") stripServerShim(packet.params?.sandbox?.permissions?.file_system);
            imageReads.request(socket.data.session, packet);
            connection.send({ id: socket.data.session, action: "packet", packet });
          } catch (error) { stream?.fail(error instanceof DeviceError ? error : new DeviceError("invalid")); }
        },
        close(socket) { release(socket.data.session); },
      },
    });
    this.signal.addEventListener("abort", disconnected, { once: true });
    try {
      return await raceWithAbort(operation({ execServerUrl: "ws://127.0.0.1:" + relay.port, authBearerToken, signal: active, imageReads,
        turnStarted(notify) { notifyOffline = notify; } }), active);
    } finally {
      this.signal.removeEventListener("abort", disconnected);
      unregisterOffline?.();
      for (const session of sessions.keys()) release(session);
      await relay.stop(true);
    }
  }
}

type RelayData = { session: string };

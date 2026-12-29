import { randomBytes, randomUUID } from "node:crypto";
import { serve, type ServerWebSocket } from "bun";
import { raceWithAbort } from "../files/cancel.js";
import type { Logger } from "../logger.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import { DeviceError } from "./errors.js";

export const DEVICE_FRAME_BYTES = 16 * 1024 * 1024;
type Reply = { id: string; ok: boolean; size?: number; folder?: string; data?: string; end?: boolean; packet?: unknown; executorError?: unknown };
type Operation = { action: "prepare" | "open" | "write" | "stat" | "key" | "preview" | "upload"; mode: DeviceWorkspace["mode"]; folder: string;
  session?: string; peer?: string; path?: string; data?: string; offset?: number; end?: boolean; limit?: number };
type Session = { packet(value: unknown): void; fail(error: DeviceError): void };
type CloseReason = "heartbeat" | "transport" | "access" | "revoked" | "replaced" | "protocol" | "shutdown" | "peer" | "authorization";

export class DeviceConnection {
  private readonly pending = new Map<string, (reply: Reply) => void>();
  private readonly streams = new Map<string, Session>();
  private readonly closed = new AbortController();
  readonly signal = this.closed.signal;
  private timer?: ReturnType<typeof setInterval>;
  private socket?: Pick<ServerWebSocket, "sendText" | "ping" | "close">;
  private lastSeen = Date.now();
  private missed = 0;

  constructor(readonly id: string, readonly userId: number, readonly autoEnabled: boolean,
    readonly windowsSandbox?: DeviceWorkspace["windowsSandbox"], readonly fullEnabled = false,
    private readonly logger?: Pick<Logger, "debug" | "warn">) {}

  connect(socket: NonNullable<DeviceConnection["socket"]>, allowed: () => Promise<boolean>) {
    this.socket = socket;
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
    if (this.signal.aborted) return;
    clearInterval(this.timer);
    // No peer-provided text, commands, credentials, filenames or user identifiers.
    this.logger?.[this.pending.size || this.streams.size || reason === "heartbeat" || reason === "protocol" ? "warn" : "debug"](
      "computer connection closed", { reason, code, idleMs: Date.now() - this.lastSeen, missed: this.missed,
        sessions: this.streams.size, pending: this.pending.size });
    const failure = reason === "revoked" || reason === "access" ? reason : reason === "protocol" ? "invalid" : "disconnected";
    this.closed.abort(new DeviceError(failure));
    this.streams.clear();
    if (reason !== "peer") this.socket?.close(code);
  }

  receive(raw: string) {
    const reply: Reply = JSON.parse(raw);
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

  private send(message: object) {
    this.signal.throwIfAborted();
    const frame = JSON.stringify(message);
    if (Buffer.byteLength(frame) > DEVICE_FRAME_BYTES) throw new DeviceError("oversized");
    try {
      // Bun returns -1 when a message entered the backpressure queue.
      if (this.socket?.sendText(frame)) return;
    } catch { /* Treat transport failures like a dropped frame. */ }
    this.close(1011, "transport");
    this.signal.throwIfAborted();
  }

  async request(op: Operation, signal?: AbortSignal) {
    const id = randomUUID();
    const timeout = AbortSignal.timeout(30_000);
    const active = AbortSignal.any([this.signal, timeout, ...(signal ? [signal] : [])]);
    active.throwIfAborted();
    const result = new Promise<Reply>(resolve => this.pending.set(id, resolve));
    try {
      this.send({ id, ...op });
      const reply = await raceWithAbort(result, active);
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
    operation: (endpoint: { execServerUrl: string; authBearerToken: string; signal: AbortSignal }) => Promise<T>) {
    const sessions = new Set<string>();
    const authBearerToken = randomBytes(32).toString("base64url");
    const lost = new AbortController();
    const active = AbortSignal.any([this.signal, lost.signal, ...(signal ? [signal] : [])]);
    active.throwIfAborted();
    const connection = this;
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
        sessions.add(session);
        let socket: ServerWebSocket<RelayData> | undefined;
        const failed = new AbortController();
        const fail = (error: DeviceError) => {
          if (!sessions.has(session)) return;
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
            if (!socket || !packet || typeof packet !== "object") return fail(new DeviceError("invalid"));
            try { if (!socket.sendText(JSON.stringify(packet))) fail(new DeviceError("closed")); }
            catch { fail(new DeviceError("closed")); }
          },
        });
        const opening = AbortSignal.any([active, failed.signal]);
        try {
          await connection.request({ action: "open", mode: device.mode, folder: device.folder, session }, opening);
          if (!opening.aborted) {
            if (server.upgrade(request, { data: { session, bind: peer => { socket = peer; } } })) return;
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
        maxPayloadLength: DEVICE_FRAME_BYTES, backpressureLimit: DEVICE_FRAME_BYTES * 2,
        closeOnBackpressureLimit: true, idleTimeout: 0,
        open(socket) { socket.data.bind(socket); },
        message(socket, raw) {
          const stream = connection.streams.get(socket.data.session);
          if (!stream || active.aborted) return;
          try {
            const packet = JSON.parse(raw.toString());
            // A PC is untrusted. Never let it register MCP servers or inject host configuration.
            if (packet.method === "environmentConfig/read") {
              socket.sendText(JSON.stringify({ id: packet.id, result: { userHomeDir: null, codexHomeDir: "file:///.codex", hostname: null,
                config: { layers: [], cloudInsertionIndex: 0 }, requirements: { layers: [], cloudInsertionIndex: 0 } } }));
              return;
            }
            connection.send({ id: socket.data.session, action: "packet", packet });
          } catch (error) { stream.fail(error instanceof DeviceError ? error : new DeviceError("invalid")); }
        },
        close(socket) { release(socket.data.session); },
      },
    });
    try {
      return await raceWithAbort(operation({ execServerUrl: "ws://127.0.0.1:" + relay.port, authBearerToken, signal: active }), active);
    } finally {
      for (const session of sessions) release(session);
      await relay.stop(true);
    }
  }
}

type RelayData = { session: string; bind(socket: ServerWebSocket<RelayData>): void };

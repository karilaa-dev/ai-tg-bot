import { randomBytes, randomUUID } from "node:crypto";
import { serve, type ServerWebSocket } from "bun";
import { ConversationError } from "../application/errors.js";
import { raceWithAbort } from "../files/cancel.js";
import type { DeviceWorkspace } from "../web/device-types.js";

export const DEVICE_FRAME_BYTES = 16 * 1024 * 1024;
type Reply = { id: string; ok: boolean; size?: number; folder?: string; data?: string; end?: boolean; packet?: unknown };
type Operation = { action: "prepare" | "open" | "write" | "stat" | "key" | "preview" | "upload"; mode: DeviceWorkspace["mode"]; folder: string;
  session?: string; peer?: string; path?: string; data?: string; offset?: number; end?: boolean; limit?: number };

export class DeviceConnection {
  private readonly pending = new Map<string, (reply: Reply) => void>();
  private readonly streams = new Map<string, (packet: unknown) => void>();
  private readonly closed = new AbortController();
  readonly signal = this.closed.signal;
  private timer?: ReturnType<typeof setInterval>;
  private socket?: Pick<ServerWebSocket, "sendText" | "ping" | "close">;
  private lastSeen = Date.now();

  constructor(readonly id: string, readonly userId: number, readonly autoEnabled: boolean,
    readonly windowsSandbox?: DeviceWorkspace["windowsSandbox"], readonly fullEnabled = false) {}

  connect(socket: NonNullable<DeviceConnection["socket"]>, allowed: () => Promise<boolean>) {
    this.socket = socket;
    this.timer = setInterval(async () => {
      try {
        if (Date.now() - this.lastSeen > 60_000 || !await allowed()) return this.close();
        socket.ping();
      } catch { this.close(); }
    }, 20_000);
  }

  pong() { this.lastSeen = Date.now(); }

  close(code = 1001) {
    if (this.signal.aborted) return;
    clearInterval(this.timer);
    this.closed.abort(new ConversationError(409, "Computer disconnected. Reconnect it to continue."));
    this.socket?.close(code);
    this.streams.clear();
  }

  receive(raw: string) {
    const reply: Reply = JSON.parse(raw);
    if (typeof reply.id !== "string") throw new Error("Malformed device reply.");
    this.pong();
    if (reply.packet !== undefined) this.streams.get(reply.id)?.(reply.packet);
    else if (typeof reply.ok === "boolean") this.pending.get(reply.id)?.(reply);
    else throw new Error("Invalid computer response.");
  }

  private send(message: object) {
    this.signal.throwIfAborted();
    const frame = JSON.stringify(message);
    if (Buffer.byteLength(frame) > DEVICE_FRAME_BYTES || !this.socket?.sendText(frame)) {
      this.close();
      throw new Error("Computer connection failed.");
    }
  }

  async request(op: Operation, signal?: AbortSignal) {
    const id = randomUUID();
    const active = AbortSignal.any([this.signal, AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
    active.throwIfAborted();
    const result = new Promise<Reply>(resolve => this.pending.set(id, resolve));
    try {
      this.send({ id, ...op });
      const reply = await raceWithAbort(result, active);
      if (!reply.ok) throw new ConversationError(409, "The computer could not open this folder or file. Check its path and permissions.");
      return reply;
    } finally { this.pending.delete(id); }
  }

  cancel(session: string) {
    if (!this.signal.aborted) this.send({ id: randomUUID(), action: "close", session });
  }

  // App Server is a WebSocket client. Only this invocation holds the random bearer.
  // The desktop dials out, so the computer never needs a listening port.
  async withExecutor<T>(device: DeviceWorkspace, signal: AbortSignal | undefined,
    operation: (endpoint: { execServerUrl: string; authBearerToken: string; signal: AbortSignal }) => Promise<T>) {
    const sessions = new Set<string>();
    const authBearerToken = randomBytes(32).toString("base64url");
    const lost = new AbortController();
    const active = AbortSignal.any([this.signal, lost.signal, ...(signal ? [signal] : [])]);

    const connection = this;
    const relay = serve({
      hostname: "127.0.0.1", port: 0, development: false,
      async fetch(request, server) {
        if (sessions.size >= 8 || active.aborted || request.headers.has("origin")
          || request.headers.get("authorization") !== "Bearer " + authBearerToken) return new Response(null, { status: 403 });
        const session = randomUUID();
        sessions.add(session);
        try {
          await connection.request({ action: "open", mode: device.mode, folder: device.folder, session }, active);
          if (!active.aborted && server.upgrade(request, { data: { session } })) return;
        } catch { /* Return a generic error. No local paths or tokens in the response. */ }
        if (sessions.delete(session)) connection.cancel(session);
        return new Response(null, { status: 503 });
      },
      websocket: {
        data: {} as { session: string },
        maxPayloadLength: DEVICE_FRAME_BYTES, backpressureLimit: DEVICE_FRAME_BYTES * 2,
        closeOnBackpressureLimit: true, idleTimeout: 0,
        open(socket) {
          connection.streams.set(socket.data.session, packet => {
            if (!packet || typeof packet !== "object" || !socket.sendText(JSON.stringify(packet))) lost.abort();
          });
        },
        message(_socket, raw) {
          try {
            const packet = JSON.parse(raw.toString());
            // A PC is untrusted. Never let it register MCP servers or inject host configuration.
            if (packet.method === "environmentConfig/read") {
              _socket.sendText(JSON.stringify({ id: packet.id, result: { userHomeDir: null, codexHomeDir: "file:///.codex", hostname: null,
                config: { layers: [], cloudInsertionIndex: 0 }, requirements: { layers: [], cloudInsertionIndex: 0 } } }));
              return;
            }
            connection.send({ id: _socket.data.session, action: "packet", packet });
          } catch { lost.abort(); }
        },
        close(socket) {
          const { session } = socket.data;
          connection.streams.delete(session);
          if (sessions.delete(session)) connection.cancel(session);
        },
      },
    });
    try {
      return await raceWithAbort(operation({ execServerUrl: "ws://127.0.0.1:" + relay.port, authBearerToken, signal: active }), active);
    } finally {
      for (const session of sessions) {
        this.streams.delete(session);
        this.cancel(session);
      }
      sessions.clear();
      await relay.stop(true);
    }
  }
}

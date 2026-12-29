import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { DEVICE_FRAME_BYTES, DeviceConnection } from "../devices/connection.js";
import type { DeviceHub } from "../devices/hub.js";
import type { BrowserSocket } from "./browser-socket.js";
import { chatClientAddress, ChatRateLimit } from "./chat-auth.js";

export type LiveSocket = BrowserSocket | DeviceConnection;

export function liveSockets(browser: WebSocketHandler<BrowserSocket>, hub: DeviceHub | undefined,
  shutdown: AbortSignal, trustedProxies: readonly string[] = []) {
  const attempts = new ChatRateLimit(60);
  shutdown.addEventListener("abort", () => hub?.close(), { once: true });
  async function upgrade(request: Request, server: Server<LiveSocket>) {
    if (!hub || request.method !== "GET" || shutdown.aborted || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 403 });
    }
    const source = chatClientAddress(request, server.requestIP(request)?.address, trustedProxies);
    try { attempts.take(source); } catch { return new Response(null, { status: 429 }); }
    const data = await hub.authenticate(request);
    // Only the authenticated desktop protocol can revoke a pairing.
    if (shutdown.aborted) return new Response(null, { status: 503 });
    if (!data) return new Response(null, { status: 401 });
    if (!server.upgrade(request, { data })) return new Response(null, { status: 400 });
  }

  const asBrowser = (socket: ServerWebSocket<LiveSocket>) => socket as ServerWebSocket<BrowserSocket>;
  const websocket: WebSocketHandler<LiveSocket> = {
    maxPayloadLength: DEVICE_FRAME_BYTES, backpressureLimit: DEVICE_FRAME_BYTES * 2, closeOnBackpressureLimit: true,
    open(socket) {
      if (socket.data instanceof DeviceConnection) hub!.attach(socket.data, socket);
      else browser.open?.(asBrowser(socket));
    },
    message(socket, raw) {
      if (socket.data instanceof DeviceConnection) {
        try {
          if (typeof raw !== "string") throw new Error();
          socket.data.receive(raw);
        } catch { socket.data.close(1008, "protocol"); }
      } else {
        if (typeof raw !== "string" || Buffer.byteLength(raw) > 32768) return socket.close(1009);
        browser.message?.(asBrowser(socket), raw);
      }
    },
    pong(socket) { if (socket.data instanceof DeviceConnection) socket.data.pong(); },
    drain(socket) { if (!(socket.data instanceof DeviceConnection)) browser.drain?.(asBrowser(socket)); },
    close(socket, code, reason) {
      if (socket.data instanceof DeviceConnection) socket.data.close(code, "peer");
      else browser.close?.(asBrowser(socket), code, reason);
    },
  };
  return { upgrade, websocket };
}

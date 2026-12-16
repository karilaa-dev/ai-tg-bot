import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { browserInput, browserOpen, type BrowserInput } from "../browserUse/view.js";
import { BrowserUseRuntimeError } from "../browserUse/pageOperations.js";
import { ChatRateLimit, type WebChatAuth } from "./chat-auth.js";
import type { WebServerOptions } from "./server.js";

export interface BrowserSocket {
  request: Request;
  userId: number;
  abort: AbortController;
  control?: (input?: BrowserInput) => Promise<void>;
  timer?: ReturnType<typeof setInterval>;
  queue: Promise<void>;
  pending: number;
  latest?: Buffer;
}

export function browserSocket(options: WebServerOptions, auth: WebChatAuth, shutdown: AbortSignal) {
  const opens = new ChatRateLimit(12);
  async function browserUser(request: Request) {
    // Ordinary accounts already pass this access check in auth.userId().
    const userId = await auth.userId(request);
    if (userId !== undefined && auth.isAdmin(userId) && !await options.access.isAllowed(userId)) return;
    return userId;
  }

  async function upgrade(request: Request, server: Server<BrowserSocket>) {
    if (request.method !== "GET" || request.headers.get("Origin") !== options.config.WEB_PUBLIC_URL
      || request.headers.get("Upgrade")?.toLowerCase() !== "websocket" || shutdown.aborted
      || !options.browserRuntime || !options.chat) return new Response(null, { status: 403 });
    const userId = await browserUser(request);
    if (userId === undefined) return new Response(null, { status: 401 });
    try { opens.take(String(userId)); }
    catch { return new Response(null, { status: 429 }); }
    const data: BrowserSocket = { request, userId, abort: new AbortController(), queue: Promise.resolve(), pending: 0 };
    if (!server.upgrade(request, { data })) return new Response(null, { status: 400 });
  }

  async function receive(socket: ServerWebSocket<BrowserSocket>, raw: string) {
    const data = socket.data;
    const { userId, request, abort } = data;
    if (abort.signal.aborted || shutdown.aborted) return;
    const command = JSON.parse(raw);
    if (await browserUser(request) !== userId) return revoke();
    if (data.control) {
      await data.control(browserInput.parse(command));
      if (!abort.signal.aborted && !shutdown.aborted) socket.sendText("ok");
      return;
    }
    const open = browserOpen.parse(command);
    if (open.userId !== userId) return socket.close(4001);
    await options.chat!.service.requireThread(userId, open.threadId);
    clearTimeout(data.timer);
    const signal = AbortSignal.any([abort.signal, shutdown]);
    function revoke() {
      abort.abort();
      socket.close(4001);
    }
    let checking = false;
    data.timer = setInterval(async () => {
      if (checking || signal.aborted) return;
      checking = true;
      try {
        if (await browserUser(request) !== userId) return revoke();
        await data.control?.();
        if (!signal.aborted) socket.ping();
      } catch { revoke(); }
      finally { checking = false; }
    }, 4000);
    data.control = await options.browserRuntime!.openView(open, {
      state(state) {
        if (signal.aborted) return;
        data.latest = undefined;
        socket.sendText(JSON.stringify(state));
      },
      frame(bytes) {
        if (signal.aborted) return;
        // A slow link should catch up to the newest image, never replay a backlog.
        if (socket.getBufferedAmount()) data.latest = bytes;
        else socket.sendBinary(bytes);
      },
      navigationFailed() {
        if (!signal.aborted) socket.sendText("navigation-failed");
      },
      reconnecting() {
        if (signal.aborted) return;
        data.latest = undefined;
        socket.sendText("reconnecting");
      },
      close(reason) { socket.close(reason === "restore" ? 4011 : 4001); },
    }, signal);
  }

  const websocket: WebSocketHandler<BrowserSocket> = {
    maxPayloadLength: 32768,
    backpressureLimit: 2 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(socket) {
      socket.data.timer = setTimeout(() => socket.close(4001), 10000);
    },
    message(socket, raw) {
      const data = socket.data;
      if (typeof raw !== "string" || data.pending >= 64) return socket.close(1008);
      data.pending++;
      data.queue = data.queue.then(() => receive(socket, raw)).catch(error => {
        // Never log Playwright errors or validation details containing typed text.
        socket.close(error instanceof BrowserUseRuntimeError && error.code === "closed" ? 4001 : 1011);
      }).finally(() => { data.pending--; });
    },
    drain(socket) {
      const bytes = socket.data.latest;
      socket.data.latest = undefined;
      if (bytes && !socket.data.abort.signal.aborted && !shutdown.aborted) socket.sendBinary(bytes);
    },
    close(socket) {
      clearInterval(socket.data.timer);
      socket.data.abort.abort();
      socket.data.latest = undefined;
    },
  };
  return { upgrade, websocket };
}

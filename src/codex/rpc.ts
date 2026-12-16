import { APP_VERSION } from "../version.js";
import { raceWithAbort } from "../files/cancel.js";
import { asRecord } from "../util/records.js";

export interface StdioProcess {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  wait(): Promise<number>;
  kill(): Promise<void>;
}

export type Params = Record<string, unknown>;
export type RequestId = string | number;
type Pending = { resolve(value: Params): void; reject(error: Error): void; method: string };
type ServerRequest = (method: string, params: Params, signal: AbortSignal) => Promise<unknown>;

export class RpcError extends Error {
  constructor(readonly method: string, readonly code: number, readonly data?: Params) {
    // A provider or a validator can echo credentials, prompts and inline media.
    super(`Codex rejected ${method} (RPC ${code}).`);
    Object.defineProperty(this, "data", { enumerable: false });
  }
}

function rpcError(method: string, error: Params) {
  const code = Number(error.code);
  const data = asRecord(error.data);
  if (method === "account/login/start" && code === -32603 && !data
      && typeof error.message === "string"
      && /^failed to set external auth: (?:invalid ID token format$|Invalid (?:symbol|last symbol|input length|padding)\b|.* at line \d+ column \d+$)/.test(error.message)) {
    return new RpcError(method, code, { codexErrorInfo: "unauthorized" });
  }
  // Codex 0.177.4 reports thread/sample HTTP failures as plain internal
  // errors. Keep only the status from known prefixes, never the provider body.
  if (method === "thread/sample" && code === -32603 && !data && typeof error.message === "string") {
    const status = /^(?:exceeded retry limit, last status: |unexpected status )(\d{3})\b/.exec(error.message)?.[1];
    if (status) return new RpcError(method, code, {
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: Number(status) } },
    });
  }
  return new RpcError(method, code, data);
}

// Codex's stdio transport is newline-delimited JSON-RPC, without jsonrpc headers.
// Server request ids are independent of ours, and can include zero.
export class CodexRpc {
  private next = 1;
  private readonly pending = new Map<RequestId, Pending>();
  private readonly incoming = new Map<RequestId, AbortController>();
  private readonly disconnected = new AbortController();
  readonly signal = this.disconnected.signal;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private writes = Promise.resolve();
  private readonly exited: Promise<number>;
  private readonly streams: Promise<void>;
  private closing?: Promise<void>;
  onNotification?: (method: string, params: Params) => void;
  onRequest?: ServerRequest;

  constructor(private readonly process: StdioProcess) {
    this.writer = process.stdin.getWriter();
    this.exited = process.wait().catch(() => -1);
    // Always drain stderr. It is not a safe source of user-facing diagnostics.
    this.streams = Promise.all([
      this.read().catch(() => this.disconnect(new Error("Invalid or incomplete Codex response stream."))),
      process.stderr.pipeTo(new WritableStream()).catch(() => undefined),
    ]).then(() => undefined);
  }

  async initialize(signal?: AbortSignal) {
    await this.request("initialize", {
      clientInfo: { name: "ai_tg_bot", title: "AI Telegram Bot", version: APP_VERSION },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, signal);
    await this.write({ method: "initialized", params: {} });
  }

  async request(method: string, params: Params = {}, signal?: AbortSignal, timeoutMs = 60_000): Promise<Params> {
    this.signal.throwIfAborted();
    signal?.throwIfAborted();
    const id = this.next++;
    const reply = new Promise<Params>((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
    void this.write({ id, method, params }).catch(() => this.disconnect(new Error("Codex stdin closed.")));
    const deadline = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    try {
      return await raceWithAbort(reply, deadline && signal ? AbortSignal.any([signal, deadline]) : deadline ?? signal);
    } finally {
      this.pending.delete(id);
    }
  }

  private write(value: unknown) {
    // A media result can exceed the Modal gRPC frame size. Serialize whole
    // messages even when several server requests finish concurrently.
    return this.writes = this.writes.then(async () => {
      this.signal.throwIfAborted();
      const data = Buffer.from(JSON.stringify(value) + "\n");
      const step = 1024 * 1024;
      for (let i = 0; i < data.length; i += step) await this.writer.write(data.subarray(i, i + step));
    });
  }

  private async read() {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of this.process.stdout) {
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        size += end - start;
        if (size > 128 * 1024 * 1024) throw new Error("Codex frame too large.");
        parts.push(Buffer.from(chunk.subarray(start, end)));
        if (newline < 0) break;
        if (size) this.receive(JSON.parse(Buffer.concat(parts, size).toString("utf8")));
        parts.length = size = 0;
        start = end + 1;
      }
    }
    this.disconnect(new Error("Codex app-server closed the connection."));
  }

  private receive(message: { id?: RequestId; method?: string; params?: Params; result?: unknown; error?: Params }) {
    const { id, method, params = {} } = message;
    if (!method) {
      if (id === undefined) return;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (message.error) pending.reject(rpcError(pending.method, message.error));
      else pending.resolve(asRecord(message.result) ?? {});
      return;
    }
    if (id !== undefined) {
      // Never await here. A tool may need another RPC or user input, and the
      // server must be able to interrupt a blocked question in the meantime.
      void this.answer(id, method, params).catch(() => this.disconnect(new Error("Codex reply failed.")));
      return;
    }
    if (method === "serverRequest/resolved") this.incoming.get(params.requestId as RequestId)?.abort();
    this.onNotification?.(method, params);
  }

  private async answer(id: RequestId, method: string, params: Params) {
    if (this.incoming.has(id)) throw new Error("Duplicate Codex server request.");
    const controller = new AbortController();
    this.incoming.set(id, controller);
    try {
      let result: unknown;
      try {
        result = await this.onRequest?.(method, params, controller.signal);
      } catch {
        if (!controller.signal.aborted) await this.write({ id, error: { code: -32603, message: "Client request failed." } });
        return;
      }
      if (!controller.signal.aborted) await this.write(result === undefined
        ? { id, error: { code: -32601, message: "Unsupported client request." } }
        : { id, result });
    } finally {
      this.incoming.delete(id);
    }
  }

  private disconnect(error: Error) {
    if (this.signal.aborted) return;
    this.disconnected.abort(error);
    for (const entry of this.pending.values()) entry.reject(error);
    this.pending.clear();
    for (const controller of this.incoming.values()) controller.abort();
  }

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    this.disconnect(new Error("Codex app-server is stopping."));
    const drain = async () => {
      await this.writes.catch(() => undefined);
      await this.writer.close().catch(() => undefined);
      await Promise.all([this.exited, this.streams]);
    };
    try {
      await raceWithAbort(drain(), AbortSignal.timeout(5_000));
    } catch {
      await this.process.kill();
      await raceWithAbort(this.exited, AbortSignal.timeout(5_000));
    } finally {
      this.writer.releaseLock();
    }
  }
}

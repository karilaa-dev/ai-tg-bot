import { afterEach, expect, it, vi } from "vitest";
import { CodexRpc, RpcError } from "../../src/codex/rpc.js";
import { deferred } from "../helpers/async.js";

const cleanups: CodexRpc[] = [];
afterEach(async () => { await Promise.all(cleanups.splice(0).map(rpc => rpc.close())); });

function fixture() {
  const exit = deferred<number>();
  const chunks: Buffer[] = [];
  let out!: ReadableStreamDefaultController<Uint8Array>;
  let err!: ReadableStreamDefaultController<Uint8Array>;
  let ended = false;
  function end() {
    if (ended) return;
    ended = true;
    out.close();
    err.close();
    exit.resolve(0);
  }
  const kill = vi.fn(async () => end());
  const rpc = new CodexRpc({
    stdin: new WritableStream<Uint8Array>({ write(chunk) { chunks.push(Buffer.from(chunk)); }, close: end }),
    stdout: new ReadableStream<Uint8Array>({ start(c) { out = c; } }),
    stderr: new ReadableStream<Uint8Array>({ start(c) { err = c; } }),
    wait: () => exit.promise, kill,
  });
  cleanups.push(rpc);
  const write = (value: unknown) => out.enqueue(Buffer.from(JSON.stringify(value) + "\n"));
  const sent = () => Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  return { rpc, out, err, chunks, write, end, sent, kill };
}

it("preserves UTF-8 split across JSON lines and routes interleaved client and server ids independently", async () => {
  const h = fixture();
  const notify = vi.fn();
  h.rpc.onNotification = notify;
  const resolve = deferred<string>();
  h.rpc.onRequest = async (method, { question }, signal) => {
    if (method === "slow") return { answer: await resolve.promise };
    if (method === "cancel") {
      await new Promise<void>(done => signal.addEventListener("abort", () => done(), { once: true }));
      return { answer: "too late" };
    }
    return { question };
  };
  const one = h.rpc.request("one");
  const two = h.rpc.request("two");
  const wire = [
    { id: 1, method: "slow" }, { id: 0, method: "question", params: { question: "🍋" } },
    { id: "approval", method: "cancel" }, { method: "serverRequest/resolved", params: { requestId: "approval" } },
    { id: 2, result: { answer: "да" } }, { method: "delta", params: { text: "声🎤" } }, { id: 1, result: { done: true } },
  ].map(item => JSON.stringify(item) + "\n").join("");
  for (const byte of Buffer.from(wire)) h.out.enqueue(Uint8Array.of(byte));
  expect(await two).toEqual({ answer: "да" });
  expect(await one).toEqual({ done: true });
  expect(notify).toHaveBeenCalledWith("delta", { text: "声🎤" });
  resolve.resolve("ok");
  await vi.waitFor(() => expect(h.sent()).toContainEqual({ id: 1, result: { answer: "ok" } }));
  expect(h.sent()).toContainEqual({ id: 0, result: { question: "🍋" } });
  expect(h.sent().find(message => message.id === "approval")).toBeUndefined();
  await Promise.all([h.rpc.close(), h.rpc.close()]);
  expect(h.kill).not.toHaveBeenCalled();
});

it("serializes concurrent media responses in bounded writes without interleaving", async () => {
  const h = fixture();
  const audio = "🎧".repeat(530_000);
  h.rpc.onRequest = async (_method, params) => ({ id: params.id, audio });
  h.write({ id: "a", method: "tool", params: { id: "A" } });
  h.write({ id: "b", method: "tool", params: { id: "B" } });
  await vi.waitFor(() => expect(h.chunks.length).toBe(6));
  expect(h.chunks.every(c => c.length <= 1024 * 1024)).toBe(true);
  expect(h.sent()).toEqual([{ id: "a", result: { id: "A", audio } }, { id: "b", result: { id: "B", audio } }]);
});

it("extracts only a leading provider status from a Codex title error", async () => {
  const h = fixture();
  for (const [i, message] of ["unexpected status 503 Service Unavailable: private", "private unexpected status 503"].entries()) {
    const sample = h.rpc.request("thread/sample");
    h.write({ id: i + 1, error: { code: -32603, message } });
    const error = await sample.catch(error => error);
    expect(error).toBeInstanceOf(RpcError);
    expect(error.data).toEqual(i === 0 ? { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } : undefined);
    expect(String(error) + JSON.stringify(error)).not.toContain("private");
  }
});

it("drops late responses and hides server diagnostics, stderr and tool exceptions", async () => {
  const h = fixture();
  const cancelled = new AbortController();
  const first = h.rpc.request("slow", {}, cancelled.signal);
  cancelled.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  h.write({ id: 1, result: { stale: true } });
  const second = h.rpc.request("account/login/start");
  h.err.enqueue(Buffer.from("Authorization: Bearer secret\n"));
  h.write({ id: 2, error: { code: -32000, message: "secret", data: { details: "secret", codexErrorInfo: "unauthorized" } } });
  const failure = await second.catch(error => error);
  expect(failure).toBeInstanceOf(RpcError);
  expect(failure.data.codexErrorInfo).toBe("unauthorized");
  expect(String(failure) + JSON.stringify(failure)).not.toContain("secret");
  h.rpc.onRequest = async () => { throw new Error("secret"); };
  h.write({ method: "tool", id: 42 });
  await vi.waitFor(() => expect(h.sent().at(-1)?.error?.code).toBe(-32603));
  expect(JSON.stringify(h.sent())).not.toContain("secret");
});

it.each(["incomplete", "malformed"])("rejects all pending work and aborts blocked server calls after %s framing", async kind => {
  const h = fixture();
  const aborted = deferred<void>();
  h.rpc.onRequest = async (_method, _params, signal) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    await aborted.promise;
  };
  const pending = [h.rpc.request("thread/start"), h.rpc.request("thread/read")];
  h.write({ id: 0, method: "question" });
  h.out.enqueue(Buffer.from(kind === "malformed" ? "secret\n" : '{"secret":'));
  h.end();
  const results = await Promise.allSettled(pending);
  await aborted.promise;
  expect(results.every(result => result.status === "rejected" && !String(result.reason).includes("secret"))).toBe(true);
  expect(h.rpc.signal.aborted).toBe(true);
});

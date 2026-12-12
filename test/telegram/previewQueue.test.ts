import { Api } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PreviewQueue } from "../../src/telegram/previewQueue.js";
import { telegramRetry } from "../../src/telegram/retry.js";
import { deferred } from "../helpers/async.js";
import { loadTestConfig } from "../../src/config.js";

describe("Telegram progress edits", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("shares a two-second interval across topics, skips idle updates and leaves other chats independent", async () => {
    vi.useFakeTimers();
    const api = {};
    const send = vi.fn(async (text: string) => text);
    const first = PreviewQueue.progress(api, 1, send);
    const second = PreviewQueue.progress(api, 1, send);
    const other = PreviewQueue.progress(api, 2, send);
    first.update("old");
    first.update("latest");
    second.update("other topic");
    other.update("other chat");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls.map(([text]) => text)).toEqual(["latest", "other chat"]);
    first.update("latest");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(send.mock.calls.at(-1)?.[0]).toBe("other topic");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("replaces flood-rejected edits through the production grammY retry middleware", async () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const api = new Api(loadTestConfig().BOT_TOKEN, { fetch: async (_url: unknown, init?: { body?: unknown }) => {
      writes.push(JSON.parse(String(init?.body)).text);
      return Response.json(writes.length === 1
        ? { ok: false, error_code: 429, description: "Flood limit", parameters: { retry_after: 5 } }
        : { ok: true, result: true });
    } });
    api.config.use(telegramRetry());
    const send = (text: string, signal: AbortSignal) => api.editMessageText(1, 1, text, {}, signal as Parameters<typeof api.editMessageText>[4]);
    const first = PreviewQueue.progress(api, 1, send);
    first.update("old");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(writes).toEqual(["old"]);
    first.update("newest");
    const second = PreviewQueue.progress(api, 1, send);
    second.update("obsolete");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes).toEqual(["old"]);
    second.stop();
    await vi.advanceTimersByTimeAsync(100);
    expect(writes).toEqual(["old", "newest"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(writes).toHaveLength(2);
  });

  it("coalesces answer tokens while the thinking message is being removed", async () => {
    const cleanup = deferred<void>();
    const send = vi.fn(async (text: string) => text);
    const queue = new PreviewQueue(send, 250, cleanup.promise);
    queue.update("H");
    queue.update("Hello");
    expect(send).not.toHaveBeenCalled();
    cleanup.resolve();
    await queue.finish();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toBe("Hello");
  });

  it("drops a queued draft on finish without delaying the permanent answer", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async (text: string) => text);
    const queue = new PreviewQueue(send, 250);
    queue.update("Hello");
    await vi.advanceTimersByTimeAsync(100);
    queue.update("Hello there");
    await queue.finish("Hello there!");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(send).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

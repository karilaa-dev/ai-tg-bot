import { afterEach, describe, expect, it, vi } from "vitest";
import { GrammyError } from "grammy";
import type { MessageGenerationStopped } from "grammy/types";
import { DraftStreamer } from "../../src/telegram/draftStreamer.js";
import { deferred } from "../helpers/async.js";

describe("DraftStreamer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("only stops the matching live draft and discards queued frames and retries", async () => {
    vi.useFakeTimers();
    const first = deferred<boolean>();
    const sendRichMessageDraft = vi.fn((_payload: unknown, _signal?: AbortSignal) => first.promise);
    const api = { raw: { sendRichMessageDraft } };
    const onStop = vi.fn(async () => true);
    const streamer = new DraftStreamer({ api, chatId: 1, messageThreadId: 42,
      updateMs: 1000, onStop });
    try {
      streamer.update("first");
      streamer.update("queued");
      const payload = sendRichMessageDraft.mock.calls[0]![0] as { draft_id: number; can_stop: boolean };
      expect(payload.can_stop).toBe(true);
      const stopped: MessageGenerationStopped = {
        chat: { id: 1, type: "private", first_name: "Test" }, message_thread_id: 42, draft_id: payload.draft_id,
      };
      for (const mismatch of [
        { ...stopped, draft_id: payload.draft_id + 1 },
        { ...stopped, message_thread_id: 43 },
        { ...stopped, chat: { ...stopped.chat, id: 2 } },
      ]) expect(await DraftStreamer.stopGeneration(api, mismatch)).toBe(false);
      expect(await DraftStreamer.stopGeneration({ raw: {} }, stopped)).toBe(false);
      expect(onStop).not.toHaveBeenCalled();
      expect(await DraftStreamer.stopGeneration(api, stopped)).toBe(true);
      expect(onStop).toHaveBeenCalledOnce();
      expect(sendRichMessageDraft.mock.calls[0]![1]?.aborted).toBe(true);
      expect(await DraftStreamer.stopGeneration(api, stopped)).toBe(false);

      first.reject(floodWaitError(2));
      await flushPromises();
      await vi.advanceTimersByTimeAsync(30_000);
      await streamer.finish("late final frame");
      expect(sendRichMessageDraft).toHaveBeenCalledOnce();
    } finally { streamer.stop(); }
  });

  it("matches native stop updates after falling back from a deleted topic", async () => {
    const payloads: Array<{ draft_id: number; message_thread_id?: number; can_stop?: boolean }> = [];
    const api = { raw: { sendRichMessageDraft: async (payload: typeof payloads[number]) => {
      payloads.push(payload);
      if (payload.message_thread_id) throw new GrammyError("thread missing", {
        ok: false, error_code: 400, description: "Bad Request: message thread not found",
      }, "sendRichMessageDraft", payload);
      return true;
    } } };
    const onStop = vi.fn(async () => true);
    const streamer = new DraftStreamer({ api, chatId: 1, messageThreadId: 42,
      updateMs: 0, onStop });
    try {
      streamer.update("draft");
      await streamer.finish();
      expect(payloads).toHaveLength(2);
      expect(payloads[1]).toMatchObject({ can_stop: true, message_thread_id: undefined });
      expect(await DraftStreamer.stopGeneration(api, {
        chat: { id: 1, type: "private", first_name: "Test" }, draft_id: payloads[1]!.draft_id,
      })).toBe(true);
      expect(onStop).toHaveBeenCalledOnce();
    } finally { streamer.stop(); }
  });

  it("only streams changed answer text, with no elapsed-time or idle refreshes", async () => {
    vi.useFakeTimers();
    const sendRichMessageDraft = vi.fn(async (_payload: unknown) => true);
    const streamer = new DraftStreamer({ api: { raw: { sendRichMessageDraft } }, chatId: 1, updateMs: 0 });
    streamer.update("");
    expect(sendRichMessageDraft).not.toHaveBeenCalled();
    streamer.update("One");
    await vi.advanceTimersByTimeAsync(45_000);
    streamer.update("One");
    expect(sendRichMessageDraft).toHaveBeenCalledOnce();
    expect(markdownOf(sendRichMessageDraft.mock.calls[0]![0])).toBe("One");
    streamer.update("One two");
    await streamer.finish("One two");
    expect(sendRichMessageDraft).toHaveBeenCalledTimes(2);
    expect(markdownOf(sendRichMessageDraft.mock.calls[1]![0])).toBe("One two");
    expect(vi.getTimerCount()).toBe(0);
    streamer.stop();
  });

  it("sends only the newest queued frame after an in-flight draft completes", async () => {
    const first = deferred();
    const payloads: unknown[] = [];
    let calls = 0;
    const streamer = new DraftStreamer({
      api: {
        raw: {
          sendRichMessageDraft: async (payload: unknown) => {
            payloads.push(payload);
            calls += 1;
            if (calls === 1) await first.promise;
            return true;
          },
        },
      },
      chatId: 1,
      updateMs: 0,
    });

    streamer.update("first");
    await flushPromises();
    expect(payloads).toHaveLength(1);

    streamer.update("second");
    streamer.update("third");
    await flushPromises();
    expect(payloads).toHaveLength(1);

    first.resolve();
    await flushPromises();
    expect(payloads).toHaveLength(2);
    expect(markdownOf(payloads[1])).toContain("third");
    expect(markdownOf(payloads[1])).not.toContain("second");

    streamer.stop();
  });

  it("waits for Telegram flood-wait before retrying the newest draft frame", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T12:00:00Z"));
    const payloads: unknown[] = [];
    let calls = 0;
    const streamer = new DraftStreamer({
      api: {
        raw: {
          sendRichMessageDraft: async (payload: unknown) => {
            payloads.push(payload);
            calls += 1;
            if (calls === 1) throw floodWaitError(2);
            return true;
          },
        },
      },
      chatId: 1,
      updateMs: 0,
    });

    streamer.update("old frame");
    await flushPromises();
    expect(payloads).toHaveLength(1);

    streamer.update("new frame");
    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();
    expect(payloads).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(100);
    await flushPromises();
    expect(payloads).toHaveLength(2);
    expect(markdownOf(payloads[1])).toContain("new frame");
    expect(calls).toBe(2);

    streamer.stop();
  });

  it("retries draft frames without message_thread_id when Telegram rejects the topic", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-12T12:00:00Z"));
    const payloads: Array<Record<string, unknown>> = [];
    const streamer = new DraftStreamer({
      api: {
        raw: {
          sendRichMessageDraft: async (payload: Record<string, unknown>) => {
            payloads.push(payload);
            if (payload.message_thread_id === 42) throw threadError();
            return true;
          },
        },
      },
      chatId: 1,
      messageThreadId: 42,
      threadTitle: "Topic 42",
      updateMs: 1000,
    });

    streamer.update("answer");
    await flushPromises();

    expect(payloads).toHaveLength(2);
    expect(payloads[0]?.message_thread_id).toBe(42);
    expect(payloads[1]?.message_thread_id).toBeUndefined();
    expect(JSON.stringify(payloads[1]?.rich_message)).toContain("Topic 42");

    streamer.update("answer two");
    await vi.runOnlyPendingTimersAsync();
    await flushPromises();
    expect(payloads.at(-1)?.message_thread_id).toBeUndefined();

    streamer.stop();
  });
});

function threadError(): GrammyError {
  return new GrammyError(
    "Call to sendRichMessageDraft failed",
    { ok: false, error_code: 400, description: "Bad Request: message thread not found" },
    "sendRichMessageDraft",
    {},
  );
}

function floodWaitError(retryAfter: number): GrammyError {
  return new GrammyError(
    "Call to sendRichMessageDraft failed",
    { ok: false, error_code: 429, description: "Too Many Requests: retry later", parameters: { retry_after: retryAfter } },
    "sendRichMessageDraft",
    {},
  );
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function markdownOf(payload: unknown): string {
  return ((payload as Record<string, Record<string, string>>).rich_message).markdown ?? "";
}

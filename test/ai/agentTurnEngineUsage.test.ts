import { fixtureUuid } from "./uuid.js";
import { expect, it, vi } from "vitest";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import type { TurnInput } from "../../src/ai/types.js";
import { loadTestConfig } from "../../src/config.js";
import { recordInferenceUsage, type InferenceUsageCall } from "../../src/codex/usage.js";

it("saves usage once even when a turn fails after multiple steps", async () => {
  const onInferenceUsage = vi.fn(async () => undefined);
  const source = (cacheReadTokens: number, fastMode: boolean): InferenceUsageCall => ({
    provider: "openai-codex", model: "test", inputTokens: 100, outputTokens: 20, cacheReadTokens, cacheWriteTokens: 40, fastMode,
  });
  await runTurn({
    api: { raw: { sendRichMessage: async () => ({ message_id: 1 }), editMessageText: async () => true } },
    chatId: 1, config: loadTestConfig(),
    repos: { messages: { insert: async () => ({ id: 1 }), setDeliveryContent: async () => undefined }, files: { listForMessage: async () => [] } },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    user: { tg_id: 1, stream_mode: false, lang: "en" }, thread: { id: fixtureUuid(1) },
    text: "test", t: (key: string) => key, onInferenceUsage,
    codex: { runtime: async () => ({
      bridge: { releaseCommandActivity: async () => undefined, beginTurn: async () => undefined, endTurn: async () => undefined,
        attachments: [] },
      run: async () => {
        recordInferenceUsage(source(900, true));
        recordInferenceUsage(source(300, false));
        throw new Error("interrupted");
      },
    }) },
  } as unknown as TurnInput);
  expect(onInferenceUsage).toHaveBeenCalledOnce();
  expect(onInferenceUsage.mock.calls[0]).toEqual([expect.objectContaining({
    usage: expect.objectContaining({ cacheReadTokens: 1200, cacheWriteTokens: 80,
      calls: [expect.objectContaining({ fastMode: true }), expect.objectContaining({ fastMode: false })] }),
  })]);
});

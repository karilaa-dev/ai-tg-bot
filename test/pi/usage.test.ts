import { describe, expect, it } from "vitest";
import { InferenceUsageCollector, recordInferenceUsage, inferenceUsageDelta, inferenceUsageFromMessages, inferenceUsageFromEntries, type TokenTotals, type UsageSource } from "../../src/pi/usage.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

it("isolates simultaneous turns and retains usage for failed calls without session entries", async () => {
  const first = new InferenceUsageCollector(), second = new InferenceUsageCollector();
  const source = (): UsageSource => ({ provider: "openai-codex", model: "test",
    usage: { input: 100, output: 20, cacheRead: 900, cacheWrite: 40, totalTokens: 1060,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  await Promise.all([
    first.run(async () => {
      const message = source();
      recordInferenceUsage(message, { fastMode: true, requestedServiceTier: "priority", serviceTier: "default", cacheWriteReported: true });
      await Promise.resolve();
      // A later SDK mutation must not overwrite the recorded response.
      message.usage.cacheRead = 0;
      message.usage.cost.total = 100;
      recordInferenceUsage(source(), { fastMode: false });
      throw new Error("tool failed after model completed");
    }).catch(() => undefined),
    second.run(async () => { await Promise.resolve(); recordInferenceUsage(source()); }),
  ]);
  expect(first.usage()).toMatchObject({ cacheReadTokens: 1800, cacheWriteTokens: 80, totalTokens: 2120 });
  expect(first.usage().calls?.[0]).toMatchObject({ fastMode: true, requestedServiceTier: "priority", serviceTier: "default", cacheWriteReported: true, cost: { total: 0 } });
  expect(second.usage().cacheReadTokens).toBe(900);
  expect(second.usage().calls?.[0].fastMode).toBeUndefined();
  first.record(source());
  expect(first.usage().calls).toHaveLength(2);
});

it("preserves standalone provider usage when the turn has no captured stream", () => {
  const usage = { input: 40, output: 0, cacheRead: 1024, cacheWrite: 64, totalTokens: 1128,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  expect(inferenceUsageFromEntries([
    { type: "usage", kind: "cache_warm", provider: "test", model: "helper", usage },
  ] as SessionEntry[])).toMatchObject({
    inputTokens: 40, cacheReadTokens: 1024, cacheWriteTokens: 64, totalTokens: 1128,
    calls: [{ provider: "test", model: "helper", source: "cache_warm" }],
  });
});

it("includes tool and compaction usage without assigning them to the reply's model", () => {
  const usage = { input: 100, output: 30, cacheRead: 200, cacheWrite: 20, totalTokens: 350,
    cost: { input: 0.1, output: 0.1, cacheRead: 0.1, cacheWrite: 0.1, total: 0.4 } };
  const result = inferenceUsageFromEntries([
    { type: "message", message: { role: "assistant", provider: "openai", model: "alias", responseModel: "actual-model", usage } },
    { type: "compaction", usage },
    { type: "branch_summary", usage },
    { type: "message", message: { role: "toolResult", usage } },
    { type: "message", message: { role: "toolResult" } },
  ] as SessionEntry[]);
  expect(result.totalTokens).toBe(1_400);
  expect(result.calls?.map(call => call.model)).toEqual(["actual-model", "Context summaries", "Context summaries", "Unattributed tool usage"]);
  expect(result.calls?.slice(1).every(call => call.aggregate && call.provider === "unknown" && call.cost?.total === 0.4)).toBe(true);
});

it("preserves each model call, reasoning and one-hour cache writes in a turn", () => {
  const messages = ["first", "fallback"].map(model => ({
    model, provider: "test", usage: { input: 100, output: 30, cacheRead: 200, cacheWrite: 20,
      cacheWrite1h: 10, reasoning: 12, totalTokens: 350, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  })) as AssistantMessage[];
  const usage = inferenceUsageFromMessages(messages);
  expect(usage).toMatchObject({ inputTokens: 200, outputTokens: 60, cacheReadTokens: 400, cacheWriteTokens: 40, totalTokens: 700 });
  expect(usage.calls?.map(call => [call.model, call.reasoningTokens, call.cacheWrite1hTokens])).toEqual([["first", 12, 10], ["fallback", 12, 10]]);
});

describe("inferenceUsageDelta", () => {
  it("calculates normal positive deltas and the cache-read ratio", () => {
    expect(inferenceUsageDelta(
      totals(100, 20, 400, 10, 530),
      totals(300, 70, 1_200, 10, 1_580),
    )).toEqual({
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      totalTokens: 1_050,
      cacheReadRatio: 0.8,
    });
  });

  it("includes cache writes in the prompt-token denominator and rounds to four decimals", () => {
    expect(inferenceUsageDelta(
      totals(0, 0, 0, 0, 0),
      totals(2, 1, 2, 3, 8),
    )).toMatchObject({
      totalTokens: 8,
      cacheReadRatio: 0.2857,
    });
  });

  it("clamps counters after a reset and leaves the ratio unknown without prompt tokens", () => {
    expect(inferenceUsageDelta(totals(10, 2, 30, 40, 82), totals(5, 7, 15, 20, 47))).toEqual({
      inputTokens: 0, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 5, cacheReadRatio: null,
    });
  });
});

function totals(input: number, output: number, cacheRead: number, cacheWrite: number, total: number): TokenTotals {
  return { input, output, cacheRead, cacheWrite, total };
}

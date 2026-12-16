import { describe, expect, it, vi } from "vitest";
import { estimateCallCost, MAX_PRICING_BYTES, UsagePricing, type PricingCatalog } from "../../src/web/usage-pricing.js";
import { summarizeUsage } from "../../src/web/usage.js";
import type { InferenceUsageCall } from "../../src/codex/usage.js";

const rates = {
  input_cost_per_token: 2 / 1e6, output_cost_per_token: 10 / 1e6,
  cache_read_input_token_cost: 0.2 / 1e6, cache_creation_input_token_cost: 2.5 / 1e6,
};
const catalog: PricingCatalog = { "gpt-test": rates };
const call: InferenceUsageCall = { provider: "openai-codex", model: "gpt-test", inputTokens: 1_000_000,
  outputTokens: 100_000, cacheReadTokens: 500_000, cacheWriteTokens: 100_000, reasoningTokens: 50_000 };

describe("Codex cache estimates", () => {
  const model = "gpt-6.3-astra";
  const prices = { [model]: { input_cost_per_token: 8e-6, output_cost_per_token: 40e-6,
    cache_read_input_token_cost: 0.4e-6, cache_creation_input_token_cost: 10e-6 } };
  const assistant = (inputTokens: number, cacheReadTokens: number, outputTokens = 0): InferenceUsageCall => ({
    provider: "openai-codex", model, source: "assistant", serviceTier: "default", inputTokens, outputTokens,
    cacheReadTokens, cacheWriteTokens: 0, cacheReadReported: true, cacheWriteReported: true,
  });
  const summarize = (calls: InferenceUsageCall[], duration = 1_000) => {
    const counts = Object.fromEntries((["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"] as const)
      .map(key => [key, calls.reduce((sum, c) => sum + c[key], 0)]));
    return summarizeUsage({ provider: "openai-codex", model, usage: JSON.stringify({ ...counts, calls }),
      startedAt: 0, timestamp: duration }, prices);
  };

  it("estimates a temporary read gap in a recorded Astra tool loop without changing the raw counters", () => {
    const calls = [assistant(4_879, 17_408, 21), assistant(24_285, 0, 44),
      assistant(4_367, 20_096, 120), assistant(5_027, 20_096, 61)];
    const result = summarize(calls, 24_200);
    expect(result).toMatchObject({ totalTokens: 96_404, estimatedCacheReadTokens: 17_408, estimatedCacheWriteTokens: 2_688,
      cacheReadReportedCalls: 4, cacheWriteReportedCalls: 4, cacheWriteUnreportedCalls: 0 });
    expect(result.calls?.[1]).toMatchObject({ ...calls[1], estimatedCacheReadTokens: 17_408, estimatedCacheWriteTokens: 2_688 });
    expect(result.estimatedCostUsd).toBeCloseTo(0.2144192, 9);
    expect(result.models[0]?.estimatedCostUsd).toBe(result.estimatedCostUsd);
    const expired = summarize(calls, 30 * 60_000);
    expect(expired.estimatedCostUsd).toBeCloseTo(0.341344, 9);
    expect(expired.estimatedCacheReadTokens).toBe(0);
    expect(expired.estimatedCacheWriteTokens).toBe(0);
  });

  it("prices only growth in a reused historical prefix, even when it increases cost", () => {
    const result = summarize([assistant(4_754, 0, 18), assistant(7_140, 2_944, 22), assistant(2_884, 8_192, 62)]);
    expect(result).toMatchObject({ totalTokens: 26_016, estimatedCacheReadTokens: 0, estimatedCacheWriteTokens: 8_192 });
    expect(result.calls?.map(c => c.estimatedCacheWriteTokens)).toEqual([2_944, 5_248, undefined]);
    expect(result.estimatedCostUsd).toBeCloseTo(0.1431424, 9);
  });

  it("splits a matching prompt once and never reduces a larger reported hit", () => {
    const cached = { ...assistant(9_000, 3_000), cacheWriteReported: false, codexCache: { eligible: 10_000, matched: 8_000 } };
    const result = summarize([cached]);
    expect(result).toMatchObject({ inputTokens: 2_000, cacheReadTokens: 8_000, cacheWriteTokens: 2_000,
      estimatedCacheReadTokens: 5_000, estimatedCacheWriteTokens: 2_000, totalTokens: 12_000,
      cacheWriteReportedCalls: 0, cacheWriteUnreportedCalls: 1 });
    expect(result.estimatedCostUsd).toBeCloseTo(0.0392, 8);
    expect(summarize([{ ...cached, inputTokens: 3_000, cacheReadTokens: 9_000 }])).toMatchObject({
      cacheReadTokens: 9_000, estimatedCacheReadTokens: 0, cacheWriteTokens: 1_000, inputTokens: 2_000 });
  });

  it("respects a provider total and uses the delivered tier for missing write rates", () => {
    const priced = { ...assistant(8_000, 0), codexCache: { eligible: 8_000, matched: 7_000 },
      costReported: true, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0123 } };
    expect(summarize([priced])).toMatchObject({
      estimatedCostUsd: 0.0123, estimatedCacheReadTokens: 0, estimatedCacheWriteTokens: 0,
    });
    const missingWriteRates = { [model]: { input_cost_per_token: 8e-6, input_cost_per_token_priority: 16e-6 } };
    const writes = { ...assistant(0, 0), cacheWriteTokens: 3_000, cacheWrite12hTokens: 1_000, requestedServiceTier: "priority" };
    expect(estimateCallCost(writes, missingWriteRates)).toBeCloseTo(0.04, 8);
    expect(estimateCallCost({ ...writes, serviceTier: "priority" }, missingWriteRates)).toBeCloseTo(0.08, 8);
    expect(estimateCallCost({ ...writes, provider: "openrouter" }, missingWriteRates)).toBeNull();
  });

  it("uses previous cacheable input for missing historical counters only while the cache is warm", () => {
    const old = [4_000, 6_000].map(size => ({ ...assistant(size, 0), model: "gpt-6.1-sol",
      cacheReadReported: false, cacheWriteReported: false }));
    expect(summarize(old)).toMatchObject({ totalTokens: 10_000, estimatedCacheReadTokens: 4_000, estimatedCacheWriteTokens: 6_000 });
    expect(summarize(old, 30 * 60_000)).toMatchObject({ estimatedCacheReadTokens: 0, estimatedCacheWriteTokens: 10_000 });
    expect(summarize([old[0]!, { ...old[1]!, cacheReadReported: true }]).estimatedCacheReadTokens).toBe(0);
  });

  it("leaves positive writes, other providers, operations, models and malformed estimates alone", () => {
    const base = { ...assistant(9_000, 0), codexCache: { eligible: 8_000, matched: 7_000 } };
    for (const single of [{ ...base, cacheWriteTokens: 500 }, { ...base, provider: "openrouter" },
      { ...base, source: "web_search" }, { ...base, aggregate: true }, { ...base, model: "gpt-5.5" },
      { ...base, codexCache: { eligible: 15_000, matched: 12_000 } }, { ...base, codexCache: { eligible: 800, matched: 0 } }]) {
      expect(summarize([single])).toMatchObject({ inputTokens: 9_000, estimatedCacheReadTokens: 0, estimatedCacheWriteTokens: 0 });
    }
    const before = assistant(5_000, 0);
    for (const after of [{ ...assistant(4_000, 3_000), provider: "openrouter" }, { ...assistant(4_000, 3_000), model: "gpt-6.2-sol" },
      assistant(500, 3_000), { ...assistant(4_000, 3_000), source: "compaction" }]) {
      expect(summarize([before, after]).estimatedCacheWriteTokens).toBe(0);
    }
  });
});

describe("ccusage token pricing", () => {
  it("prices Codex retention subsets once and prefers an actual provider total over model pricing", () => {
    const extended = { ...call, cacheWrite12hTokens: 60_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1.23 } };
    const prices = { "gpt-test": { ...rates, cache_creation_input_token_cost_above_12hr: 5 / 1e6 } };
    const summarize = (costReported: boolean) => summarizeUsage({ provider: call.provider, model: call.model,
      usage: JSON.stringify({ ...call, calls: [{ ...extended, costReported }] }) }, prices);
    expect(summarize(false).estimatedCostUsd).toBeCloseTo(3.5);
    expect(summarize(true).estimatedCostUsd).toBe(1.23);
    expect(estimateCallCost({ ...extended, provider: "openrouter", costReported: true }, prices)).toBeCloseTo(3.35);
  });

  it("prices disjoint categories and does not add reasoning to output", () => {
    expect(estimateCallCost(call, catalog)).toBeCloseTo(3.35);
    const summary = summarizeUsage({ usage: JSON.stringify({ ...call, calls: [call] }), provider: call.provider, model: call.model }, catalog);
    expect(summary).toMatchObject({ totalTokens: 1_700_000, reasoningTokens: 50_000, modelCalls: 1 });
    expect(summary.cacheReadRatio).toBeCloseTo(500_000 / 1_600_000);
  });

  it("prefers provider-specific prices and supports Codex and OpenRouter model IDs", () => {
    expect(estimateCallCost({ ...call, model: "openai-codex/gpt-test" }, catalog)).toBeCloseTo(3.35);
    expect(estimateCallCost({ ...call, provider: "openrouter", model: "openai/gpt-test" }, catalog)).toBeCloseTo(3.35);
    expect(estimateCallCost({ ...call, provider: "openrouter", model: "openai/gpt-test" }, {
      ...catalog, "openrouter/openai/gpt-test": { ...rates, input_cost_per_token: 4 / 1e6 },
    })).toBeCloseTo(5.35);
  });

  it("prices recorded priority calls using cached-token priority rates", () => {
    const priority = { ...call, cacheWriteTokens: 0, serviceTier: "priority" };
    const prices = { "gpt-test": { ...rates, input_cost_per_token_priority: 4 / 1e6,
      output_cost_per_token_priority: 20 / 1e6, cache_read_input_token_cost_priority: 0.4 / 1e6 } };
    expect(estimateCallCost(priority, prices)).toBeCloseTo(6.2);
  });

  it("uses delivered tiers before requested tiers and estimates an undelivered requested tier", () => {
    const prices = { "gpt-test": { ...rates, input_cost_per_token_priority: 4 / 1e6,
      output_cost_per_token_priority: 20 / 1e6, cache_read_input_token_cost_priority: 0.4 / 1e6,
      input_cost_per_token_flex: 1 / 1e6, output_cost_per_token_flex: 5 / 1e6, cache_read_input_token_cost_flex: 0.1 / 1e6 } };
    const requested = { ...call, cacheWriteTokens: 0, fastMode: true, requestedServiceTier: "priority" };
    expect(estimateCallCost(requested, prices)).toBeCloseTo(6.2);
    expect(estimateCallCost({ ...requested, serviceTier: "default" }, prices)).toBeCloseTo(3.1);
    expect(estimateCallCost({ ...requested, serviceTier: "flex" }, prices)).toBeCloseTo(1.55);
    expect(estimateCallCost({ ...call, cacheWriteTokens: 0 }, prices)).toBeCloseTo(3.1);
  });

  it("uses combined context and priority rates and leaves missing tier rates unpriced", () => {
    const priority = { ...call, cacheWriteTokens: 0, serviceTier: "priority" };
    const base = { ...rates, input_cost_per_token_priority: 4 / 1e6,
      output_cost_per_token_priority: 20 / 1e6, cache_read_input_token_cost_priority: 0.4 / 1e6,
      input_cost_per_token_above_272k_tokens: 4 / 1e6, output_cost_per_token_above_272k_tokens: 20 / 1e6,
      cache_read_input_token_cost_above_272k_tokens: 0.4 / 1e6 };
    expect(estimateCallCost(priority, { "gpt-test": base })).toBeNull();
    expect(estimateCallCost(priority, { "gpt-test": { ...base, input_cost_per_token_above_272k_tokens_priority: 8 / 1e6,
      output_cost_per_token_above_272k_tokens_priority: 40 / 1e6, cache_read_input_token_cost_above_272k_tokens_priority: 0.8 / 1e6 } })).toBeCloseTo(12.4);
    expect(estimateCallCost(priority, catalog)).toBeNull();
    expect(estimateCallCost({ ...priority, cost: { input: 4, output: 2, cacheRead: 0.2, cacheWrite: 0, total: 6.2 } }, catalog)).toBeCloseTo(6.2);
  });

  it("does not trust standard SDK costs when a requested priority tier was never reported", () => {
    const requested = { ...call, cacheWriteTokens: 0, requestedServiceTier: "priority",
      cost: { input: 2, output: 1, cacheRead: 0.1, cacheWrite: 0, total: 3.1 } };
    expect(estimateCallCost(requested, catalog)).toBeNull();
    expect(estimateCallCost(requested, {})).toBeNull();
    expect(estimateCallCost({ ...requested, serviceTier: "default" }, {})).toBeCloseTo(3.1);
    expect(estimateCallCost({ ...requested, serviceTier: "scale" }, {})).toBeNull();
  });

  it("preserves VM usage without inventing a model call when idle compaction stops before inference", () => {
    const vm = { starts: 1, operations: 1, activeMs: 1200 };
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: [], vm };
    const action = { kind: "compaction", automatic: true, status: "failed" };
    const summary = summarizeUsage({ provider: null, model: null, usage: JSON.stringify({ action, usage }) }, catalog);
    expect(summary).toMatchObject({ vm, calls: [], models: [], modelCalls: 0, totalTokens: 0, estimatedCostUsd: 0,
      aggregateUsageEntries: 0, unknownFastModeCalls: 0, cacheReadUnreportedCalls: 0, cacheWriteUnreportedCalls: 0 });
    const inconsistent = summarizeUsage({ provider: call.provider, model: call.model,
      usage: JSON.stringify({ ...usage, inputTokens: 25 }) }, catalog);
    expect(inconsistent).toMatchObject({ totalTokens: 25, aggregateUsageEntries: 1, modelCalls: null });
  });

  it("keeps fast-mode and cache-reporting coverage separate from token quantities", () => {
    const fast = { ...call, cacheWriteTokens: 0, fastMode: true, requestedServiceTier: "priority", serviceTier: "default", cacheReadReported: true, cacheWriteReported: false, source: "model" };
    const standard = { ...call, cacheReadTokens: 0, cacheWriteTokens: 0, fastMode: false, cacheReadReported: true, cacheWriteReported: true };
    const unknown = { ...call, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const summary = summarizeUsage({ usage: JSON.stringify({ inputTokens: call.inputTokens * 3, outputTokens: call.outputTokens * 3,
      cacheReadTokens: call.cacheReadTokens, cacheWriteTokens: 0, calls: [fast, standard, unknown] }), provider: "unknown", model: "unknown" }, catalog);
    expect(summary).toMatchObject({ fastModeCalls: 1, standardModeCalls: 1, unknownFastModeCalls: 1,
      cacheReadReportedCalls: 2, cacheReadUnreportedCalls: 1, cacheWriteReportedCalls: 1, cacheWriteUnreportedCalls: 2,
      aggregateUsageEntries: 0, cacheReadTokens: 500_000, cacheWriteTokens: 0 });
    expect(summary.calls?.[0]).toMatchObject({ fastMode: true, requestedServiceTier: "priority", serviceTier: "default", cacheWriteReported: false, source: "model" });
    const legacy = summarizeUsage({ usage: JSON.stringify({ ...call, cacheWriteTokens: 0 }), provider: call.provider, model: call.model }, catalog);
    expect(legacy).toMatchObject({ fastModeCalls: 0, standardModeCalls: 0, unknownFastModeCalls: 1, aggregateUsageEntries: 1,
      cacheReadReportedCalls: 1, cacheWriteReportedCalls: 0, cacheWriteUnreportedCalls: 1, modelCalls: null });
    expect(legacy.calls).toBeUndefined();
  });

  it("ignores malformed optional metadata without losing valid calls or exposing unrelated fields", () => {
    const metadata = { ...call, fastMode: "true", serviceTier: "priority".repeat(100), requestedServiceTier: "bad\ntier",
      cacheReadReported: false, cacheWriteReported: null, reasoningTokens: -5, cacheWrite1hTokens: 1_000_000,
      source: "invalid\nsource", privateField: "not-public", cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, total: 4, secret: "not-public" } };
    const summary = summarizeUsage({ usage: JSON.stringify({ ...call, calls: [metadata] }), provider: "unknown", model: "unknown" }, catalog);
    expect(summary).toMatchObject({ modelCalls: 1, aggregateUsageEntries: 0, cacheReadTokens: 500_000,
      cacheReadReportedCalls: 1, cacheWriteReportedCalls: 1, unknownFastModeCalls: 1 });
    expect(summary.models[0]?.model).toBe(call.model);
    expect(summary.calls?.[0]).not.toHaveProperty("fastMode");
    expect(summary.calls?.[0]).not.toHaveProperty("serviceTier");
    expect(summary.calls?.[0]).not.toHaveProperty("reasoningTokens");
    expect(JSON.stringify(summary)).not.toContain("not-public");
  });

  it("uses the context tier per call and the one-hour write rate, not the sum of a turn's prompts", () => {
    const prices = { "claude-test": { ...rates, input_cost_per_token_above_200k_tokens: 4 / 1e6,
      output_cost_per_token_above_200k_tokens: 20 / 1e6, cache_read_input_token_cost_above_200k_tokens: 0.4 / 1e6,
      cache_creation_input_token_cost_above_200k_tokens: 5 / 1e6 } };
    const claude = { ...call, provider: "anthropic", model: "claude-test", cacheWrite1hTokens: 50_000 };
    expect(estimateCallCost(claude, prices)).toBeCloseTo(6.85);
    expect(estimateCallCost(claude, prices, false)).toBeCloseTo(3.425);
    expect(estimateCallCost({ ...claude, inputTokens: 100_000, outputTokens: 0, cacheReadTokens: 100_000, cacheWriteTokens: 0, cacheWrite1hTokens: 0 }, prices)).toBeCloseTo(0.22);
  });

  it("does not use a base one-hour cache rate for a long-context call", () => {
    const prices = { "claude-test": { ...rates, input_cost_per_token_above_200k_tokens: 4 / 1e6,
      cache_creation_input_token_cost_above_1hr: 4 / 1e6 } };
    const cached = { ...call, provider: "anthropic", model: "claude-test", inputTokens: 200_000,
      outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 100_000, cacheWrite1hTokens: 100_000 };
    expect(estimateCallCost(cached, prices)).toBeCloseTo(1.6);
    expect(estimateCallCost(cached, prices, false)).toBeCloseTo(0.8);
    expect(estimateCallCost({ ...cached, inputTokens: 100_000 }, prices)).toBeCloseTo(0.6);
    expect(estimateCallCost(cached, { "claude-test": { ...prices["claude-test"],
      cache_creation_input_token_cost_above_1hr_above_200k_tokens: 9 / 1e6 } })).toBeCloseTo(1.7);
  });

  it("does not show unknown models or missing cache prices as free", () => {
    expect(estimateCallCost(call, {})).toBeNull();
    expect(estimateCallCost(call, { "gpt-test": { input_cost_per_token: 1, output_cost_per_token: 1 } })).toBeNull();
    expect(estimateCallCost({ ...call, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, {})).toBeNull();
    expect(estimateCallCost({ ...call, cost: { input: 2, output: 1, cacheRead: 0.1, cacheWrite: 0.25, total: 3.35 } }, {})).toBe(3.35);
    expect(estimateCallCost(call, { "gpt-test": { input_cost_per_token: 0, output_cost_per_token: 0, cache_read_input_token_cost: 0, cache_creation_input_token_cost: 0 } })).toBe(0);
  });

  it("keeps separate models, partial costs, and unavailable historical reasoning", () => {
    const other = { ...call, provider: "other", model: "unknown", reasoningTokens: undefined };
    const summary = summarizeUsage({ usage: JSON.stringify({ inputTokens: 2_000_000, outputTokens: 200_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 200_000, calls: [call, other] }), provider: "other", model: "unknown" }, catalog);
    expect(summary).toMatchObject({ recordedTurns: 1, unpricedTurns: 1, modelCalls: 2, totalTokens: 3_400_000 });
    expect(summary.models).toHaveLength(2);
    expect(summary.estimatedCostUsd).toBeCloseTo(3.35);
    expect(summarizeUsage({ usage: JSON.stringify(call), provider: call.provider, model: call.model }, catalog)).toMatchObject({ modelCalls: null, reasoningTokens: null });
  });

  it.each([null, "broken", "null", "{}", '{"inputTokens":-1,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0}'])("handles missing or corrupt historical counters: %s", usage => {
    expect(summarizeUsage({ usage, provider: "openai", model: "gpt-test" }, catalog)).toMatchObject({
      missingUsageTurns: 1, recordedTurns: 0, totalTokens: 0, estimatedCostUsd: null,
    });
  });
});

it("shares pricing downloads, refreshes daily, retains stale data, and backs off failures", async () => {
  let now = 1_000;
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(catalog));
  const pricing = new UsagePricing(fetcher, () => now);
  const [first, second] = await Promise.all([pricing.load(), pricing.load()]);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(first).toEqual(second);
  expect(first).toMatchObject({ catalog, fetchedAt: 1_000, stale: false });
  await pricing.load();
  expect(fetcher).toHaveBeenCalledOnce();
  now += 86_400_000;
  fetcher.mockResolvedValueOnce(Response.json({ error: "bad data" }));
  expect(await pricing.load()).toMatchObject({ catalog, fetchedAt: 1_000, stale: true });
  await pricing.load();
  expect(fetcher).toHaveBeenCalledTimes(2);
  now += 300_000;
  fetcher.mockResolvedValueOnce(Response.json(catalog));
  expect(await pricing.load()).toMatchObject({ fetchedAt: now, stale: false });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it("shares manual refreshes with readers and bypasses both fresh prices and failure backoff", async () => {
  let now = 1_000;
  const updated = { "gpt-test": { ...rates, input_cost_per_token: 4 / 1e6 } };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(catalog))
    .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json(updated));
  const pricing = new UsagePricing(fetcher, () => now);
  await pricing.load();
  now += 1_000;
  expect(await pricing.refresh()).toBeNull();
  expect(await pricing.load()).toMatchObject({ catalog, fetchedAt: 1_000, stale: false });
  expect(fetcher).toHaveBeenCalledTimes(2);
  const [first, second, read] = await Promise.all([pricing.refresh(), pricing.refresh(), pricing.load()]);
  expect([first, second]).toEqual([now, now]);
  expect(read).toMatchObject({ catalog: updated, fetchedAt: now, stale: false });
  expect(await pricing.load()).toEqual(read);
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it.each(["declared", "streamed"])("rejects oversized %s pricing responses and retains the last catalog", async mode => {
  let now = 1_000;
  const cancelled = vi.fn();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(catalog));
  const pricing = new UsagePricing(fetcher, () => now);
  await pricing.load();
  now += 86_400_000;
  let chunks = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { chunks++; controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel: cancelled,
  });
  fetcher.mockResolvedValueOnce(new Response(stream, {
    headers: mode === "declared" ? { "content-length": String(MAX_PRICING_BYTES + 1) } : { "content-length": "1" },
  }));
  expect(await pricing.load()).toMatchObject({ catalog, fetchedAt: 1_000, stale: true });
  expect(cancelled).toHaveBeenCalledOnce();
  expect(chunks).toBeLessThanOrEqual(mode === "declared" ? 1 : MAX_PRICING_BYTES / (1024 * 1024) + 2);
  await pricing.load();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

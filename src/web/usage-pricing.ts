import { codexCacheModel } from "../codex/cache-policy.js";
import type { InferenceUsageCall } from "../codex/usage.js";

export const PRICING_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const MAX_PRICING_BYTES = 16 * 1024 * 1024;
export type PricingCatalog = Record<string, Record<string, unknown>>;

/** ccusage's token calculation method. Rates are USD per token, not per million.
 * https://ccusage.com/guide/cost-modes
 * Normalized input excludes cache reads and writes. Output includes reasoning tokens.
 */
export function estimateCallCost(call: InferenceUsageCall, catalog: PricingCatalog, perCall = true): number | null {
  const codex = call.provider === "openai-codex";
  if (codex && call.costReported && call.cost && finiteRate(call.cost.total) !== null) return call.cost.total;
  const serviceTier = call.serviceTier ?? call.requestedServiceTier;
  const tierSuffix = serviceTier && !["default", "standard", "auto"].includes(serviceTier) ? `_${serviceTier}` : "";
  const model = call.model.replace(/^openrouter\//, "").replace(/^openai-codex\//, "");
  const provider = call.provider === "openai-codex" ? "openai" : call.provider;
  const bare = model.replace(/^(openai|anthropic|google)\//, "");
  const keys = [`${provider}/${model}`, model];
  if (["openai", "openrouter", "anthropic", "google"].includes(provider)) keys.push(bare, bare.replace(/(\d)\.(\d)/g, "$1-$2"));
  const rates = keys.map(key => Object.hasOwn(catalog, key) ? catalog[key] : undefined).find(Boolean);
  if (rates) {
    // Delivered tier wins when the provider reports it. A requested tier is an
    // estimate; historical records never inherit today's fast-mode setting.
    const prompt = call.inputTokens + call.cacheReadTokens + call.cacheWriteTokens;
    // Old records are turn aggregates, so their sum is not a context-window size.
    const thresholds = perCall ? Object.keys(rates).flatMap(key => {
      const match = /^input_cost_per_token_above_(\d+)k_tokens(_[a-z][a-z0-9_-]*)?$/.exec(key);
      return match && (!match[2] || match[2] === tierSuffix) && prompt > Number(match[1]) * 1000 ? [Number(match[1])] : [];
    }) : [];
    const suffix = thresholds.length ? `_above_${Math.max(...thresholds)}k_tokens` : "";
    const rate = (key: string) => {
      const contextual = finiteRate(rates[`${key}${suffix}${tierSuffix}`]);
      if (contextual !== null) return contextual;
      // If context changes this category's standard rate, a missing combined
      // tier price is unknown. Never silently charge the standard tier instead.
      if (tierSuffix && suffix && finiteRate(rates[`${key}${suffix}`]) !== null) return null;
      return finiteRate(rates[`${key}${tierSuffix}`]);
    };
    const longWrite = codex ? call.cacheWrite12hTokens ?? 0 : call.cacheWrite1hTokens ?? 0;
    const anthropic = provider === "anthropic" || model.startsWith("anthropic/") || bare.startsWith("claude-");
    const longWriteKey = codex ? "cache_creation_input_token_cost_above_12hr" : "cache_creation_input_token_cost_above_1hr";
    const inputRate = rate("input_cost_per_token");
    const writeRate = rate("cache_creation_input_token_cost")
      ?? (codex && codexCacheModel(model) ? multiply(inputRate, 1.25) : null);
    // Derive missing write prices from the active tier's input rate.
    const longRate = finiteRate(rates[`${longWriteKey}${suffix}${tierSuffix}`])
      ?? (codex ? multiply(inputRate, 2.5)
        : anthropic ? multiply(inputRate, 2) : finiteRate(rates[`${longWriteKey}${tierSuffix}`]));
    const parts = [
      charge(call.inputTokens, inputRate),
      charge(call.outputTokens, rate("output_cost_per_token")),
      charge(call.cacheReadTokens, rate("cache_read_input_token_cost")),
      charge(call.cacheWriteTokens - longWrite, writeRate),
      charge(longWrite, longRate),
    ];
    if (parts.every((part): part is number => part !== null)) return parts.reduce((sum, part) => sum + part, 0);
  }
  // Router placeholders use zero rates. Never mistake those for free inference.
  // The SDK can price a payload-only priority request at its standard rate when
  // the response omits its tier. That saved cost is not a tier-aware fallback.
  const trustworthyCost = !tierSuffix || call.serviceTier === "priority" || call.serviceTier === "flex";
  const recorded = call.cost;
  if (trustworthyCost && recorded && [recorded.input, recorded.output, recorded.cacheRead, recorded.cacheWrite, recorded.total]
    .every(value => finiteRate(value) !== null) && recorded.total > 0) return recorded.total;
  return call.inputTokens + call.outputTokens + call.cacheReadTokens + call.cacheWriteTokens === 0 ? 0 : null;
}

function finiteRate(value: unknown): number | null { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null; }
function charge(tokens: number, rate: number | null): number | null { return tokens === 0 ? 0 : rate === null ? null : tokens * rate; }
function multiply(rate: number | null, factor: number): number | null { return rate === null ? null : rate * factor; }

const PRICING_TTL_MS = 86_400_000;
type PricingRefresh =
  | { phase: "empty" }
  | { phase: "fresh" | "backoff"; nextAttemptAt: number }
  | { phase: "refreshing"; done: Promise<number | null> };

/** One shared daily fetch, retaining the last good catalog during outages. */
export class UsagePricing {
  private catalog: PricingCatalog = {};
  private fetchedAt: number | null = null;
  private state: PricingRefresh = { phase: "empty" };
  constructor(private readonly fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch, private readonly now: () => number = Date.now) {}

  async load() {
    const state = this.state;
    if (state.phase === "refreshing" || state.phase === "empty" || this.now() >= state.nextAttemptAt) await this.refresh();
    return { catalog: this.catalog, source: "LiteLLM" as const, fetchedAt: this.fetchedAt,
      stale: this.fetchedAt === null || this.now() - this.fetchedAt >= PRICING_TTL_MS };
  }

  /** Bypass the daily timer and retry delay, sharing any download already in progress.
   * A failed attempt returns null even if the previous catalog is still fresh. */
  refresh(): Promise<number | null> {
    if (this.state.phase === "refreshing") return this.state.done;
    const done = this.download().then(next => {
      this.state = next;
      return next.phase === "fresh" ? this.fetchedAt : null;
    });
    this.state = { phase: "refreshing", done };
    return done;
  }

  private async download(): Promise<Extract<PricingRefresh, { nextAttemptAt: number }>> {
    try {
      const response = await this.fetcher(PRICING_URL, { signal: AbortSignal.timeout(5_000), headers: { "Cache-Control": "no-cache" } });
      if (!response.ok) throw new Error("Pricing download failed");
      const value: unknown = await readPricingJson(response);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid pricing catalog");
      const catalog: PricingCatalog = Object.fromEntries(Object.entries(value).filter((entry): entry is [string, Record<string, unknown>] => {
        const rates = entry[1];
        return rates !== null && typeof rates === "object" && !Array.isArray(rates)
          && finiteRate(rates.input_cost_per_token) !== null && finiteRate(rates.output_cost_per_token) !== null;
      }));
      if (!Object.keys(catalog).length) throw new Error("Empty pricing catalog");
      this.catalog = catalog;
      this.fetchedAt = this.now();
      return { phase: "fresh", nextAttemptAt: this.fetchedAt + PRICING_TTL_MS };
    } catch {
      return { phase: "backoff", nextAttemptAt: this.now() + 300_000 };
    }
  }
}

export const usagePricing = new UsagePricing();

async function readPricingJson(response: Response): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_PRICING_BYTES) {
    await response.body?.cancel();
    throw new Error("Pricing catalog exceeds size limit");
  }
  if (!response.body) throw new Error("Empty pricing response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PRICING_BYTES) throw new Error("Pricing catalog exceeds size limit");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

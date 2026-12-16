import { codexCacheModel, MIN_CACHE_TOKENS } from "../codex/cache-policy.js";
import type { InferenceUsageCall } from "../codex/usage.js";

function prompt(call: InferenceUsageCall) {
  return call.inputTokens + call.cacheReadTokens + call.cacheWriteTokens;
}

function assistant(call: InferenceUsageCall) {
  return call.provider === "openai-codex" && !call.aggregate && (!call.source || call.source === "assistant");
}

/** Only reclassify fresh input. Reported reads are a lower bound and a
 * positive write count means the provider already partitioned this prompt.
 */
export function estimateCodexCache(call: InferenceUsageCall, before?: InferenceUsageCall, after?: InferenceUsageCall) {
  if (!assistant(call) || call.cacheWriteTokens || call.costReported || !call.inputTokens) return;
  const model = codexCacheModel(call.model);
  const size = prompt(call);
  if (!model || size < MIN_CACHE_TOKENS) return;

  let eligible: number, matched: number;
  if (call.codexCache) {
    ({ eligible, matched } = call.codexCache);
  } else {
    // Historical records have no prompt digest. Use the next observed read
    // as evidence of a write, and bridge a dip only through a prefix observed
    // on BOTH sides. Never treat equal prompt sizes alone as a cache hit.
    const previous = before && assistant(before) && before.model === call.model && prompt(before) <= size ? before : undefined;
    const next = after && assistant(after) && after.model === call.model && prompt(after) >= size ? after : undefined;
    const observed = next && next.cacheReadTokens <= size ? next.cacheReadTokens : 0;
    eligible = observed;
    matched = Math.min(previous?.cacheReadTokens ?? 0, observed);
    if (call.cacheWriteReported !== true) {
      if (!model.trailingInstructions) eligible = size;
      if (previous && !call.cacheReadReported && !call.cacheReadTokens) {
        matched = previous.cacheReadTokens + previous.cacheWriteTokens;
        if (!model.trailingInstructions && !previous.cacheWriteReported) matched = prompt(previous);
        eligible = Math.max(eligible, matched);
      }
    }
  }
  if (eligible < MIN_CACHE_TOKENS) return;
  const read = Math.max(call.cacheReadTokens, matched >= MIN_CACHE_TOKENS ? matched : 0);
  const estimatedCacheReadTokens = read - call.cacheReadTokens;
  const estimatedCacheWriteTokens = Math.max(0, eligible - read);
  if (!estimatedCacheReadTokens && !estimatedCacheWriteTokens) return;
  return { estimatedCacheReadTokens, estimatedCacheWriteTokens };
}

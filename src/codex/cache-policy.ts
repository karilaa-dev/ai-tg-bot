// Default implicit caching for GPT-5.6 and later. Each reuse refreshes the
// 30-minute window. https://developers.openai.com/api/docs/guides/prompt-caching
export const CODEX_CACHE_MS = 30 * 60_000;
export const MIN_CACHE_TOKENS = 1_024;
export const IDLE_COMPACTION_LEAD_MS = 2 * 60_000;

export function codexCacheModel(model: string) {
  const match = /^(?:openai-codex\/|openai\/)?gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(model);
  if (!match) return;
  const major = Number(match[1]), minor = Number(match[2] ?? 0);
  if (major < 5 || major === 5 && minor < 6) return;
  return { trailingInstructions: major > 6 || major === 6 && minor >= 2 };
}

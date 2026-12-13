import { createHash } from "node:crypto";
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai";
import { asRecord } from "../util/records.js";

// Default implicit caching for GPT-5.6 and later. Each reuse refreshes the
// 30-minute window. https://developers.openai.com/api/docs/guides/prompt-caching
export const CODEX_CACHE_MS = 30 * 60_000;
export const MIN_CACHE_TOKENS = 1_024;

export function codexCacheModel(model: string) {
  const match = /^(?:openai-codex\/|openai\/)?gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(model);
  if (!match) return;
  const major = Number(match[1]), minor = Number(match[2] ?? 0);
  if (major < 5 || major === 5 && minor < 6) return;
  return { trailingInstructions: major > 6 || major === 6 && minor >= 2 };
}

// GPT-6.2+ appends top-level instructions after all cacheable input. Keep
// Codex's required instructions field short and put the actual prompt first.
// Do this before Pi compares WebSocket continuations and before hashing.
export function cacheCodexInstructions(payload: unknown): unknown {
  const body = asRecord(payload);
  if (!body?.prompt_cache_key || typeof body.model !== "string" || !codexCacheModel(body.model)?.trailingInstructions
    || !Array.isArray(body.input) || typeof body.instructions !== "string" || !body.instructions) return payload;
  return {
    ...body,
    instructions: "Follow the developer instructions in the conversation.",
    input: [{ role: "developer", content: [{ type: "input_text", text: body.instructions }] }, ...body.input],
  };
}

interface PromptPrefix {
  digest: string;
  items: number;
  at: number;
  tokens: number;
}

/** Compare the full request before Pi reduces it to a WebSocket continuation.
 * Keep only a digest on the session message. The usage report needs counts only.
 */
export function codexPromptPrefix(payload: unknown, context: Pick<TranscriptContext, "messages">, now = Date.now()) {
  const body = asRecord(payload);
  const model = typeof body?.model === "string" && codexCacheModel(body.model);
  if (!body || !model || !body.prompt_cache_key || !Array.isArray(body.input)
    || body.prompt_cache_options !== undefined) return;
  const { input, instructions, ...settings } = body;
  // Pi may follow a tool result with an incremental declaration. Its
  // implicit breakpoint is still the end of the tool result. A later
  // request can cache the new definition along with the next result.
  let items = input.length;
  while (items > 1 && asRecord(input[items - 1])?.type === "additional_tools") {
    items--;
    if (items > 1 && asRecord(input[items - 1])?.role === "developer") items--;
  }
  const last = asRecord(input[items - 1]);
  if (last?.role !== "user" && last?.type !== "function_call_output" && last?.type !== "custom_tool_call_output"
    && !(last?.role === "developer" && input.slice(0, items).every(item => asRecord(item)?.role === "developer"))) return;
  const previous = context.messages.findLast(message => message.role === "assistant") as
    (AssistantMessage & { codexPrefix?: PromptPrefix }) | undefined;
  const prefix = previous?.codexPrefix;
  // GPT-6.2+ places instructions *after* the cacheable input. Changing
  // only that suffix leaves an otherwise identical prefix reusable.
  if (!model.trailingInstructions) settings.instructions = instructions;
  const hash = createHash("sha256").update(JSON.stringify(settings));
  let matched = 0;
  for (let index = 0; index < items; index++) {
    hash.update("\n").update(JSON.stringify(input[index]));
    if (prefix && index + 1 === prefix.items && now >= prefix.at && now - prefix.at < CODEX_CACHE_MS
      && hash.copy().digest("hex") === prefix.digest) matched = prefix.tokens;
  }
  const digest = hash.digest("hex");
  // Use Pi's chars/4 approximation only for the uncached suffix.
  const trailing = model.trailingInstructions && typeof instructions === "string" ? instructions.length : 0;
  const additions = items < input.length ? JSON.stringify(input.slice(items)).length : 0;
  const suffix = Math.ceil((trailing + additions) / 4);
  return (message: AssistantMessage & { codexPrefix?: PromptPrefix }) => {
    const { input: fresh, cacheRead, cacheWrite } = message.usage;
    const eligible = cacheRead + cacheWrite + Math.max(0, fresh - suffix);
    const tokens = eligible >= MIN_CACHE_TOKENS ? eligible : 0;
    message.codexPrefix = { digest, items, at: now, tokens: cacheWrite > 0 ? cacheRead + cacheWrite : tokens };
    return { eligible: tokens, matched: Math.min(matched, tokens) };
  };
}

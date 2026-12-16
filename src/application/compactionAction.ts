import { type Locale } from "../locales.js";
import { z } from "zod";

const base = z.object({ kind: z.literal("compaction"), requestedAt: z.number(), updatedAt: z.number(), automatic: z.boolean().optional() });
export const CompactionActionSchema = z.discriminatedUnion("status", [
  base.extend({ status: z.literal("queued") }),
  base.extend({ status: z.literal("running"), startedAt: z.number() }),
  base.extend({ status: z.literal("succeeded"), startedAt: z.number(), finishedAt: z.number(), messagesCompacted: z.number().int().nonnegative().nullable() }),
  base.extend({ status: z.literal("failed"), startedAt: z.number().nullable(), finishedAt: z.number(),
    reason: z.enum(["no_context", "too_small", "recent", "unchanged", "failed", "interrupted"]), retryAt: z.number().nullable() }),
]);
export type CompactionAction = z.infer<typeof CompactionActionSchema>;
export const COMPACTION_ACTION_STALE_MS = 90_000;

export function savedCompactionAction(content: string, now = Date.now()): CompactionAction | undefined {
  try {
    const parsed = z.object({ action: CompactionActionSchema }).safeParse(JSON.parse(content));
    if (!parsed.success) return undefined;
    const action = parsed.data.action;
    if ((action.status === "queued" || action.status === "running") && now - action.updatedAt > COMPACTION_ACTION_STALE_MS) {
      return { ...action, status: "failed", startedAt: action.status === "running" ? action.startedAt : null,
        finishedAt: action.updatedAt, reason: "interrupted", retryAt: null };
    }
    return action;
  } catch { return undefined; }
}

const compactionLabels = {
  en: {
    queued: "Waiting to compact context",
    startsAfter: "Starts when the current reply finishes.",
    running: "Compacting context…",
    succeeded: "Context compacted",
    automaticRunning: "Compacting context before the cache expires…",
    automaticSucceeded: "Context compacted automatically",
    automaticFailed: "Automatic compaction skipped",
    unchangedHistory: "Your message history is unchanged.",
    no_context: "Finish one chat turn with Codex before compacting this conversation.",
    too_small: "The available context is still too small. Keep chatting first.",
    recent: "Context was just compacted. Wait a minute and continue chatting first.",
    unchanged: "There is not enough new context since the last compaction.",
    failed: "Could not compact context. Try again; your message history is safe.",
    interrupted: "Compaction was interrupted. Try again.",
    notNeeded: "Compaction not needed yet",
    notCompacted: "Context not compacted",
  },
  ru: {
    queued: "Ожидание сжатия контекста",
    startsAfter: "Начнётся после текущего ответа.",
    running: "Сжатие контекста…",
    succeeded: "Контекст сжат",
    automaticRunning: "Сжимаем контекст до истечения срока действия кеша…",
    automaticSucceeded: "Контекст сжат автоматически",
    automaticFailed: "Автоматическое сжатие пропущено",
    unchangedHistory: "История сообщений сохранена.",
    no_context: "Сначала дождитесь первого ответа Codex в этом чате.",
    too_small: "Доступный контекст ещё слишком мал. Продолжайте общение.",
    recent: "Контекст только что сжат. Подождите минуту и продолжите общение.",
    unchanged: "После прошлого сжатия пока недостаточно новой информации.",
    failed: "Не удалось сжать контекст. Попробуйте ещё раз; история сообщений сохранена.",
    interrupted: "Сжатие прервано. Попробуйте ещё раз.",
    notNeeded: "Сжатие пока не нужно",
    notCompacted: "Контекст не сжат",
  },
  uk: {
    queued: "Очікуємо на стиснення контексту",
    startsAfter: "Почнеться після поточної відповіді.",
    running: "Стискаємо контекст…",
    succeeded: "Контекст стиснуто",
    automaticRunning: "Стискаємо контекст до завершення терміну дії кешу…",
    automaticSucceeded: "Контекст стиснуто автоматично",
    automaticFailed: "Автоматичне стиснення пропущено",
    unchangedHistory: "Історію повідомлень збережено.",
    no_context: "Спочатку дочекайтеся першої відповіді Codex у цьому чаті.",
    too_small: "Контекст ще замалий. Продовжуйте розмову.",
    recent: "Контекст щойно стиснуто. Зачекайте хвилину й продовжуйте розмову.",
    unchanged: "Після останнього стиснення ще недостатньо нової інформації.",
    failed: "Не вдалося стиснути контекст. Спробуйте ще раз. Історію повідомлень збережено.",
    interrupted: "Стиснення перервано. Спробуйте ще раз.",
    notNeeded: "Стиснення поки не потрібне",
    notCompacted: "Контекст не стиснуто",
  },
};

export function compactionDescription(action: CompactionAction, language: Locale) {
  const t = compactionLabels[language];
  if (action.automatic) {
    if (action.status === "queued" || action.status === "running") return { title: t.automaticRunning, detail: "" };
    return { title: action.status === "succeeded" ? t.automaticSucceeded : t.automaticFailed, detail: t.unchangedHistory };
  }
  if (action.status === "queued") return { title: t.queued, detail: t.startsAfter };
  if (action.status === "running") return { title: t.running, detail: "" };
  if (action.status === "succeeded") return { title: t.succeeded, detail: t.unchangedHistory };
  const unnecessary = action.reason === "too_small" || action.reason === "recent" || action.reason === "unchanged";
  return { title: unnecessary ? t.notNeeded : t.notCompacted, detail: t[action.reason] };
}

export function compactionDuration(action: CompactionAction, now = Date.now()): number {
  const start = action.status === "queued" ? action.requestedAt : action.startedAt ?? action.requestedAt;
  const end = action.status === "failed" || action.status === "succeeded" ? action.finishedAt : now;
  return Math.max(0, end - start);
}

export function compactionTime(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

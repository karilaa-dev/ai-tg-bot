import type { QuestionItem } from "../application/question.js";
import { type Locale } from "../locales.js";
import type { InferenceUsageCall, VmUsage } from "../codex/usage.js";
import type { CompactionAction } from "../application/compactionAction.js";
import type { MemoryPage } from "../memory/view.js";
import type { ToolActivity } from "../ai/toolActivity.js";
import type { OpenUiLanguage } from "../openui/language.js";
import type { ChatSchedule } from "../scheduling/types.js";

export interface WebMemories extends MemoryPage {
  user: WebUser;
  enabled: boolean;
}

export interface WebUser {
  id: number;
  name: string | null;
  username: string | null;
  lastActivity: number;
  threadCount: number;
}

export function userLabel(user: Pick<WebUser, "id" | "name" | "username">): string {
  return user.username ? `@${user.username}` : user.name || `User ${user.id}`;
}

/** What an admin sees about one person: account, saved settings, and activity at a glance. */
export interface WebUserProfile {
  user: Pick<WebUser, "id" | "name" | "username">;
  registeredAt: number;
  /** The newest message or conversation, or registration when there is neither. */
  lastActivity: number;
  /** Whether the person may use the bot now; registered people can lose access. */
  allowed: boolean;
  admin: boolean;
  settings: {
    language: Locale;
    timeZone: string | null;
    /** From the named zone, or an offset saved in Telegram. */
    timezoneOffsetMinutes: number | null;
    streaming: boolean;
    memoryEnabled: boolean;
  };
  stats: { threads: number; archivedThreads: number; webThreads: number; messages: number; files: number; memories: number; passkeys: number };
  schedules: ChatSchedule[];
}

export interface WebThreadActivity {
  state: "queued" | "generating" | "delivering" | "stopping" | "interrupted";
  queuedTurns: number;
  /** When the current reply started generating; null while it waits in the queue. */
  startedAt?: number | null;
}

export type ThreadComputer = Pick<import("./device-types.js").DeviceWorkspace, "name" | "platform" | "mode">;

export interface WebThread {
  computer?: ThreadComputer;
  id: string;
  userId: number;
  title: string;
  archived: boolean;
  parentThreadId: string | null;
  forkPointMessageId: number | null;
  lastActivity: number;
  activity: WebThreadActivity | null;
}

export interface WebAttachment {
  id: string;
  name: string;
  size: number | null;
  mimeType: string | null;
  caption: string | null;
  kind?: "image" | "audio" | "file";
  description?: string | null;
  /** Only an inbound Telegram voice note, scoped to this message even if the file is reused. */
  telegramVoice?: boolean;
  transcription?: string | null;
  transcriptionTruncated?: boolean;
}

export interface WebMessage {
  minecraftSender?: { name: string; private: boolean };
  scheduled?: { title: string; time: number };
  scheduledReply?: boolean;
  browserOrigin?: string;
  browserSignIn?: boolean;
  browserThumbnail?: boolean;
  action?: CompactionAction;
  id: number;
  threadId: string;
  role: "user" | "assistant" | "system";
  text: string;
  thinking: string | null;
  toolActivity?: ToolActivity;
  questionId?: number;
  questionItems?: QuestionItem[];
  questionProgress?: { step: number; selected: number[][]; custom: string[] };
  questionOptions?: string[];
  questionAsync?: boolean;
  canFork?: boolean;
  createdAt: number;
  attachments: WebAttachment[];
  usage?: WebMessageUsage | null;
  openui?: string | null;
  openuiLanguage?: OpenUiLanguage;
  telegramSyncFailed?: boolean;
  /** Time from the start of generation until this reply was saved, when its turn is known. */
  durationMs?: number | null;
}

export interface WebUsageTotals {
  vm?: VmUsage;
  /** Separate from model costs. Estimates include days priced at the active-time base rate. */
  modalCost?: { usd: number; basis: "reported" | "allocated" | "estimated" };
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Estimated portions of the read and write totals, already included above. */
  estimatedCacheReadTokens: number;
  estimatedCacheWriteTokens: number;
  totalTokens: number;
  reasoningTokens: number | null;
  cacheReadRatio: number | null;
  recordedTurns: number;
  missingUsageTurns: number;
  unpricedTurns: number;
  estimatedCostUsd: number | null;
  fastModeCalls: number;
  standardModeCalls: number;
  unknownFastModeCalls: number;
  cacheReadReportedCalls: number;
  cacheWriteReportedCalls: number;
  cacheReadUnreportedCalls: number;
  cacheWriteUnreportedCalls: number;
  /** Legacy aggregates count as one usage record; their exact call count is unknown. */
  aggregateUsageEntries: number;
}

export interface WebModelUsage extends WebUsageTotals { provider: string; model: string; fastMode: boolean }

type UsageCosts = Pick<WebUsageTotals, "estimatedCostUsd" | "modalCost" | "missingUsageTurns" | "unpricedTurns"> & {
  modalCostsIncomplete?: boolean;
};
export interface WebUserUsage extends UsageCosts, Pick<WebUser, "id" | "name" | "username"> {
  settings: Pick<WebUserProfile["settings"], "language" | "memoryEnabled" | "streaming">;
  totalTokens: number;
  /** Subtotal already included in the model and sandbox amounts. */
  minecraft?: UsageCosts & { sessions: number; activeMs: number; totalTokens: number };
  topModel: Pick<WebModelUsage, "provider" | "model" | "fastMode" | "unknownFastModeCalls" | "totalTokens"> | null;
}

/** Model costs exclude sandbox charges. Keep an unknown amount distinct from a quiet period. */
export function usageEstimate(usage: UsageCosts, modalCostsIncomplete = usage.modalCostsIncomplete) {
  const partial = !!(usage.missingUsageTurns || usage.unpricedTurns || modalCostsIncomplete || usage.estimatedCostUsd === null);
  const usd = (usage.estimatedCostUsd ?? 0) + (usage.modalCost?.usd ?? 0);
  return { usd: partial && !usd ? null : usd, partial };
}

/** Per-call counters stay as recorded. The estimate splits part of inputTokens. */
export interface WebUsageCall extends InferenceUsageCall {
  estimatedCacheReadTokens?: number;
  estimatedCacheWriteTokens?: number;
}
export interface WebMessageUsage extends WebUsageTotals {
  computer?: ThreadComputer;
  models: WebModelUsage[];
  modelCalls: number | null;
  calls?: WebUsageCall[];
}
export interface WebUsageReport {
  user?: Pick<WebUser, "id" | "name" | "username"> | null;
  /** Only included for the admin overview across all users. */
  users?: WebUserUsage[];
  totals: WebUsageTotals;
  unassignedModalCostUsd?: number;
  modalCostsIncomplete?: boolean;
  dailyTruncated: boolean;
  daily: (WebUsageTotals & { date: string; modalCostsIncomplete?: boolean })[];
  models: WebModelUsage[];
  threads: (WebUsageTotals & { id: string; userId: number; title: string; archived: boolean;
    minecraft?: { sessions: number; activeMs: number; modalCostsIncomplete?: boolean } })[];
  pricing: { source: "LiteLLM"; fetchedAt: number | null; stale: boolean };
  since: number | null;
  until: number;
}

export interface WebPage<T> { items: T[]; nextOffset: number | null }
export interface WebHistory {
  /** Admin transcripts follow the owner's cloud progress preference and computer mode. */
  groupedActivity?: boolean;
  user: WebUser;
  thread: WebThread;
  chain: Pick<WebThread, "id" | "title" | "parentThreadId" | "forkPointMessageId">[];
  messages: WebMessage[];
  olderCursor: number | null;
  newerCursor: number | null;
  autoLoadMaxBytes: number;
  maxFileBytes: number;
}

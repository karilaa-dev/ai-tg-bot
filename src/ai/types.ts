import { type Api } from "grammy";
import type { AppConfig } from "../config.js";
import type { AppDatabase } from "../db/index.js";
import type { Repos } from "../db/repos/index.js";
import type { TurnRunMessage } from "../db/repos/turnRuns.js";
import type { MessageKind, MessageRow, ThreadRow, TurnRunRow, UserRow } from "../db/types.js";
import type { Logger } from "../logger.js";
import type { FileRow } from "../db/types.js";
import type { CodexRuntimeService } from "../codex/runtime.js";
import type { ResolvedChatFile } from "../files/source.js";
import { type InferenceUsageDelta } from "../codex/usage.js";
import { OutgoingBuffers } from "../files/outgoingBuffers.js";
import type { ToolActivity } from "./toolActivity.js";
import type { OpenUiLanguage } from "../openui/language.js";
import type { FileResolver } from "../files/resolver.js";

export interface TurnInferenceMetadata {
  provider?: string;
  model?: string;
  usage?: InferenceUsageDelta;
  browserHandoff?: import("../browserUse/handoff.js").BrowserHandoff;
  openui?: string;
  openuiLanguage?: OpenUiLanguage;
  toolActivity?: ToolActivity;
}

export interface TurnDraft {
  text: string;
  thinking: string;
  toolActivity?: ToolActivity;
}

export interface TurnInput {
  api: Api;
  chatId: number;
  messageThreadId?: number;
  config: AppConfig;
  db: AppDatabase;
  repos: Repos;
  logger: Logger;
  user: UserRow;
  thread: ThreadRow;
  text: string;
  userMessageKind?: MessageKind;
  userMessageContent?: unknown;
  userMessageId?: number;
  turnRunId?: number;
  /** Set by the durable queue, independent of user text or subsequent steering. */
  scheduledTurnId?: number;
  /** Transport that started the turn and owns its drafts and placeholder. */
  origin?: TurnRunRow["origin"];
  /** Most recent client if a follow-up arrived before delivery. */
  replyOrigin?: TurnRunRow["origin"];
  signal?: AbortSignal;
  steering?: {
    open(): Promise<void>;
    available?(): boolean;
    /** Close intake if this is the final model cycle and there are no pending messages. */
    pending(final: boolean): Promise<TurnRunMessage[]>;
    applied(runId: number, turnId: string): Promise<void>;
  };
  /** Request cancellation of this exact turn, even if a later turn has started. */
  onCancel?: () => Promise<boolean>;
  /** An async prompt is already visible and can be the sole result of this turn. */
  asyncQuestionId?: number;
  asyncNoticeId?: number;
  onDraft?: (draft: TurnDraft) => void;
  telegramPlaceholder?: { messageId: number; state: "pending" | "attempted" };
  outgoingBuffers?: OutgoingBuffers;
  deliveryTiming?: { startedAt: number; firstTextMs?: number; firstFileMs?: number; lastFileMs?: number };
  onUserMessagePersisted?: (message: MessageRow) => Promise<void>;
  onInferenceUsage?: (result: { provider?: string; model?: string; usage: InferenceUsageDelta; idleCompactionExpiresAt?: number }) => Promise<void>;
  onAwaitingDelivery?: (result: {
    assistantMessageId: number;
    provider?: string;
    model?: string;
    usage?: InferenceUsageDelta;
  }) => Promise<void>;
  onDeliveryStarting?: () => boolean;
  onDeliveryConfirmed?: (result: { assistantMessageId: number }) => Promise<void>;
  onDeliveryUnknown?: (result: { assistantMessageId: number; failureCode: string }) => Promise<void>;
  onDeliveryFailed?: (result: { assistantMessageId: number; failureCode: string }) => Promise<void>;
  onExecutionFailure?: (failureCode: string) => Promise<void>;
  resolveFile?: (file: FileRow, signal?: AbortSignal) => Promise<ResolvedChatFile>;
  fileResolver?: FileResolver;
  codex?: Pick<CodexRuntimeService, "runtime">;
  t: (key: string, params?: Record<string, string | number>, locale?: UserRow["lang"]) => string;
}

export type TurnRunner = (input: TurnInput) => Promise<void>;


export type ThinkingDelivery = {
  handled: true;
  messageIds: number[];
};

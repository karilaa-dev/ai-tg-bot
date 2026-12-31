import { z } from "zod";
import { type Locale } from "../locales.js";
import type { WebHistory, WebMemories, WebPage, WebThread, WebUsageReport } from "./types.js";
import type { TurnDraft } from "../ai/types.js";

import type { ChatSchedule, ChatScheduleInput, ChatSchedulePatch } from "../scheduling/types.js";
export type { ChatSchedule, ChatScheduleInput, ChatSchedulePatch } from "../scheduling/types.js";

export interface ToyThread {
  head?: string;
  id: string;
  toy: string;
  title: string;
  preview: string;
  lastActivity: number;
}

export interface ToyMessage { role: "user" | "assistant"; content: string; requestId?: string }
export interface ToyHistory extends ToyThread { messages: ToyMessage[]; revision: number }

export interface ChatProfile {
  id: number;
  name: string | null;
  username: string | null;
}

export type ChatSession =
  | { authenticated: false; loginAvailable: boolean; passkeyAvailable?: boolean }
  | { authenticated: true; user: ChatProfile; botUsername: string; maxFileBytes: number; admin: boolean; passkeyAvailable?: boolean };

export interface ChatSettings {
  language: Locale;
  /** An IANA zone such as Europe/Berlin, or null when none is named. */
  timeZone: string | null;
  /** The current offset in minutes, from the named zone or an offset saved in Telegram; read-only. */
  timezoneOffsetMinutes: number | null;
  streaming: boolean;
  cloudActivity: boolean;
  memoryEnabled: boolean;
}

export type ChatSettingsPatch = Partial<Omit<ChatSettings, "timezoneOffsetMinutes">>;

export interface ChatThread extends WebThread {
  device?: import("./device-types.js").DeviceWorkspace;
  preview?: string;
  searchMatch?: { messageId: number; text: string } | null;
  origin: "telegram" | "web";
  topicId: number | null;
  unread: boolean;
  lastMessageId: number | null;
}

export interface ChatHistory extends Omit<WebHistory, "thread"> {
  thread: ChatThread;
  draft?: TurnDraft | null;
}

export interface ChatSendResult {
  turnId: number;
  messageId: number;
  queued: boolean;
}

export const ChatSendSchema = z.object({
  text: z.string().max(32_000),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
  browserMessageId: z.number().int().positive().optional(),
  questionId: z.number().int().positive().optional(),
  questionAnswers: z.array(z.string().min(1).max(32_000)).min(1).max(512).optional(),
}).refine(input => !input.questionAnswers || (input.questionId && input.questionAnswers.join(", ") === input.text.trim()));

export interface ComputerUploadClaim {
  files: import("../devices/files.js").ComputerUpload[];
  publish(): Promise<void>;
  release(accepted: boolean): void;
}
export type ChatSendInput = z.infer<typeof ChatSendSchema> & {
  files?: ChatUploadFile[];
  claimUploads?: () => Promise<ComputerUploadClaim>;
};
export type ChatUploadFile = Pick<File, "name" | "size" | "type" | "arrayBuffer">;

/** User ids here always come from the verified session, never a request body. */
export interface ChatService {
  schedules(userId: number): Promise<{ items: ChatSchedule[] }>;
  createSchedule(userId: number, input: ChatScheduleInput): Promise<ChatSchedule>;
  updateSchedule(userId: number, id: string, patch: ChatSchedulePatch): Promise<ChatSchedule>;
  deleteSchedule(userId: number, id: string): Promise<void>;
  profile(userId: number): Promise<ChatProfile>;
  /** The account's current Telegram profile photo, or null when it has none or hides it from bots. */
  avatar(userId: number): Promise<{ bytes: Uint8Array; mime: string } | null>;
  threads(userId: number, offset: number, search?: string): Promise<WebPage<ChatThread>>;
  history(userId: number, threadId: string, before?: number, after?: number): Promise<ChatHistory>;
  requireThread(userId: number, threadId: string): Promise<void>;
  markRead(userId: number, threadId: string, messageId: number): Promise<{ readMessageId: number | null; unread: boolean }>;
  createThread(userId: number, title?: string, device?: import("./device-types.js").DeviceWorkspace): Promise<ChatThread>;
  send(userId: number, threadId: string, input: ChatSendInput): Promise<ChatSendResult>;
  stop(userId: number, threadId: string): Promise<void>;
  fork(userId: number, threadId: string, messageId?: number): Promise<ChatThread>;
  compact(userId: number, threadId: string): Promise<{ messageId: number }>;
  settings(userId: number): Promise<ChatSettings>;
  updateSettings(userId: number, patch: ChatSettingsPatch): Promise<ChatSettings>;
  memories(userId: number, offset: number): Promise<WebMemories>;
  deleteMemory(userId: number, memoryId: number): Promise<void>;
  usage(userId: number, days: number, signal?: AbortSignal): Promise<WebUsageReport>;
}

/** A registered passkey as the account's owner sees it; key material never leaves the server. */
export interface ChatPasskey {
  /** The Base64URL credential ID, as the Signal API expects it. */
  id: string;
  name: string;
  /** The provider derived from the AAGUID, only as a display hint. */
  provider: string | null;
  synced: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface ChatPasskeys {
  /** The relying party ID and Base64URL user handle the passkeys belong to, for the Signal API. */
  rpId: string;
  userId: string;
  passkeys: ChatPasskey[];
  /** True while the account has never been offered a passkey and has none. */
  prompt: boolean;
  limit: number;
}

/** Whether this browser claimed the account's one-time passkey offer and should show it. */
export interface ChatPasskeyPrompt {
  offer: boolean;
}

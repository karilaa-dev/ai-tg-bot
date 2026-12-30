import type { z } from "zod";
import type { DeviceWorkspace } from "../../web/device-types.js";
import type { AppConfig } from "../../config.js";
import type { AppDatabase } from "../../db/index.js";
import type { Repos } from "../../db/repos/index.js";
import type { FileRow, StoredFileType, ThreadRow, UserRow } from "../../db/types.js";
import type { Logger } from "../../logger.js";
import type { ResolvedChatFile } from "../../files/source.js";
import type { CommandRuntime } from "../../sandbox/types.js";
import { MAX_FILE_BYTES } from "../../files/limits.js";
import type { BrowserUseToolRuntime } from "../../browserUse/runtime.js";
import type { OutgoingFiles } from "../../files/outgoingFiles.js";
import type { ThreadScope } from "../../memory/retrieval.js";
import type { OfficeValidation } from "../../office/validation.js";

export type CodexProvider = "openai" | "openai-codex";
export type ImageGeneration = "native" | "api" | "off";

export interface ToolBuildInput {
  device?: DeviceWorkspace;
  scheduledTurnId?: number;
  config: AppConfig;
  db: AppDatabase;
  repos: Repos;
  user: UserRow;
  thread: ThreadRow;
  origin?: ThreadRow["origin"];
  imageGeneration?: ImageGeneration;
  maxMessageId?: number;
  currentScope?: () => Promise<ThreadScope>;
  stageWorkspaceFile?: (path: string, signal?: AbortSignal) => Promise<string>;
  outgoingFiles?: OutgoingFiles;
  officeValidation?: OfficeValidation;
  responseDraft?: {
    text: string;
    browserHandoff?: import("../../browserUse/handoff.js").BrowserHandoff;
    openui?: string;
    openuiAttachmentIds?: string[];
    openuiLanguage?: import("../../openui/language.js").OpenUiLanguage;
  };
  logger?: Logger;
  commandRuntime?: CommandRuntime;
  browserRuntime?: BrowserUseToolRuntime;
  resolveFile?: (file: FileRow, signal?: AbortSignal) => Promise<ResolvedChatFile>;
}

export const MAX_LOADED_MESSAGE_CHARS = 8000;
export const MAX_FILE_MB = MAX_FILE_BYTES / (1024 * 1024);

interface BotToolDefinition<Input = unknown, Output = unknown> {
  description: string;
  inputSchema: z.ZodType<Input>;
  execute: (input: Input, signal?: AbortSignal) => Promise<Output>;
  toModelOutput?: (input: { toolCallId: string; input: Input; output: Output }) => unknown | Promise<unknown>;
  toToolDetails?: (input: { toolCallId: string; input: Input; output: Output }) => unknown | Promise<unknown>;
}

export type BotToolRegistry = Record<string, BotToolDefinition<any, any>>;

export function defineBotTool<Input, Output>(definition: BotToolDefinition<Input, Output>): BotToolDefinition<Input, Output> {
  return definition;
}

interface LoadMessageFileEntry {
  file_id: string;
  type: StoredFileType;
  name: string;
  summary: string | null;
  inline: boolean;
  source_only: boolean;
  recommended_tool: "inspect_office_file" | "materialize_chat_files" | "load_message" | "inspect_media";
}

interface LoadMessageImageEntry {
  file_id: string;
  name: string;
  caption: string | null;
  note: string;
}

export type LoadMessageResult =
  | { error: string }
  | {
      message_id: number;
      role: string;
      kind: string | null;
      text: string;
      truncated: boolean;
      files: LoadMessageFileEntry[];
      images: LoadMessageImageEntry[];
      materialized_file_ids: string[];
      durable_file_ids: string[];
      sandbox_file_ids: string[];
    };

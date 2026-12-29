import { officeFormat } from "../../office/formats.js";
import { z } from "zod";
import { threadChainScope } from "../../memory/retrieval.js";
import { chatFileMarker } from "../../files/contextMarker.js";
import { isAbortError } from "../../files/cancel.js";
import { mediaGuidance } from "./mediaSource.js";
import type { FileRow } from "../../db/types.js";
import {
  MAX_LOADED_MESSAGE_CHARS,
  defineBotTool,
  type LoadMessageResult,
  type ToolBuildInput,
} from "./types.js";

const MAX_RELOADED_FILES = 5;

export function createLoadMessageTool(input: ToolBuildInput) {
  return defineBotTool<{ message_id: number; file_ids?: string[] }, LoadMessageResult>({
    description: input.device
      ? "Read a prior chat message and attachment metadata. Use materialize_chat_files to get file paths on the computer." :
      "Read an earlier message and its attachment metadata by message_id. Check role and truncation before quoting. Supply only the file_ids needed for vision or extracted text. For source-only files this returns metadata. Use materialize_chat_files for original bytes.",
    inputSchema: z.object({
      message_id: z.number().int().positive(),
      file_ids: z.array(z.string().uuid()).max(MAX_RELOADED_FILES).optional(),
    }),
    execute: async ({ message_id, file_ids = [] }, signal): Promise<LoadMessageResult> => {
      input.logger?.debug("tool load_message starting", { threadId: input.thread.id, messageId: message_id });
      const row = await input.repos.messages.get(message_id);
      const scope = await (input.currentScope?.() ?? threadChainScope(input.repos, input.thread, input.maxMessageId));
      if (!row || !scope.messageIds.includes(row.id)) {
        input.logger?.debug("tool load_message not found", { threadId: input.thread.id, messageId: message_id });
        return { error: "message not found in this thread" };
      }
      const files = await input.repos.files.listForMessage(row.id);
      const requestedIds = [...new Set(file_ids)];
      const byId = new Map(files.map((file) => [file.id, file]));
      const invalidIds = requestedIds.filter((fileId) => !byId.has(fileId));
      if (invalidIds.length) return { error: `files not attached to message #${row.id}: ${invalidIds.join(", ")}` };
      const materializedIds: string[] = [];
      const durableIds: string[] = [];
      const sandboxIds: string[] = [];
      if (input.device) sandboxIds.push(...requestedIds);
      else if (requestedIds.length) {
        for (const fileId of requestedIds) {
          const file = byId.get(fileId)!;
          if (file.type === "audio") { sandboxIds.push(fileId); continue; }
          if (file.type === "pdf" || file.type === "docx" || file.extraction_status === "source_only") {
            sandboxIds.push(fileId);
            continue;
          }
          try {
            if (!input.resolveFile) throw new Error("chat attachment byte access is unavailable");
            await input.resolveFile(file, signal);
            materializedIds.push(fileId);
          } catch (error) {
            if (isAbortError(error) || signal?.aborted || !await hasDurableDocumentContext(input, file)) throw error;
            durableIds.push(fileId);
            input.logger?.warn("tool load_message using durable extracted document context", {
              threadId: input.thread.id,
              messageId: row.id,
              fileId,
              error: String(error),
            });
          }
        }
      }
      input.logger?.info("tool load_message complete", {
        threadId: input.thread.id,
        messageId: row.id,
        files: files.length,
        materializedFiles: materializedIds,
        durableFiles: durableIds,
        sandboxFiles: sandboxIds,
      });
      return {
        message_id: row.id,
        role: row.role,
        kind: row.kind,
        text: row.text_plain.slice(0, MAX_LOADED_MESSAGE_CHARS),
        truncated: row.text_plain.length > MAX_LOADED_MESSAGE_CHARS,
        files: files.map((file) => ({
          file_id: file.id,
          type: file.type,
          name: file.name,
          summary: file.summary,
          inline: Boolean(file.is_inline),
          source_only: file.extraction_status === "source_only",
          recommended_tool: input.device ? "materialize_chat_files" as const : mediaGuidance(file)?.tool ?? (officeFormat(file.name, file.mime_type)
            ? "inspect_office_file" as const
            : file.type === "pdf" || file.type === "docx" || file.extraction_status === "source_only"
            ? "materialize_chat_files" as const
            : "load_message" as const),
        })),
        images: files
          .filter((file) => file.type === "image")
          .map((file) => ({
            file_id: file.id,
            name: file.name,
            caption: file.summary,
            note: input.device ? "Use materialize_chat_files for the file path on this computer." : materializedIds.includes(file.id)
              ? "image included in this result"
              : file.extraction_status === "source_only" ? "use materialize_chat_files to inspect the original image in the sandbox"
              : "pass this file_id in load_message.file_ids to restore image bytes for this turn",
          })),
        materialized_file_ids: materializedIds,
        durable_file_ids: durableIds,
        sandbox_file_ids: sandboxIds,
      };
    },
    toModelOutput: async ({ output }) => {
      if ("error" in output) return { type: "error-json", value: output };
      const value: unknown[] = [{ type: "text", text: JSON.stringify(output) }];
      if (input.device) return { type: "content", value };
      const files = await input.repos.files.listForMessage(output.message_id);
      for (const id of [...output.materialized_file_ids, ...output.durable_file_ids]) {
        const file = files.find(entry => entry.id === id);
        if (!file) continue;
        if (file.type === "image" && input.resolveFile) {
          const resolved = await input.resolveFile(file);
          value.push({ type: "text", text: chatFileMarker(id) },
            { type: "image-data", data: resolved.bytes.toString("base64"), mediaType: resolved.mimeType ?? "image/jpeg" });
        } else if (file.content_md && file.is_inline) {
          value.push({ type: "text", text: chatFileMarker(id) + "\n" + file.content_md });
        }
      }
      return { type: "content", value };
    },
  });
}

async function hasDurableDocumentContext(input: ToolBuildInput, file: FileRow): Promise<boolean> {
  if (file.type === "image" || file.type === "other" || file.extraction_status !== "ready") return false;
  if (file.is_inline) return file.content_md !== null;
  return (await input.repos.files.chunks(file.id)).length > 0;
}

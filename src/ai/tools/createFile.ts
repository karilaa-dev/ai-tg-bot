import { z } from "zod";
import { MAX_CREATED_FILES_PER_ANSWER } from "../../files/limits.js";
import { chatFileMarker } from "../../files/contextMarker.js";
import { toToolError } from "./helpers.js";
import { MAX_FILE_MB, defineBotTool, type ToolBuildInput } from "./types.js";

export const CreateFileSchema = z.object({
  path: z.string().regex(/^\//, "path must be an absolute virtual path"),
  name: z.string().min(1).max(255).optional(),
  mime: z.string().max(255).optional(),
  caption: z.string().max(1024).optional(),
  delivery: z.enum(["auto", "photo", "photo_only", "document"]).default("auto"),
});

export function createCreateFileTool(input: ToolBuildInput) {
  return defineBotTool({
    holdsCommandActivity: true,
    description:
      `Queue a workspace file when you need its file_id or more work remains before finish_response. Use logical paths such as /report.txt under /home/user/workspace. Copy read-only chat sources there first. A successful retry at the same path replaces the queued file. Up to ${MAX_CREATED_FILES_PER_ANSWER} files per answer, each at most ${MAX_FILE_MB} MB, any format. Office files require approval. Use document for exact bytes. Images sent as auto or photo may fall back to documents. Use photo_only to forbid fallback.`,
    inputSchema: CreateFileSchema,
    execute: async ({ path: virtualPath, name, mime, caption, delivery = "auto" }, signal) => {
      try {
        if (!input.outgoingFiles) throw new Error("Attachment queue is unavailable.");
        const result = await input.outgoingFiles.workspace([{ path: virtualPath, name, mime, caption, delivery }], signal);
        if (result.errors.length) throw new Error(result.errors[0]!.error.replace(/^Error: /, ""));
        const { attachment: prepared, replaced } = result.prepared[0]!;
        const used = input.outgoingFiles.items.length;
        input.logger?.info("tool create_file complete", {
          threadId: input.thread.id,
          fileId: prepared.fileId,
          name: prepared.name,
          type: prepared.type,
          bytes: prepared.size,
          replaced,
          filesUsed: used,
          filesLimit: MAX_CREATED_FILES_PER_ANSWER,
        });
        return {
          file_id: prepared.fileId,
          marker: chatFileMarker(prepared.fileId),
          name: prepared.name,
          type: prepared.type,
          size: prepared.size,
          caption: prepared.caption ?? null,
          status: `1 file ${replaced ? "replaced" : "attached"} (${used}/${MAX_CREATED_FILES_PER_ANSWER} used)`,
          attached_files_used: used,
          attached_files_limit: MAX_CREATED_FILES_PER_ANSWER,
        };
      } catch (err) {
        return toToolError(input, "create_file", err, { threadId: input.thread.id, path: virtualPath });
      }
    },
  });
}

import { checkOpenUiAttachments } from "../openui.js";
import { z } from "zod";
import { MAX_CREATED_FILES_PER_ANSWER } from "../../files/limits.js";
import { toToolError, workspacePath } from "./helpers.js";
import { MAX_FILE_MB, defineBotTool, type ToolBuildInput } from "./types.js";

export const createFileSchema = (input: ToolBuildInput) => z.object({
  path: workspacePath(input),
  name: z.string().min(1).max(255).optional(),
  mime: z.string().max(255).optional(),
  caption: z.string().max(1024).optional(),
  delivery: z.enum(["auto", "photo", "photo_only", "document"]).default("auto")
    .describe("Use auto or photo for pictures and collages. Use document for images only when the user requests a file or original bytes. Use photo_only to forbid document fallback."),
});

export function createCreateFileTool(input: ToolBuildInput) {
  return defineBotTool({
    description: input.device
      ? `Link to a file in the selected folder. It stays on the computer and is available while connected. Use /report.txt for report.txt in that folder. Up to ${MAX_CREATED_FILES_PER_ANSWER} files, each at most ${MAX_FILE_MB} MB.`
      : `Queue one workspace file for delivery with your final answer. Use an absolute path such as /home/user/workspace/report.txt. Copy read-only chat sources there first. A successful retry at the same path replaces the queued file. Up to ${MAX_CREATED_FILES_PER_ANSWER} files per answer, each at most ${MAX_FILE_MB} MB, any format. Office files require approval. Images default to Telegram photos with document fallback.`,
    inputSchema: createFileSchema(input),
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
      } finally {
        checkOpenUiAttachments(input);
      }
    },
  });
}

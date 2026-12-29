import { officeFormat, officeImportTarget } from "../../office/formats.js";
import { MAX_FILE_BYTES } from "../../files/limits.js";
import { z } from "zod";
import { resolveThreadFiles } from "../../sandbox/threadFiles.js";
import type { FileRow } from "../../db/types.js";
import { mediaGuidance } from "./mediaSource.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

const MAX_FILES_PER_CALL = 5;

export function createMaterializeChatFilesTool(input: ToolBuildInput) {
  const fileIds = z.array(z.string().uuid()).min(1).max(MAX_FILES_PER_CALL);
  const schema: z.ZodType<{ file_ids?: string[]; workspace_path?: string }> = input.device
    ? z.object({ file_ids: fileIds })
    : z.object({
      file_ids: fileIds.optional(),
      workspace_path: z.string().startsWith("/").max(4096).optional(),
    }).refine(value => !!value.file_ids !== !!value.workspace_path, "Supply file_ids or workspace_path.");
  return defineBotTool({
    description: input.device
      ? "Copy selected chat attachments by file_ids into the working folder on the connected computer. Use the exact paths returned for commands."
      : "Restore chat attachments by file_ids for sandbox use. Alternatively, give one workspace_path to make a temporary read-only copy for tools such as Video Understanding. This does not send the file to the user. Use the exact returned path.",
    inputSchema: schema,
    execute: async ({ file_ids, workspace_path }, signal) => {
      if (workspace_path) {
        if (!input.stageWorkspaceFile) return { error: "Read-only staging unavailable. Use the original workspace path locally." };
        const path = await input.stageWorkspaceFile(workspace_path, signal);
        return { path, files: [], available: 1 };
      }
      const startedAt = Date.now();
      if (!input.commandRuntime) return { error: "Sandbox command runtime is unavailable." };
      const requestedIds = [...new Set(file_ids)];
      const { files: scopedFiles, descriptors } = await resolveThreadFiles(input, signal, requestedIds);
      const sync = descriptors.length
        ? await input.commandRuntime.materializeFiles({
            userId: input.user.tg_id,
            threadId: input.thread.id,
            files: descriptors,
            signal,
          })
        : { directory: input.device?.folder ?? "/home/user/telegram-files", available: 0, files: [] };
      const restored = new Map(sync.files.map((file) => [file.fileId, file]));
      const fileById = new Map(scopedFiles.map((file) => [file.id, file]));
      const files = requestedIds.map((fileId) => {
        const file = fileById.get(fileId);
        if (!file) {
          return {
            file_id: fileId,
            original_name: null,
            mime_type: null,
            path: null,
            status: "source_unavailable" as const,
            recommended_tools: [],
            error_code: "file_not_found_in_thread",
          };
        }
        const materialized = restored.get(fileId);
        return {
          file_id: fileId,
          original_name: file.name,
          mime_type: file.mime_type,
          path: materialized?.path ?? null,
          status: materialized?.status ?? "source_unavailable" as const,
          recommended_tools: input.device ? [] : recommendedTools(file),
          ...(materialized?.errorCode
            ? { error_code: materialized.errorCode }
            : materialized ? {} : { error_code: "restorable_source_missing" }),
        };
      });
      const available = files.filter(file => file.status === "available").length;
      input.logger?.info("tool materialize_chat_files complete", {
        threadId: input.thread.id,
        requested: requestedIds.length,
        available,
        latencyMs: Date.now() - startedAt,
        statuses: files.map((file) => ({ fileId: file.file_id, status: file.status })),
      });
      return { directory: sync.directory, files, ...(!available ? { error: "No requested file could be restored." } : {}) };
    },
  });
}

function recommendedTools(file: FileRow): string[] {
  const media = mediaGuidance(file);
  if (media) return [media.hint];
  if (file.type === "pdf") {
    return [
      "pdf-inspector detect <path> --json",
      "pdf-inspector <path> -o /home/user/workspace/<name>.md",
      `render_pdf_pages({ file_id: ${JSON.stringify(file.id)}, pages: [1] }) for scanned or image-only pages`,
    ];
  }
  const target = officeImportTarget(file.name);
  if (target) return [`office-files import <path> converted${target}`, `office-files inspect converted${target}`];
  const format = officeFormat(file.name, file.mime_type);
  if (format || file.type === "docx") {
    const inspect = ["office-files inspect <path>", `inspect_office_file({ file_id: ${JSON.stringify(file.id)} })`];
    if (format === ".pptx") return [...inspect, "Read pptx-edit for template-preserving changes with office-python"];
    if (format === ".xlsx") return [...inspect, "Read xlsx for formulas and edits with office-python"];
    return [...inspect, "docx outline <path>", "docx read <path>", "Use office-python for scripts importing docx"];
  }
  if (file.type === "image") return file.size > MAX_FILE_BYTES
    ? ["resize the original in the workspace and inspect it with view_image"]
    : ["load_message with this file id for model vision"];
  return ["rg, sed, awk, file, or another relevant sandbox command"];
}

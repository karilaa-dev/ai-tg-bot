import { z } from "zod";
import { officeFormat } from "../../office/formats.js";
import { decodeOutline } from "../../files/ingest.js";
import { getScopedFile } from "./helpers.js";
import { mediaGuidance } from "./mediaSource.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createReadFileSectionTool(input: ToolBuildInput) {
  return defineBotTool({
    description:
      "Read consecutive indexed chunks by file_id. Start at a search hit’s chunk_index, or use -1 for the outline. Check neighboring chunks when a passage crosses a boundary.",
    inputSchema: z.object({
      file_id: z.string().uuid(),
      chunk_index: z.number().int().min(-1),
      count: z.number().int().min(1).max(8).default(1),
    }),
    execute: async ({ file_id, chunk_index, count }) => {
      input.logger?.debug("tool read_file_section starting", {
        threadId: input.thread.id,
        fileId: file_id,
        chunkIndex: chunk_index,
        count,
      });
      const file = await getScopedFile(input, file_id);
      if (!file) {
        input.logger?.debug("tool read_file_section not found", { threadId: input.thread.id, fileId: file_id });
        return { error: "file not found in this thread" };
      }
      if (file.extraction_status === "source_only") {
        if (input.device) return { error: "not_indexed", file_id, message: "Use materialize_chat_files to inspect the original on the computer." };
        const media = mediaGuidance(file);
        if (media) return { error: "media_not_indexed", file_id, message: media.hint };
        return {
          error: "sandbox_required",
          file_id,
          message: officeFormat(file.name, file.mime_type)
            ? "Use inspect_office_file with this file_id, or materialize_chat_files for the original."
            : "This file is source-only. Call materialize_chat_files, then inspect it with the recommended sandbox tools.",
        };
      }
      if (file.is_inline && file.content_md !== null) {
        if (chunk_index === -1) return { outline: [{ chunk_index: 0, heading_path: null }] };
        if (chunk_index !== 0) return { error: "This inline file has only section 0.", file_id };
        return { content: file.content_md };
      }
      if (chunk_index === -1) {
        const outline = decodeOutline(file.outline_json) ??
          (await input.repos.files.chunkOutline(file_id)).map((chunk) => ({
            chunk_index: chunk.idx,
            heading_path: chunk.heading_path,
          }));
        input.logger?.info("tool read_file_section outline complete", {
          threadId: input.thread.id,
          fileId: file_id,
          headings: outline.length,
        });
        return { outline };
      }
      const content = (await input.repos.files.chunkRange(file_id, chunk_index, count))
        .map((chunk) => `# chunk ${chunk.idx}${chunk.heading_path ? ` - ${chunk.heading_path}` : ""}\n${chunk.content}`)
        .join("\n\n");
      input.logger?.info("tool read_file_section complete", {
        threadId: input.thread.id,
        fileId: file_id,
        chars: content.length,
      });
      return { content };
    },
  });
}

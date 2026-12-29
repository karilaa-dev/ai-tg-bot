import { z } from "zod";
import { officeFormat } from "../../office/formats.js";
import { hybridSearch } from "../../memory/retrieval.js";
import { getScopedFile } from "./helpers.js";
import { mediaGuidance } from "./mediaSource.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createSearchInFileTool(input: ToolBuildInput) {
  return defineBotTool({
    description:
      "Find matching passages in any indexed file by file_id and keywords. Verify snippet context with read_file_section. Use materialize_chat_files for source-only attachments.",
    inputSchema: z.object({
      file_id: z.string().uuid(),
      query: z.string(),
      limit: z.number().int().min(1).max(20).default(8),
    }),
    execute: async ({ file_id, query, limit }, signal) => {
      input.logger?.debug("tool search_in_file starting", {
        threadId: input.thread.id,
        fileId: file_id,
        limit,
        queryChars: query.length,
      });
      const file = await getScopedFile(input, file_id);
      if (!file) {
        input.logger?.debug("tool search_in_file not found", { threadId: input.thread.id, fileId: file_id });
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
        // Inline text has no file_chunks row. Expose one readable section
        // without manufacturing a database chunk ID.
        const text = file.content_md.toLowerCase();
        let first = -1;
        for (const term of query.toLowerCase().split(/\s+/u)) {
          if (!term) continue;
          const offset = text.indexOf(term);
          if (offset >= 0 && (first < 0 || offset < first)) first = offset;
          if (first === 0) break;
        }
        if (first < 0) return { results: [] };
        const start = Math.max(0, first - 120);
        return { results: [{ file_id, chunk_index: 0, heading_path: null, snippet: file.content_md.slice(start, start + 500), score: 1 }] };
      }
      const hits = await hybridSearch({
        search: input.db.search,
        repos: input.repos,
        threadIds: [],
        messageIds: [],
        fileIds: [file_id],
        query,
        k: limit,
        logger: input.logger,
        signal,
      });
      const hitIds = hits.filter(hit => hit.kind === "chunk").map(hit => hit.ref_id);
      const chunks = await input.repos.files.chunkMetadata(hitIds, [file_id]);
      const byId = new Map(chunks.map(chunk => [chunk.id, chunk]));
      const results = hits.flatMap(hit => {
        const chunk = hit.kind === "chunk" && byId.get(hit.ref_id);
        return chunk ? [{ file_id, chunk_id: chunk.id, chunk_index: chunk.idx, heading_path: chunk.heading_path,
          snippet: hit.snippet, score: hit.score }] : [];
      });
      input.logger?.info("tool search_in_file complete", {
        threadId: input.thread.id,
        fileId: file_id,
        results: results.length,
      });
      return { results };
    },
  });
}

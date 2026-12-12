import { z } from "zod";
import { hybridSearch } from "../../memory/retrieval.js";
import { getScopedFile } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createSearchInFileTool(input: ToolBuildInput) {
  return defineBotTool({
    description:
      "Find matching passages in an indexed TXT or CSV by file_id and keywords. Verify snippet context with read_file_section. Use materialize_chat_files for source-only attachments.",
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
      if (file.type === "audio") {
        return { error: "transcription_required", file_id, message: "Use transcribe_audio to read this audio file." };
      }
      if (file.extraction_status === "source_only") {
        return {
          error: "sandbox_required",
          file_id,
          message: "This file is source-only. Call materialize_chat_files, then inspect it with the recommended sandbox tools.",
        };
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
      const chunks = await input.repos.files.chunks(file_id);
      const indexById = new Map(chunks.map((chunk) => [chunk.id, chunk.idx]));
      const headingById = new Map(chunks.map((chunk) => [chunk.id, chunk.heading_path]));
      const results = hits
          .filter((hit) => hit.kind === "chunk")
          .map((hit) => ({
            file_id,
            chunk_id: hit.ref_id,
            chunk_index: indexById.get(hit.ref_id),
            heading_path: headingById.get(hit.ref_id),
            snippet: hit.snippet,
            score: hit.score,
          }));
      input.logger?.info("tool search_in_file complete", {
        threadId: input.thread.id,
        fileId: file_id,
        results: results.length,
      });
      return { results };
    },
  });
}

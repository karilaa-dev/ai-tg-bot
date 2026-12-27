import { z } from "zod";
import { hybridSearch, threadChainScope } from "../../memory/retrieval.js";
import { enrichThreadHits } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createSearchThreadTool(input: ToolBuildInput) {
  return defineBotTool({
    description:
      "Search messages, indexed chunks and attachment names in this thread and its fork ancestry. Search by filename or extension for earlier uploads and your own deliverables, even when absent from session_context. Confirm message hits with load_message.",
    inputSchema: z.object({ query: z.string(), limit: z.number().int().min(1).max(20).default(8) }),
    execute: async ({ query, limit }, signal) => {
      input.logger?.debug("tool search_thread starting", {
        threadId: input.thread.id,
        limit,
        queryChars: query.length,
      });
      const scope = await (input.currentScope?.() ?? threadChainScope(input.repos, input.thread, input.maxMessageId));
      const hits = await hybridSearch({
        search: input.db.search,
        repos: input.repos,
        threadIds: scope.threadIds,
        messageScopes: scope.messageScopes,
        messageIds: scope.messageIds,
        fileIds: scope.fileIds,
        query,
        k: limit,
        logger: input.logger,
        signal,
      });
      const results = await enrichThreadHits(input.repos, scope.fileIds, hits);
      const term = query.trim().toLowerCase();
      const files = term && scope.fileIds.length
        ? (await input.repos.files.scopedFileNames(scope.fileIds, scope.messageScopes))
          .filter(file => file.name.toLowerCase().includes(term)).slice(-limit)
          .map(file => ({ file_id: file.id, name: file.name, type: file.type }))
        : [];
      input.logger?.info("tool search_thread complete", {
        threadId: input.thread.id,
        results: results.length,
      });
      return files.length ? { results, files } : { results };
    },
  });
}

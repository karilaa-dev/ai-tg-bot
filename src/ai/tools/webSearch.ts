import { z } from "zod";
import { tavily } from "@tavily/core";
import { toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
import { raceWithAbort } from "../../files/cancel.js";

export function createWebSearchTool(input: ToolBuildInput) {
  return defineBotTool({
    description: "Find sources with Tavily. Verify key claims and cite supporting URLs. For image candidates, set include_images, download and inspect originals to verify appearance and rights.",
    inputSchema: z.object({
      query: z.string(),
      max_results: z.number().int().min(1).max(10).default(5),
      include_images: z.boolean().optional(),
    }),
    execute: async ({ query, max_results, include_images = false }, signal) => {
      try {
        signal?.throwIfAborted();
        if (!input.config.TAVILY_API_KEY) throw new Error("Web search requires TAVILY_API_KEY.");
        input.logger?.info("tool web_search starting", {
          maxResults: max_results,
          queryChars: query.length,
        });
        const client = tavily({ apiKey: input.config.TAVILY_API_KEY });
        const res = await raceWithAbort(client.search(query, {
          maxResults: max_results,
          searchDepth: "basic",
          includeAnswer: false,
          includeImages: include_images,
          includeImageDescriptions: include_images,
        }), signal);
        const results =
          res.results?.map((r) => ({
            title: r.title,
            url: r.url,
            snippet: r.content,
            published_date: "publishedDate" in r ? r.publishedDate : undefined,
          })) ?? [];
        input.logger?.info("tool web_search complete", {
          results: results.length,
        });
        return {
          results,
          ...(include_images
            ? {
                images: (res.images ?? [])
                  .slice(0, 10)
                  .map((image) => ({
                    url: image.url,
                    description: image.description?.slice(0, 1000) ?? null,
                  })),
              }
            : {}),
        };
      } catch (err) {
        signal?.throwIfAborted();
        return toToolError(input, "web_search", err, {
          queryChars: query.length,
        });
      }
    },
  });
}

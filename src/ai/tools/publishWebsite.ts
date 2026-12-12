import { z } from "zod";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createPublishWebsiteTool(input: ToolBuildInput) {
  return defineBotTool({
    holdsCommandActivity: true,
    description:
      "Publish only a requested website. The HTTPS URL is public without authentication. Serve only intended files in a dedicated workspace subdirectory. Exclude secrets, logs and unrequested private attachments. Start the server from that directory on 0.0.0.0 with detached I/O (nohup command </dev/null >../server.log 2>&1 &). Verify it responds, then pass that directory as site_dir. Share the published URL and pause time. Publishing again resumes a paused site.",
    inputSchema: z.object({
      port: z.number().int().min(1024).max(65_535),
      site_dir: z.string().regex(/^\//, "site_dir must be an absolute virtual path").max(2048),
      path: z.string().max(2048).default("/"),
    }),
    execute: async ({ port, site_dir: siteDirectory, path = "/" }, signal) => {
      try {
        if (!input.commandRuntime) throw new Error("E2B command runtime is unavailable.");
        const published = await input.commandRuntime.publishWebsite({
          userId: input.user.tg_id,
          threadId: input.thread.id,
          port,
          siteDirectory,
          path,
          signal,
        });
        input.registerPublishedWebsite?.(published);
        return {
          published: true,
          url: published.url,
          port: published.port,
          site_directory: published.siteDirectory,
          path: published.path,
          public: true,
          authentication: "none",
          pauses_after_minutes: published.pausesAfterMinutes,
        };
      } catch (error) {
        input.logger?.warn("tool publish_website failed", {
          threadId: input.thread.id,
          port,
          error: String(error),
        });
        return { error: String(error) };
      }
    },
  });
}

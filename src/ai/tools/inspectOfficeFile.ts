import { z } from "zod";
import { SANDBOX_WORKSPACE, sandboxWorkspaceFile } from "../../sandbox/paths.js";
import { createMaterializeChatFilesTool } from "./materializeChatFiles.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

const Inspection = z.object({
  format: z.enum(["docx", "pptx", "xlsx"]),
  slides: z.number().int().nonnegative().optional(),
  size_in: z.tuple([z.number(), z.number()]).nullable().optional(),
  sheets: z.number().int().nonnegative().optional(),
  items: z.array(z.record(z.string(), z.unknown())).max(100),
  next_offset: z.number().int().nonnegative().nullable(),
});

export function createInspectOfficeFileTool(input: ToolBuildInput) {
  return defineBotTool({
    holdsCommandActivity: true,
    description:
      "Read or search a DOCX, PPTX or XLSX without rendering. Use a chat file_id or a workspace path. Returns paragraphs, styles, tables, comments, slide shapes and notes, chart series or cells and formulas. Filter by literal query, one-based slide or sheet name. Continue with next_offset. Use part and paragraph with office-files replace. This does not grant visual approval.",
    inputSchema: z.object({
      file_id: z.string().uuid().optional(),
      path: z.string().startsWith("/").max(4096).optional(),
      slide: z.number().int().positive().optional(),
      sheet: z.string().min(1).max(255).optional(),
      query: z.string().min(1).max(1024).optional(),
      offset: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(100).default(40),
    }).refine(v => Boolean(v.file_id) !== Boolean(v.path), "Use either file_id or path.")
      .refine(v => !(v.slide && v.sheet), "Choose either slide or sheet."),
    execute: async ({ file_id, path, slide, sheet, query, offset = 0, limit = 40 }, signal) => {
      if (!input.commandRuntime) return { error: "Sandbox command runtime is unavailable." };
      try {
        let source: string;
        if (file_id) {
          const result = await createMaterializeChatFilesTool(input).execute({ file_ids: [file_id] }, signal);
          if (!("files" in result)) return result;
          const restored = result.files[0];
          if (!restored?.path || restored.status !== "available")
            return { error: restored?.error_code ?? result.error ?? "Office source could not be restored." };
          source = restored.path;
        } else {
          source = sandboxWorkspaceFile(path!);
        }
        const args = ["inspect", source, "--offset", String(offset), "--limit", String(limit)];
        if (slide) args.push("--slide", String(slide));
        if (sheet) args.push(`--sheet=${sheet}`);
        if (query) args.push(`--query=${query}`);
        const result = await input.commandRuntime.execute({
          userId: input.user.tg_id, threadId: input.thread.id, command: "office-files", args,
          env: {}, stdin: "", workingDir: SANDBOX_WORKSPACE,
          timeoutMs: input.config.BASH_TIMEOUT_MS, maxOutputChars: 24_000, signal,
        });
        if (result.timedOut || result.exitCode !== 0 || result.error)
          return { error: result.error || result.stderr || result.stdout || "Office inspection failed." };
        if (result.stdoutTruncated) return { error: "Office inspection truncated. Narrow the query or lower the limit." };
        const report = Inspection.parse(JSON.parse(result.stdout));
        return { ...(file_id ? { file_id, source_path: source } : { path }), ...report };
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        return { error: String(error) };
      }
    },
    toToolDetails: ({ output }) => {
      if ("error" in output) return output;
      const { items, ...summary } = output;
      return { ...summary, returned_items: items.length };
    },
  });
}

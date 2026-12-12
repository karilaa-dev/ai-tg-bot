import { z } from "zod";
import { VisualReviewSchema } from "../../office/validation.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
export function createValidateOfficeFileTool(input: ToolBuildInput) {
  return defineBotTool({
    holdsCommandActivity: true,
    description:
      "Check a saved DOCX, PPTX or XLSX. Use the returned page count to inspect every page with render_office_preview, then submit visual_reviews with this source_sha256. Report actual issues on failed pages. Only inspected pages can pass. Edits invalidate review. Deliver only when approved is true. Withhold the draft after three unsuccessful repairs.",
    inputSchema: z.object({
      path: z.string().startsWith("/"),
      source_sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      visual_reviews: z.array(VisualReviewSchema).max(500).default([]),
    }),
    execute: async ({ path, source_sha256, visual_reviews }, signal) => {
      try {
        if (!input.officeValidation)
          throw new Error("Office validation is unavailable.");
        return await input.officeValidation.validate(
          path,
          source_sha256,
          visual_reviews,
          signal,
        );
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        return { error: String(error) };
      }
    },
  });
}

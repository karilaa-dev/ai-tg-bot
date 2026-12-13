import { z } from "zod";
import { OFFICE_REVIEW_BATCH_PAGES, VisualReviewSchema } from "../../office/validation.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
export function createValidateOfficeFileTool(input: ToolBuildInput) {
  return defineBotTool({
    holdsCommandActivity: true,
    description:
      `Check a saved DOCX, PPTX or XLSX. Export preparation strips generator properties on a separate copy. Keep using the original path. Inspect every page with render_office_preview. Submit visual_reviews for this source_sha256 every ${OFFICE_REVIEW_BATCH_PAGES} pages and at the end. Earlier reviews accumulate. Review only pages you have seen and report actual issues on failed pages. Edits invalidate review. Deliver only when approved is true. Withhold the draft after three unsuccessful repairs.`,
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

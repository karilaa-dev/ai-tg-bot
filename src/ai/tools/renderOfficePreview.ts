import { z } from "zod";
import { OFFICE_REVIEW_BATCH_PAGES } from "../../office/validation.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
export function createRenderOfficePreviewTool(input: ToolBuildInput) {
  return defineBotTool({
    description:
      "Inspect up to four pages or slides of the saved DOCX, PPTX or XLSX as model-only LibreOffice renders. Use page or pages. In Code Mode, split the result on newlines and pass each image data URL to image(). Check content, clipping, contrast and spacing around wrapped text. In decks also assess image relevance and visual hierarchy. Use reinspect=true for higher resolution on detailed slides or to revisit passed pages. Record findings via validate_office_file for this source_sha256.",
    inputSchema: z
      .object({
        path: z.string().startsWith("/"),
        page: z.number().int().positive().optional(),
        pages: z.array(z.number().int().positive()).min(1).max(4).optional(),
        reinspect: z.boolean().optional(),
      })
      .refine(
        (v) => !(v.page !== undefined && v.pages !== undefined),
        "Use page or pages, not both.",
      ),
    execute: async ({ path, page, pages, reinspect }, signal) => {
      try {
        if (!input.officeValidation)
          throw new Error("Office validation is unavailable.");
        return await input.officeValidation.preview(
          path,
          pages ?? [page ?? 1],
          signal,
          reinspect,
        );
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        return { error: String(error) };
      }
    },
    toModelOutput: ({ output }) => {
      if ("error" in output) return { type: "error-json", value: output };
      const pending = input.officeValidation!.markSeen(
        output.source_sha256,
        output.images.map((i) => i.page),
      );
      return {
        type: "content",
        value: [
          {
            type: "text",
            text: JSON.stringify({
              path: output.path,
              source_sha256: output.source_sha256,
              page_count: output.page_count,
              renderer: output.renderer,
              renderer_version: output.renderer_version,
              pages: output.images.map((i) => i.page),
              previously_passed_pages: output.previously_passed_pages,
              ...(pending >= OFFICE_REVIEW_BATCH_PAGES ? {
                review_due: `After inspecting these images, submit visual_reviews for the ${pending} pending pages. You can then request the next preview in the same response.`,
              } : {}),
            }),
          },
          ...output.images.flatMap((i) => [
            { type: "text", text: `Page ${i.page}` },
            {
              type: "image-data",
              data: i.image_base64,
              mediaType: i.media_type,
            },
          ]),
        ],
      };
    },
    toToolDetails: ({ output }) =>
      "error" in output
        ? output
        : {
            ...output,
            images: output.images.map(
              ({ image_base64: _bytes, ...metadata }) => metadata,
            ),
          },
  });
}

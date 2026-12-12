import { z } from "zod";
import { sampleVideo } from "../../video/view.js";
import { toToolError } from "./helpers.js";
import { readRecording, recordingSource } from "./recording.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createVideoViewTool(input: ToolBuildInput) {
  return defineBotTool({
    holdsCommandActivity: true,
    description: [
      "Inspect one MP4, MOV or WebM (up to 50 MiB) by chat file_id or absolute workspace path.",
      "Use modalities [] for local metadata only. Default frames samples about 10 frames across the window.",
      "Astra sees the selected samples through Codex and returns timestamped findings. Request audio explicitly when relevant.",
      "Use a narrow window and higher fps for detail. Each page covers at most 12 frames and 120 seconds of requested sound.",
    ].join(" "),
    inputSchema: z.object({
      ...recordingSource,
      question: z.string().trim().min(1).max(2000).optional().describe("Focused question in the user's language. Defaults to a short summary."),
      modalities: z.array(z.enum(["frames", "audio"])).max(2).optional().describe('Default ["frames"]. Use ["frames","audio"] for both or [] for metadata.'),
      start: z.number().nonnegative().optional().describe("Inclusive start in seconds."),
      end: z.number().positive().optional().describe("Exclusive end in seconds."),
      fps: z.number().positive().max(60).optional().describe("Samples per second. Omit for an overview."),
      resolution: z.number().int().min(128).max(1536).optional().describe("Maximum long edge in pixels. Default 768."),
      cursor: z.number().nonnegative().optional().describe("Copy next_cursor for the next page, keeping other arguments unchanged."),
    }).refine(value => Boolean(value.file_id) !== Boolean(value.path), "Supply exactly one of file_id or path.")
      .refine(value => value.end === undefined || value.end > (value.cursor ?? value.start ?? 0), "End must follow start."),
    execute: async ({ file_id, path, question, ...options }, signal) => {
      try {
        signal?.throwIfAborted();
        const metadataOnly = options.modalities?.length === 0;
        if (!metadataOnly && !input.inspectCodexMedia) return { error: "Video analysis requires Codex OAuth." };
        const bytes = await readRecording(input, { file_id, path }, "video", signal);
        const { metadata, samples } = await sampleVideo(bytes, options, signal);
        signal?.throwIfAborted();
        if (!samples.frames.length && !samples.audio) return { ...metadata, analyzed: false as const };
        const result = await input.inspectCodexMedia!({
          samples, question: question ?? "Briefly describe what happens in the supplied samples with useful timestamps.",
        }, signal);
        return { ...metadata, analyzed: true as const, ...result };
      } catch (error) {
        signal?.throwIfAborted();
        return toToolError(input, "video_view", error);
      }
    },
    usage: output => "usage" in output ? output.usage : undefined,
    toModelOutput: ({ output }) => {
      if (!("usage" in output)) return { type: "json", value: output };
      const { usage: _usage, provider: _provider, model: _model, ...value } = output;
      return { type: "json", value };
    },
  });
}

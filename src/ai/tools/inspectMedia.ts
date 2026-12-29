import { z } from "zod";
import { nativeAudio } from "../../audio/native.js";
import { readAudioSource } from "./audioSource.js";
import { toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
import { mediaSourceSchema } from "./mediaSource.js";

export function createInspectMediaTool(input: ToolBuildInput) {
  return defineBotTool({
    description: [
      input.device ? "Listen to audio from a chat attachment or a clip in the selected folder."
        : "Listen to audio from a chat attachment or workspace file, including the soundtrack of a video.",
      "In Code Mode, call audio(await tools.audio__inspect_media(...)) so the model receives sound.",
      "For words alone, consider a saved transcript. Supply one chat file_id or absolute workspace path.",
      "Up to 20 minutes and 50 MiB per clip (WAV, MP3, M4A, OGG/Opus, WebM, FLAC, AAC).",
    ].join(" "),
    inputSchema: z.object({
      ...mediaSourceSchema(input),
    }).refine(value => Boolean(value.file_id) !== Boolean(value.path), "Supply exactly one of file_id or path."),
    execute: async ({ file_id, path }, signal) => {
      try {
        const source = await readAudioSource(input, { file_id, path }, "listen", signal);
        if ("error" in source) return source;
        return await nativeAudio(source.bytes, signal, source.format);
      } catch (error) {
        signal?.throwIfAborted();
        return toToolError(input, "inspect_media", error);
      }
    },
    toToolDetails: ({ output }) => "error" in output ? output : { mediaType: output.mediaType },
    toModelOutput: ({ output }) => "error" in output ? { type: "error-json", value: output }
      : { type: "content", value: [{ type: "audio-data", ...output }] },
  });
}

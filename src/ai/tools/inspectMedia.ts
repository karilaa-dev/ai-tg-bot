import { fileTypeFromBuffer } from "file-type";
import { z } from "zod";
import { nativeAudio } from "../../audio/native.js";
import { isAudioOnlyWebm } from "../../files/mediaType.js";

import { toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
import { readMediaSource, mediaSource, notAudio } from "./mediaSource.js";

export function createInspectMediaTool(input: ToolBuildInput) {
  return defineBotTool({
    description: [
      "Listen to a workspace or older chat recording directly. The current user message already includes supported audio.",
      "In Code Mode, call audio(await tools.audio__inspect_media(...)) so the model receives sound.",
      "Use only when the recording itself matters. Reuse transcripts for words alone. Supply one chat file_id or absolute workspace path.",
      "Up to 20 minutes and 50 MiB per clip (WAV, MP3, M4A, OGG/Opus, WebM, FLAC, AAC).",
    ].join(" "),
    inputSchema: z.object({
      ...mediaSource,
    }).refine(value => Boolean(value.file_id) !== Boolean(value.path), "Supply exactly one of file_id or path."),
    execute: async ({ file_id, path }, signal) => {
      try {
        signal?.throwIfAborted();
        const bytes = await readMediaSource(input, { file_id, path }, "audio", signal);
        const detected = await fileTypeFromBuffer(bytes).catch(() => undefined);
        if (!detected) return { error: "Unrecognized audio or video file." };
        const audioWebm = detected.ext === "webm" && isAudioOnlyWebm(bytes);
        if (detected.mime.startsWith("video/") && !audioWebm) return { error: notAudio };
        return await nativeAudio(bytes, signal);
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

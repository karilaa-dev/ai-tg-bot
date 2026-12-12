import { fileTypeFromBuffer } from "file-type";
import { z } from "zod";
import { audioFormat } from "../../audio/transcription.js";
import { MAX_FILE_BYTES } from "../../files/limits.js";
import { isAudioOnlyWebm } from "../../files/mediaType.js";
import { nativeAudioTypes } from "../../pi/media.js";
import { toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
import { readRecording, recordingSource, videoHint } from "./recording.js";

export function createInspectMediaTool(input: ToolBuildInput) {
  return defineBotTool({
    holdsCommandActivity: true,
    description: [
      "Ask GPT-6.3 Astra through Codex to listen to audio (tone, music, background sounds). Audio only.",
      "Use only when the recording itself matters. Reuse transcripts for words alone. Supply one chat file_id or absolute workspace path and a focused question with relevant timestamps.",
      "Up to 20 minutes and under 37.5 MiB per clip (WAV, MP3, M4A, OGG/Opus, WebM).",
    ].join(" "),
    inputSchema: z.object({
      ...recordingSource,
      question: z.string().trim().min(1).max(2000),
    }).refine(value => Boolean(value.file_id) !== Boolean(value.path), "Supply exactly one of file_id or path."),
    execute: async ({ file_id, path, question }, signal) => {
      try {
        signal?.throwIfAborted();
        if (!input.inspectCodexMedia) return { error: "Native listening requires Codex OAuth." };
        const bytes = await readRecording(input, { file_id, path }, "audio", signal);
        const detected = await fileTypeFromBuffer(bytes).catch(() => undefined);
        if (!detected) return { error: "Unrecognized audio or video file." };
        const audioWebm = detected.ext === "webm" && isAudioOnlyWebm(bytes);
        if (detected.mime.startsWith("video/") && !audioWebm) return { error: videoHint };
        const format = audioFormat(`recording.${detected.ext}`, detected.mime);
        if (!format || format === "aac" || format === "flac") {
          return { error: "Unsupported recording. For native audio use WAV, MP3, M4A, OGG/Opus or WebM." };
        }
        // The entire inline data URL must fit in 50 MiB, including base64 padding.
        const prefix = `data:${nativeAudioTypes[format]};base64,`;
        if (prefix.length + Math.ceil(bytes.length / 3) * 4 > MAX_FILE_BYTES) {
          return { error: "Audio exceeds the inline limit. Provide a clip under 37.5 MiB and at most 20 minutes." };
        }
        const audio = { format, data: bytes.toString("base64"), question };
        return await input.inspectCodexMedia(audio, signal);
      } catch (error) {
        signal?.throwIfAborted();
        return toToolError(input, "inspect_media", error);
      }
    },
    usage: output => "usage" in output ? output.usage : undefined,
    toModelOutput: ({ output }) => ({ type: "json", value: "error" in output ? output : {
      answer: output.answer, truncated: output.truncated,
    } }),
  });
}

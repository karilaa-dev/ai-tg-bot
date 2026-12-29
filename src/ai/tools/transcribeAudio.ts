import { z } from "zod";
import { AudioFormatSchema } from "../../audio/transcription.js";
import { transcribeRecording } from "../../audio/recording.js";
import { boundTranscript, transcriptPage } from "../../audio/transcripts.js";
import { threadVisibilityScope } from "../../memory/retrieval.js";
import { readAudioSource } from "./audioSource.js";
import { toToolError, workspacePath } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createTranscribeAudioTool(input: ToolBuildInput) {
  return defineBotTool({
    description: input.device
      ? "Transcribe audio up to 20 MiB by file_id or path, or reuse a transcript with transcript_id and offset=next_offset. Extract audio from videos before calling."
      : "Transcribe speech from an audio or video chat file_id or absolute workspace path, including your own files. Audio can be extracted in the sandbox. OpenRouter accepts up to 20 MiB of audio. Supply exactly one source. Reuse existing transcripts with transcript_id and offset=next_offset to avoid another request. Use speaker labels and timestamps only when present. Preserve original wording in quotes.",
    inputSchema: z.object({
      file_id: z.string().uuid().optional(),
      path: workspacePath(input).optional(),
      transcript_id: z.string().uuid().optional().describe("Saved transcript ID returned by this tool or the audio prompt."),
      offset: z.number().int().nonnegative().optional().describe("Use the returned next_offset to read a saved transcript; defaults to zero."),
      format: AudioFormatSchema.optional().describe("Format hint for files without a recognized name or MIME type. Must match the audio byte signature."),
      language: z.string().regex(/^[a-z]{2}$/).optional().describe("Optional ISO-639-1 language hint; omit to auto-detect."),
      speaker_labels: z.boolean().optional().describe("Label who is speaking (Speaker 1, Speaker 2, ...). Defaults to true."),
      timestamps: z.boolean().optional().describe("Start each segment with its [m:ss-m:ss] time range. Defaults to true."),
    }).refine((value) => [value.file_id, value.path, value.transcript_id].filter((source) => source !== undefined).length === 1, {
      message: "Supply exactly one of file_id, path, or transcript_id.",
    }).refine((value) => value.offset === undefined || value.transcript_id !== undefined, {
      message: "offset requires transcript_id.",
    }).refine((value) => value.transcript_id === undefined
      || [value.format, value.language, value.speaker_labels, value.timestamps].every((option) => option === undefined), {
      message: "format, language, speaker_labels and timestamps apply only to new transcriptions.",
    }),
    execute: async ({ file_id, path, transcript_id, offset, format, language, speaker_labels = true, timestamps = true }, signal) => {
      try {
        signal?.throwIfAborted();
        if (transcript_id !== undefined) {
          const transcript = await input.repos.audioTranscripts.get(transcript_id);
          const scope = await (input.currentScope?.() ?? threadVisibilityScope(input.repos, input.thread, input.maxMessageId));
          if (!transcript || transcript.user_id !== input.user.tg_id
            || !scope.threadIds.includes(transcript.thread_id)
            || transcript.visible_message_id === null || !scope.messageIds.includes(transcript.visible_message_id)) {
            return { error: "Transcript not found in this thread." };
          }
          // Saved text survives source expiry. Keep the file's message visibility
          // boundary without requiring its original audio bytes to be recoverable.
          if (transcript.source_file_id !== null && !scope.fileIds.includes(transcript.source_file_id)
            && !(await input.repos.files.listVisibleIds(scope.messageScopes, input.maxMessageId === undefined))
              .includes(transcript.source_file_id)) {
            return { error: "Transcript not found in this thread." };
          }
          signal?.throwIfAborted();
          return transcriptPage(transcript, transcript.id, offset);
        }
        if (!input.config.OPENROUTER_API_KEY) return { error: "The transcription provider is unavailable. Try inspect_media or local audio processing." };
        const source = await readAudioSource(input, { file_id, path, format }, "transcribe", signal);
        if ("error" in source) return source;
        const transcript = await transcribeRecording(input.config, {
          bytes: source.bytes, format: source.format, language, speakers: speaker_labels, timestamps, signal,
        });
        signal?.throwIfAborted();
        const scope = await (input.currentScope?.() ?? threadVisibilityScope(input.repos, input.thread, input.maxMessageId));
        signal?.throwIfAborted();
        const page = await boundTranscript(input.repos.audioTranscripts, {
          userId: input.user.tg_id, threadId: input.thread.id, fileId: file_id,
          messageId: input.maxMessageId ?? scope.messageIds.at(-1),
        }, transcript);
        return source.warning ? { ...page, warning: "Decoding errors were recovered. The transcript may contain gaps." } : page;
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        return toToolError(input, "transcribe_audio", error);
      }
    },
  });
}

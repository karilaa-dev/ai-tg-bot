import { z } from "zod";
import { audioFormat, AudioFormatSchema, MAX_TRANSCRIPTION_BYTES } from "../../audio/transcription.js";
import { transcribeRecording } from "../../audio/recording.js";
import { boundTranscript, transcriptPage } from "../../audio/transcripts.js";
import { threadVisibilityScope } from "../../memory/retrieval.js";
import { getScopedFile, normalizeBashCwd, toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createTranscribeAudioTool(input: ToolBuildInput) {
  return defineBotTool({
    description: "Reuse an existing transcript or preview unless asked to transcribe again. Supply exactly one of file_id, absolute workspace path or transcript_id. For saved pages use transcript_id and offset=next_offset until you have the needed passage. This avoids another provider request. New OpenRouter transcriptions accept WAV, MP3, FLAC, M4A, OGG/Opus, WebM and AAC up to 20 MB. Use returned timestamps and speaker labels only when present. Preserve original wording in quotes.",
    inputSchema: z.object({
      file_id: z.string().uuid().optional(),
      path: z.string().startsWith("/").optional(),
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
        if (!input.config.OPENROUTER_API_KEY) return { error: "New transcripts are unavailable. Use inspect_media to listen directly." };
        let name: string;
        let mime: string | undefined;
        let bytes: Buffer;
        if (file_id !== undefined) {
          const file = await getScopedFile(input, file_id);
          if (!file) return { error: "File not found in this thread." };
          if (file.size > MAX_TRANSCRIPTION_BYTES) return { error: "Audio exceeds the 20 MB file size limit." };
          if (!input.resolveFile) return { error: "Chat file resolver is unavailable." };
          name = file.name;
          mime = file.mime_type ?? undefined;
          if (!format && !audioFormat(name, mime)) return { error: "Unsupported audio format." };
          bytes = (await input.resolveFile(file, signal)).bytes;
        } else {
          if (!path) return { error: "Supply exactly one of file_id or path." };
          if (!input.commandRuntime) return { error: "Sandbox command runtime is unavailable." };
          name = normalizeBashCwd(path);
          if (!format && !audioFormat(name)) return { error: "Unsupported audio format." };
          bytes = (await input.commandRuntime.readWorkspaceFile({
            userId: input.user.tg_id,
            threadId: input.thread.id,
            virtualPath: name,
            maxBytes: MAX_TRANSCRIPTION_BYTES,
            signal,
          })).bytes;
        }
        const detected = format ?? audioFormat(name, mime);
        if (!detected) return { error: "Unsupported audio format." };
        const transcript = await transcribeRecording(input.config, {
          bytes, format: detected, language, speakers: speaker_labels, timestamps, signal,
        });
        signal?.throwIfAborted();
        const scope = await (input.currentScope?.() ?? threadVisibilityScope(input.repos, input.thread, input.maxMessageId));
        signal?.throwIfAborted();
        return await boundTranscript(input.repos.audioTranscripts, {
          userId: input.user.tg_id, threadId: input.thread.id, fileId: file_id,
          messageId: input.maxMessageId ?? scope.messageIds.at(-1),
        }, transcript);
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        return toToolError(input, "transcribe_audio", error);
      }
    },
  });
}

import { randomUUID } from "node:crypto";
import { fileTypeFromBuffer } from "file-type";
import { audioFormat, type AudioFormat } from "../../audio/transcription.js";
import { FileTooLargeError, MAX_FILE_BYTES, MAX_TRANSCRIPTION_BYTES } from "../../files/limits.js";
import { isAudioOnlyMp4, isAudioOnlyWebm, isVideoFile } from "../../files/mediaType.js";
import { sandboxWorkspaceFile, SANDBOX_WORKSPACE } from "../../sandbox/paths.js";
import { getScopedFile, normalizeBashCwd } from "./helpers.js";
import { createMaterializeChatFilesTool } from "./materializeChatFiles.js";
import type { ToolBuildInput } from "./types.js";

type AudioSource = { file_id?: string; path?: string; format?: AudioFormat };

// A filename is a hint. The same track can come from an upload, an assistant
// attachment, or a local conversion that has never been attached to a message.
export async function readAudioSource(input: ToolBuildInput, source: AudioSource, purpose: "listen" | "transcribe", signal?: AbortSignal):
  Promise<{ bytes: Buffer; format: AudioFormat; warning: boolean } | { error: string }> {
  signal?.throwIfAborted();
  const file = source.file_id ? await getScopedFile(input, source.file_id) : undefined;
  if (source.file_id && !file) return { error: "File not found in this thread." };
  const name = file?.name ?? source.path;
  if (!name) return { error: "Supply a file_id or workspace path." };
  const speech = purpose === "transcribe";
  const limit = speech ? MAX_TRANSCRIPTION_BYTES : MAX_FILE_BYTES;
  const runtime = input.commandRuntime;
  const video = isVideoFile(name, file?.mime_type) && (file ? file.type !== "audio" : !/\.webm$/i.test(name));
  if (!video && (!file || file.size <= limit)) {
    let bytes: Buffer | undefined;
    if (file) {
      if (!input.resolveFile) return { error: "Chat file resolver is unavailable." };
      bytes = (await input.resolveFile(file, signal)).bytes;
    } else {
      if (!runtime) return { error: "Sandbox command runtime is unavailable." };
      try {
        bytes = (await runtime.readWorkspaceFile({
          userId: input.user.tg_id, threadId: input.thread.id, virtualPath: normalizeBashCwd(name), maxBytes: limit, signal,
        })).bytes;
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof FileTooLargeError)) throw error;
      }
    }
    signal?.throwIfAborted();
    if (bytes && bytes.length <= limit) {
      const detected = await fileTypeFromBuffer(bytes).catch(() => undefined);
      const webmAudio = detected?.ext === "webm" && isAudioOnlyWebm(bytes);
      const mp4Audio = detected?.ext === "mp4" && isAudioOnlyMp4(bytes);
      if (!detected?.mime.startsWith("video/") || webmAudio || mp4Audio) {
        const actual = mp4Audio ? "m4a" : detected && audioFormat("audio." + detected.ext, detected.mime);
        const format = source.format ?? actual ?? audioFormat(name, file?.mime_type ?? undefined);
        if (!format) return { error: input.device ? "Unrecognized audio. Convert the recording to MP3 or WAV first."
          : "Unrecognized audio. Inspect the file with ffprobe and convert its audio track in the workspace." };
        return { bytes, format, warning: false };
      }
    }
  }

  if (input.device) return { error: "Extract or split the audio with software available on the computer and supply the resulting clip." };
  if (!runtime) return { error: "Extracting an audio track requires a sandbox." };
  let path: string;
  if (file) {
    const result = await createMaterializeChatFilesTool(input).execute({ file_ids: [file.id] }, signal);
    const restored = result.files?.[0];
    if (!restored || restored.status !== "available" || !restored.path) return { error: "Could not restore the recording in the sandbox." };
    path = restored.path;
  } else {
    path = sandboxWorkspaceFile(name);
  }
  const scope = { userId: input.user.tg_id, threadId: input.thread.id };
  const command = { ...scope, workingDir: SANDBOX_WORKSPACE, stdin: "", env: {}, maxOutputChars: 1024 };
  const output = SANDBOX_WORKSPACE + "/.speech-" + randomUUID() + ".mp3";
  try {
    const extraction = await runtime.execute({
      ...command, command: "ffmpeg", timeoutMs: input.config.BASH_TIMEOUT_MS, signal,
      args: [
        "-nostdin", "-n", "-v", "error", "-abort_on", "empty_output", "-protocol_whitelist", "file",
        "-format_whitelist", "avi,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mpeg,mpegts,flv,asf,ogg,flac,wav,mp3,aac",
        "-i", path, "-map", "0:a:0", "-vn", "-map_metadata", "-1", "-map_chapters", "-1",
        "-c:a", "libmp3lame", ...(speech ? ["-ac", "1", "-ar", "16000", "-b:a", "32k"] : ["-ac", "2", "-b:a", "96k"]),
        // Check the limit per packet instead of overshooting by an entire
        // FFmpeg output buffer. Leave a byte to distinguish capped tracks.
        "-flush_packets", "1", "-fs", String(limit + 1), output,
      ],
    });
    signal?.throwIfAborted();
    if (extraction.timedOut || extraction.error || extraction.exitCode !== 0) {
      throw new Error("Could not extract audio. Check the original audio streams with ffprobe in the workspace.");
    }
    // FFmpeg stops slightly past -fs. Never submit a truncated recording.
    const { bytes } = await runtime.readWorkspaceFile({
      ...scope, virtualPath: output, maxBytes: limit + 65536, signal,
    });
    if (bytes.length > limit) throw new Error(speech
      ? "Use FFmpeg to split the existing recording into mono MP3 clips under 20 MiB and transcribe each workspace path in order."
      : "Use FFmpeg to extract shorter clips of the existing recording and listen to each workspace path.");
    return { bytes, format: "mp3" as const, warning: !!extraction.stderr.trim() };
  } finally {
    await runtime.execute({
      ...command, command: "rm", args: ["-f", "--", output], timeoutMs: 10_000, signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
  }
}

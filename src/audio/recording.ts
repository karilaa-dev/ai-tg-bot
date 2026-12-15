import { detectAudioType, InvalidAudioError, transcribeAudio, type AudioFormat } from "./transcription.js";
import { FileTooLargeError, MAX_TRANSCRIPTION_BYTES } from "../files/limits.js";

// MAI rejects MediaRecorder WebM, Ogg/Opus and MP4 even when OpenRouter accepts
// the format field. Keep both the original and the speech-only MP3 in memory.
const demuxers: Partial<Record<AudioFormat, string>> = { webm: "matroska", ogg: "ogg", m4a: "mov" };

export const transcribeRecording: typeof transcribeAudio = async (config, input) => {
  const { bytes, format } = input;
  const demuxer = demuxers[format];
  if (!demuxer || config.OPENROUTER_TRANSCRIPTION_MODEL !== "microsoft/mai-transcribe-2") {
    return transcribeAudio(config, input);
  }

  const signal = AbortSignal.any([...(input.signal ? [input.signal] : []), AbortSignal.timeout(config.TRANSCRIPTION_TIMEOUT_MS)]);
  signal.throwIfAborted();
  if (bytes.length > MAX_TRANSCRIPTION_BYTES) throw new FileTooLargeError();
  await detectAudioType(bytes, format);
  signal.throwIfAborted();
  const encoder = Bun.spawn([
    "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output", "-max_alloc", "67108864",
    "-protocol_whitelist", "pipe", "-f", demuxer, "-threads", "1", "-i", "pipe:0",
    "-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1",
    "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "32k",
    "-fs", String(MAX_TRANSCRIPTION_BYTES + 1), "-f", "mp3", "pipe:1",
  ], {
    env: { PATH: process.env.PATH, LC_ALL: "C" }, stdin: bytes, stdout: "pipe", stderr: "ignore",
    signal, killSignal: "SIGKILL",
  });
  const [code, mp3] = await Promise.all([encoder.exited, Bun.readableStreamToArrayBuffer(encoder.stdout)]);
  signal.throwIfAborted();
  if (mp3.byteLength > MAX_TRANSCRIPTION_BYTES) throw new FileTooLargeError();
  if (code !== 0 || !mp3.byteLength) throw new InvalidAudioError("Could not decode recording.");
  return transcribeAudio(config, { ...input, bytes: Buffer.from(mp3), format: "mp3", signal });
};

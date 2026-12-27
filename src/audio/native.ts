import { MAX_FILE_BYTES } from "../files/limits.js";
import { detectAudioType, InvalidAudioError, type AudioFormat } from "./transcription.js";

const mime = { ogg: "audio/ogg", wav: "audio/wav", mp3: "audio/mpeg", webm: "audio/webm", m4a: "audio/mp4" };

// Codex limits the entire data URL, including the base64 expansion.
export function fitsNativeAudio(size: number) {
  return 4 * Math.ceil(size / 3) + 64 <= MAX_FILE_BYTES;
}

// The pinned CLI silently omits unrecognized localAudio suffixes. Keep the
// original bytes for supported encodings and convert other clips locally.
export async function nativeAudio(bytes: Buffer, signal?: AbortSignal, expected?: AudioFormat) {
  signal?.throwIfAborted();
  if (bytes.length > MAX_FILE_BYTES) throw new InvalidAudioError("Recording exceeds 50 MiB.");
  let { format } = await detectAudioType(bytes, expected);
  if (format === "flac" || format === "aac" || !fitsNativeAudio(bytes.length)) {
    const demuxer = format === "webm" ? "matroska" : format === "m4a" ? "mov" : format;
    const deadline = AbortSignal.timeout(60_000);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    active.throwIfAborted();
    // No original paths, network, inherited keys or external transcription.
    // Encode one extra second to detect an overlong clip without truncating it.
    const child = Bun.spawn([
      "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-abort_on", "empty_output", "-max_alloc", "67108864",
      // The MOV demuxer may find the sample table after all the audio.
      // Use ffmpeg's seekable cache without allowing file or network URLs.
      ...(format === "m4a" ? ["-protocol_whitelist", "cache,pipe", "-read_ahead_limit", "-1"] : ["-protocol_whitelist", "pipe"]),
      "-f", demuxer, "-threads", "1", "-i", format === "m4a" ? "cache:pipe:0" : "pipe:0",
      "-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1", "-t", "1201",
      "-c:a", "libopus", "-ac", "2", "-ar", "48000", "-b:a", "96k",
      "-progress", "pipe:2", "-nostats", "-f", "ogg", "pipe:1",
    ], {
      env: { PATH: process.env.PATH, LC_ALL: "C" }, stdin: bytes, stdout: "pipe", stderr: "pipe",
      signal: active, killSignal: "SIGKILL",
    });
    const [code, sound, report] = await Promise.all([
      child.exited, Bun.readableStreamToArrayBuffer(child.stdout), Bun.readableStreamToText(child.stderr),
    ]);
    active.throwIfAborted();
    if (code !== 0 || !sound.byteLength) throw new InvalidAudioError("Unable to decode this recording.");
    const duration = Number([...report.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1]);
    if (!Number.isFinite(duration) || duration > 1_200_000_000 || !fitsNativeAudio(sound.byteLength)) {
      throw new InvalidAudioError("Split the existing recording in the workspace into clips at most 20 minutes long.");
    }
    bytes = Buffer.from(sound);
    format = "ogg";
  }
  signal?.throwIfAborted();
  return { mediaType: mime[format], data: bytes.toString("base64") };
}

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileTypeFromBuffer } from "file-type";
import { z } from "zod";
import { MAX_FILE_BYTES } from "../files/limits.js";

const run = promisify(execFile);
const MAX_FRAMES = 12;
const MAX_AUDIO_SECONDS = 120;
const MAX_PIXELS = 4096 * 2304;
const Duration = z.coerce.number().positive().optional().catch(undefined);
const Probe = z.object({
  format: z.object({ duration: Duration }),
  streams: z.array(z.object({
    index: z.number().int().nonnegative(),
    codec_type: z.string(),
    width: z.number().int().optional(),
    height: z.number().int().optional(),
    duration: Duration,
    avg_frame_rate: z.string().optional(),
    disposition: z.object({ attached_pic: z.number() }).optional(),
    side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
  })),
});

export interface VideoWindow {
  modalities?: Array<"frames" | "audio">;
  start?: number;
  end?: number;
  cursor?: number;
  fps?: number;
  resolution?: number;
}

export interface VideoSamples {
  frames: Array<{ seconds: number; jpeg: Buffer }>;
  audio?: Buffer;
  window: [number, number];
}

async function metadata(input: string[], signal: AbortSignal) {
  const json = await decode("ffprobe", [
    "-show_entries", "format=duration:stream=index,codec_type,width,height,duration,avg_frame_rate:stream_disposition=attached_pic:stream_side_data=rotation",
    "-of", "json", ...input,
  ], signal);
  const parsed = Probe.safeParse(JSON.parse(json.toString()));
  if (!parsed.success) throw new Error("Could not read video metadata.");
  const probe = parsed.data;
  const video = probe.streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!video?.width || !video.height || video.width * video.height > MAX_PIXELS) {
    throw new Error("No usable video track. Supply an MP4 or WebM up to 4K.");
  }
  let duration = probe.format.duration ?? video.duration;
  if (!duration) {
    // Browser recordings can omit the WebM duration. Scan packet timestamps
    // without decoding frames or collecting a packet list in memory.
    const progress = await decode("ffmpeg", [
      "-nostdin", ...input, "-map", `0:${video.index}`, "-c", "copy", "-progress", "pipe:1", "-nostats", "-f", "null", "-",
    ], signal);
    const last = [...progress.toString().matchAll(/^out_time_us=(\d+)$/gm)].at(-1);
    duration = Number(last?.[1]) / 1e6;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("Cannot determine the video duration.");
  }
  const rotation = video.side_data_list?.find(item => item.rotation)?.rotation ?? 0;
  const rotated = Math.abs(rotation) % 180 === 90;
  const [n, d] = (video.avg_frame_rate ?? "").split("/").map(Number);
  const fps = n / d;
  return {
    index: video.index,
    duration_seconds: duration,
    video_duration_seconds: video.duration ?? duration,
    width: rotated ? video.height : video.width,
    height: rotated ? video.width : video.height,
    source_fps: Number.isFinite(fps) && fps > 0 ? fps : null,
    has_audio: probe.streams.some(s => s.codec_type === "audio"),
  };
}

// Only a restricted demuxer reads the private, seekable copy. No original
// filename, remote protocols, shell commands or bot credentials reach FFmpeg.
async function decode(program: "ffprobe" | "ffmpeg", args: string[], signal: AbortSignal) {
  signal.throwIfAborted();
  try {
    const { stdout } = await run(program, ["-v", "error", "-max_alloc", "67108864", ...args], {
      env: { PATH: process.env.PATH, LC_ALL: "C" }, signal, killSignal: "SIGKILL",
      encoding: "buffer", maxBuffer: 2 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Video inspection requires ffmpeg and ffprobe on the bot host.");
    throw new Error("Could not decode this recording. Try a shorter MP4 or WebM clip.");
  }
}

export async function sampleVideo(bytes: Buffer, options: VideoWindow, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error("Video must be nonempty and at most 50 MiB.");
  const detected = await fileTypeFromBuffer(bytes).catch(() => undefined);
  const format = detected?.ext === "webm" ? "matroska"
    : detected && ["mp4", "mov", "m4v"].includes(detected.ext) ? "mov" : undefined;
  if (!format) throw new Error("Expected MP4, MOV or WebM video.");
  const deadline = AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]);
  const dir = await mkdtemp(path.join(os.tmpdir(), "tg-video-"));
  try {
    const file = path.join(dir, "clip");
    await writeFile(file, bytes, { mode: 0o600, signal: deadline });
    const input = ["-protocol_whitelist", "file", "-f", format, "-threads", "1", "-max_pixels", String(MAX_PIXELS), "-i", file];
    const { index, ...info } = await metadata(input, deadline);
    const { modalities = ["frames"], resolution = 768 } = options;
    const frames = modalities.includes("frames");
    const audio = modalities.includes("audio") && info.has_audio;
    const start = options.cursor ?? options.start ?? 0;
    const limit = Math.min(options.end ?? Infinity, info.duration_seconds, frames && !audio ? info.video_duration_seconds : Infinity);
    if (start < (options.start ?? 0) || start >= limit) throw new Error("Video window is outside the recording.");
    // A sparse overview spans the requested window. Explicit dense reads and
    // audio use bounded pages, with the next page starting at the exclusive end.
    const sourceFps = info.source_fps ?? 60;
    const fps = frames && options.fps ? Math.min(options.fps, sourceFps) : undefined;
    const pageEnd = Math.min(audio ? start + MAX_AUDIO_SECONDS : Infinity,
      fps && start < info.video_duration_seconds ? start + MAX_FRAMES / fps : Infinity);
    const end = pageEnd < limit - 1e-6 ? Number(pageEnd.toFixed(6)) : limit;
    const samples: VideoSamples = { frames: [], window: [start, end] };
    const extract = (seconds: number, args: string[]) => decode("ffmpeg", [
      "-nostdin", "-filter_threads", "1", "-ss", String(seconds), ...input, ...args, "pipe:1",
    ], deadline);
    if (frames && start < info.video_duration_seconds) {
      const frameEnd = Math.min(end, info.video_duration_seconds);
      const step = fps ? 1 / fps : Math.max((frameEnd - start) / 10, 1 / sourceFps);
      const scale = `scale='min(${resolution},iw)':'min(${resolution},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`;
      for (let i = 0; i < MAX_FRAMES; i++) {
        const seconds = start + step * i;
        if (seconds >= frameEnd - 1e-7) break;
        const jpeg = await extract(seconds, [
          "-map", `0:${index}`, "-t", (frameEnd - seconds).toFixed(6), "-frames:v", "1", "-vf", scale,
          "-threads", "1", "-q:v", "3", "-c:v", "mjpeg", "-f", "image2pipe",
        ]);
        if (jpeg.length) samples.frames.push({ seconds: Number(seconds.toFixed(6)), jpeg });
      }
      if (!samples.frames.length && !audio) throw new Error("No frames decoded in this window. Try an earlier start or request audio alone.");
    }
    if (audio) {
      const mp3 = await extract(start, [
        "-map", "0:a:0", "-t", (end - start).toFixed(6), "-ac", "1", "-ar", "16000",
        "-c:a", "libmp3lame", "-b:a", "48k", "-f", "mp3",
      ]);
      if (mp3.length) samples.audio = mp3;
    }
    deadline.throwIfAborted();
    return {
      samples,
      metadata: {
        ...info, window_seconds: samples.window, frame_count: samples.frames.length,
        timestamp_basis: "approximate_seek_seconds", frame_times_seconds: samples.frames.map(frame => frame.seconds),
        audio_status: !modalities.includes("audio") ? "not_requested" : !info.has_audio ? "no_track" : samples.audio ? "included" : "unavailable",
        next_cursor: end < limit ? end : null,
      },
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

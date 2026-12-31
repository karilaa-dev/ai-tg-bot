import { fitsNativeAudio, nativeAudio } from "../audio/native.js";
import { audioFormat } from "../audio/transcription.js";
import { detectImageMediaType } from "../files/mediaType.js";
import type { ContentItem } from "../codex/tools.js";
import type { BotFile } from "./types.js";
import type { MinecraftStore } from "./store.js";

const types = new Map(Object.entries({
  txt: "text/plain", md: "text/markdown", log: "text/plain", csv: "text/csv", json: "application/json",
  jsonl: "application/x-ndjson", pdf: "application/pdf", zip: "application/zip",
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", opus: "audio/ogg",
  m4a: "audio/mp4", flac: "audio/flac", mp4: "video/mp4", webm: "video/webm",
}));

export function fileType(name: string, data: Buffer) {
  const ext = name.split(".").at(-1)?.toLowerCase();
  return detectImageMediaType(data) ?? types.get(ext ?? "") ?? "application/octet-stream";
}

const previewLimit = 16 * 1024 * 1024;
export async function mediaPreview({ name, data }: { name: string; data: Buffer }, signal: AbortSignal): Promise<ContentItem | undefined> {
  const image = detectImageMediaType(data);
  if (image && data.length <= previewLimit) return { type: "inputImage", imageUrl: "data:" + image + ";base64," + data.toString("base64") };
  const format = audioFormat(name);
  if (format && fitsNativeAudio(data.length)) {
    try {
      const audio = await nativeAudio(data, signal, format);
      return { type: "inputAudio", audioUrl: "data:" + audio.mediaType + ";base64," + audio.data };
    } catch { signal.throwIfAborted(); }
  }
}

export async function mediaInput(store: MinecraftStore, user: number, thread: string, files: BotFile[], signal: AbortSignal) {
  const media: { type: "image" | "audio"; url: string }[] = [];
  let remaining = previewLimit;
  for (const file of files) {
    signal.throwIfAborted();
    if (file.size > remaining || !canPreview(file)) continue;
    const input = await mediaPreview(await store.file(user, thread, file.id), signal);
    if (input?.type === "inputImage") media.push({ type: "image", url: input.imageUrl });
    if (input?.type === "inputAudio") media.push({ type: "audio", url: input.audioUrl });
    if (input) remaining -= file.size;
  }
  return media;
}

// UTF-8 offsets and base64 offsets both count bytes in the original file.
export async function readPage(store: MinecraftStore, user: number, thread: string, id: string, offset: number, binary: boolean) {
  const limit = binary ? 24_000 : 32_000;
  // One byte of lookahead tells us whether a code point crosses the boundary.
  const { size, part } = await store.filePage(user, thread, id, offset, binary ? limit : limit + 1);
  if (binary) return { offset, length: size, base64: part.toString("base64"),
    next: offset + part.length < size ? offset + part.length : undefined };
  let end = Math.min(part.length, limit);
  while (end && end < part.length && (part[end] & 0xc0) === 0x80) end--;
  if (part.includes(0) || (!end && part.length)) return { size, preview: "No text preview. Use base64." };
  return { text: part.toString("utf8", 0, end), length: size, offset, next: offset + end < size ? offset + end : undefined };
}

export function canPreview(file: BotFile) {
  return file.mimeType?.startsWith("image/") && file.size <= previewLimit ||
    !!audioFormat(file.name) && fitsNativeAudio(file.size);
}

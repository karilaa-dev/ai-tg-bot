import type { WebAttachment } from "./types.js";

export const imageMimeTypes = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];
const audioMimeTypes = ["audio/ogg", "audio/opus", "audio/mpeg", "audio/mp4", "audio/x-m4a", "audio/wav", "audio/x-wav", "audio/flac", "audio/x-flac", "audio/aac", "audio/webm"];
const videoTypesByExtension = new Map([
  ["mp4", "video/mp4"], ["webm", "video/webm"], ["mov", "video/quicktime"], ["m4v", "video/x-m4v"], ["ogv", "video/ogg"],
]);
const videoMimeTypes = new Set(videoTypesByExtension.values());

export function isAudioMime(mime: string): boolean {
  return audioMimeTypes.includes(mime.split(";")[0]!.trim().toLowerCase());
}

export function isVideoMime(mime: string): boolean {
  return videoMimeTypes.has(mime.split(";")[0]!.trim().toLowerCase());
}

/** Retain codec hints only when they match the container detected by the server. */
export function attachmentVideoType(file: WebAttachment, detected?: string): string | undefined {
  const mime = file.mimeType?.trim();
  const type = mime?.split(";")[0]?.trim().toLowerCase();
  if (detected && detected !== type) return detected;
  if (type && type !== "application/octet-stream") return type.startsWith("video/") ? mime : undefined;
  const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase();
  return extension && videoTypesByExtension.get(extension);
}

export function attachmentKind(file: WebAttachment): "image" | "audio" | "video" | "file" {
  if (file.kind === "image" || file.kind === "audio") return file.kind;
  const mime = file.mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (imageMimeTypes.includes(mime)) return "image";
  if (isAudioMime(mime) || mime === "application/ogg") return "audio";
  if (attachmentVideoType(file)) return "video";
  if (!mime || mime === "application/octet-stream") {
    if (/\.(png|jpe?g|gif|webp|avif)$/i.test(file.name)) return "image";
    if (/\.(ogg|oga|opus|mp3|m4a|wav|flac|aac)$/i.test(file.name)) return "audio";
  }
  return "file";
}

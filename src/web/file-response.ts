import { fileTypeFromBuffer } from "file-type";
import type { webFileLimits } from "../files/limits.js";
import { WebHttpError } from "./auth.js";
import { isAudioMime, isVideoMime, imageMimeTypes } from "./media.js";

export function downloadLimit(limits: ReturnType<typeof webFileLimits>, size: number, mode: string) {
  if (mode !== "auto" && mode !== "download") throw new WebHttpError(400, "Invalid file mode.");
  const { maxFileBytes, autoLoadMaxBytes } = limits;
  const maxBytes = mode === "auto" ? autoLoadMaxBytes : maxFileBytes;
  if (size > maxFileBytes) throw new WebHttpError(413, "Attachment exceeds the download limit.");
  if (mode === "auto" && (maxBytes === 0 || size <= 0 || size > maxBytes)) {
    throw new WebHttpError(413, "Load this attachment manually.");
  }
  return maxBytes;
}

// Shared by regular chats and Toybox. Only recognized media can be inline.
// Text previews use a plain-text MIME type regardless of the source extension.
export async function attachmentHeaders(bytes: Uint8Array, file: {
  name: string; mimeType?: string | null; kind?: string;
}, mode: string) {
  const detected = await fileTypeFromBuffer(bytes).catch(() => undefined);
  const mime = detected?.mime === "video/webm" && (file.kind === "audio" || file.mimeType?.startsWith("audio/"))
    ? "audio/webm" : detected?.mime === "audio/x-m4a" ? "audio/mp4" : detected?.mime ?? "application/octet-stream";
  const safeMedia = imageMimeTypes.includes(mime) || isAudioMime(mime) || isVideoMime(mime);
  const type = file.mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const safeText = !detected && (["text/plain", "text/markdown", "text/csv", "text/tab-separated-values", "application/json"].includes(type)
    || ((!type || type === "application/octet-stream") && /\.(?:txt|csv|md|json|log|tsv)$/i.test(file.name)))
    && !bytes.subarray(0, 8192).includes(0);
  const contentType = safeMedia ? mime : safeText ? "text/plain; charset=utf-8" : "application/octet-stream";
  const encodedName = encodeURIComponent(file.name.replace(/[\r\n\x00-\x1f]/g, "_")).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`);
  return {
    "Content-Type": contentType, "Content-Length": String(bytes.byteLength),
    "Content-Disposition": `${mode === "auto" && safeMedia ? "inline" : "attachment"}; filename*=UTF-8''${encodedName}`,
  };
}

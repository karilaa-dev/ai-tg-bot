import { z } from "zod";
import type { MessageRow } from "../db/types.js";
import { sha256Hex } from "../files/hash.js";
import { chatFileMarker } from "../files/contextMarker.js";
import { MAX_CHAT_UPLOAD_FILES } from "../files/limits.js";
import { isUuid } from "../utils/uuid.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import { uploadPath } from "./files.js";
import { nativePath } from "./workspace.js";

const upload = z.object({
  webText: z.string(),
  computerUploadScope: z.string(),
  files: z.array(z.object({
    id: z.uuid(), type: z.string(), name: z.string(), uploadSession: z.uuid(), size: z.number().int().positive(),
  })).min(1).max(MAX_CHAT_UPLOAD_FILES),
});

// Detect a different binding without copying the local folder into messages or search indexes.
export function computerUploadScope(device: DeviceWorkspace, threadId: string) {
  return sha256Hex(JSON.stringify([device.deviceId, device.platform, device.folder, threadId]));
}

/** Only server-issued upload tickets can supply paths. A caption or a legacy card never can. */
export function computerUploadInput(message: MessageRow, device: DeviceWorkspace, threadId: string) {
  if (message.role !== "user" || message.thread_id !== threadId || !isUuid(threadId)
    || (message.kind !== "image" && message.kind !== "file")) return;
  let content: unknown;
  try { content = JSON.parse(message.content_json); } catch { return; }
  const parsed = upload.safeParse(content);
  if (!parsed.success || parsed.data.computerUploadScope !== computerUploadScope(device, threadId)) return;
  const cards = parsed.data.files.map(({ id, name, type, uploadSession, size }) => {
    const path = nativePath(device.platform).join(device.folder, uploadPath(threadId, uploadSession, name));
    const hint = type === "image" ? "Open directly with view_image." : "Use this path directly.";
    return `${chatFileMarker(id)} File on the computer: ${JSON.stringify({ name, bytes: size, path })} ${hint}`;
  });
  return [parsed.data.webText, ...cards].filter(Boolean).join("\n\n");
}

import { ConversationError } from "../application/errors.js";
import { nativePath } from "./workspace.js";
import { DeviceError } from "./errors.js";
import type { FilesRepo } from "../db/repos/files.js";
import type { FileRow } from "../db/types.js";
import { classifyFile } from "../files/ingest.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import type { DeviceConnection } from "./connection.js";

export interface ComputerFile {
  name: string;
  type: string;
  size: number;
  path: string;
}

// Only server-issued browser upload tickets expire. AI outputs never do.
export type ComputerUpload = ComputerFile & { session: string; revision?: string };

// A paired computer has one live relay. Serialize path registration (including
// its stat) with the final reference check and rollback, across all its chats.
const fileOperations = new Map<string, Promise<void>>();
export async function withComputerFiles<T>(deviceId: string, work: () => Promise<T>) {
  const previous = fileOperations.get(deviceId);
  const { promise, resolve } = Promise.withResolvers<void>();
  fileOperations.set(deviceId, promise);
  try {
    await previous;
    return await work();
  } finally {
    resolve();
    if (fileOperations.get(deviceId) === promise) fileOperations.delete(deviceId);
  }
}

export function transferPath(virtual: string) {
  const name = virtual.replace(/^\//, "");
  if (/[\x00-\x1f\\:]/.test(name) || name.length > 4096 || name.split("/").some(p => !p || p === ".." || p === ".")) {
    throw new Error("Invalid workspace path.");
  }
  return name;
}

// view_image uses native paths. A leading slash outside the working directory
// must never be reinterpreted as a virtual path within it, even in Full access.
export function computerImage(device: DeviceWorkspace, value: string) {
  const paths = nativePath(device.platform);
  const windows = device.platform === "windows";
  if (!value || value.length > 4096 || /[\x00-\x1f\x7f]|\[(?:redacted|details omitted|binary content omitted)\]/.test(value)
    || value.split(/[\\/]/).includes("..") || (windows && /^(?:[A-Za-z]:[^\\/]|[\\/])/.test(value))) return;
  const relative = paths.relative(device.folder, paths.resolve(device.folder, value));
  if (!relative || paths.isAbsolute(relative)) return;
  const parts = relative.split(paths.sep);
  if (parts.some(part => /^(?:\.git|\.codex|\.agents)$|[. ]$/i.test(part))) return;
  const extension = /\.(png|jpe?g|webp|gif|avif)$/i.exec(relative)?.[1]?.toLowerCase();
  if (!extension) return;
  try {
    return { path: transferPath(parts.join("/")), mime: "image/" + (extension === "jpg" ? "jpeg" : extension) };
  } catch { return; }
}

export function uploadPath(threadId: string, session: string, name: string) {
  const clean = Array.from(name.replace(/[\x00-\x1f<>:"/\\|?*]/g, "_")).slice(-50).join("").replace(/[. ]+$/, "_");
  return `.karilaa-files/${threadId}/${session}-${clean}`;
}

export function computerUploadKey(device: DeviceWorkspace) {
  return "upload:" + device.deviceId;
}

// A PC file only has an owner-scoped locator. Never hash, index, spool or
// deduplicate it against a Telegram, local or Modal transfer.
export async function recordComputerFile(repo: FilesRepo, userId: number, threadId: string,
  device: DeviceWorkspace, file: ComputerFile | ComputerUpload): Promise<FileRow> {
  const path = transferPath(file.path);
  const session = "session" in file ? file.session : undefined;
  const revision = "session" in file ? file.revision : undefined;
  const connectionKey = session ? computerUploadKey(device) : "default";
  if (session) {
    if (path !== uploadPath(threadId, session, file.name)) throw missingFile();
    const previous = await repo.findBySource({ transport: "device", connectionKey, remoteKey: session });
    if (previous) {
      if (previous.user_id !== userId || previous.thread_id !== threadId || previous.message_id !== null ||
        previous.size !== file.size || await computerFilePath(repo, previous, device) !== path) throw missingFile();
      return previous;
    }
  }
  const stored = await repo.insertFile({
    userId, threadId, requireMessage: true, name: file.name, size: file.size, type: classifyFile(file.name, file.type),
    mimeType: file.type || null, extractionStatus: "source_only", isInline: false,
  });
  try {
    await repo.rememberSource(stored.id, { transport: "device", connectionKey, remoteKey: session ?? stored.id,
      locator: { deviceId: device.deviceId, folder: device.folder, path, revision }, mimeType: stored.mime_type });
    return stored;
  } catch (error) {
    await repo.deleteFileIfUnattached(stored.id);
    throw error;
  }
}

export const missingFile = () => new DeviceError("fileMissing", 404);

export async function computerFilePath(repo: FilesRepo, file: FileRow, device: DeviceWorkspace) {
  const source = (await repo.listSources(file.id)).find(s => s.transport === "device" &&
    (s.remote_key === file.id || s.connection_key === computerUploadKey(device)));
  if (!source) throw missingFile();
  const loc = JSON.parse(source.locator_json);
  if (loc?.deviceId !== device.deviceId || loc?.folder !== device.folder || typeof loc?.path !== "string") throw missingFile();
  return transferPath(loc.path);
}

export async function computerFileSize(client: DeviceConnection, device: DeviceWorkspace, path: string, signal?: AbortSignal, snapshot?: string) {
  const result = await client.request({ action: "stat", folder: device.folder, mode: device.mode, path: transferPath(path), ...(snapshot && { snapshot }) }, signal)
    .catch(error => {
      if (!client.signal.aborted && error instanceof ConversationError) throw missingFile();
      throw error;
    });
  if (typeof result.size !== "number" || !Number.isSafeInteger(result.size) || result.size < 0) throw missingFile();
  return result.size;
}

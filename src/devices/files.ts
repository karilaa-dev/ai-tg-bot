import { ConversationError } from "../application/errors.js";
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

export function transferPath(virtual: string) {
  const name = virtual.replace(/^\//, "");
  if (/[\x00-\x1f\\:]/.test(name) || name.length > 4096 || name.split("/").some(p => !p || p === ".." || p === ".")) {
    throw new Error("Invalid workspace path.");
  }
  return name;
}

export function uploadPath(threadId: string, session: string, name: string) {
  const clean = Array.from(name.replace(/[\x00-\x1f<>:"/\\|?*]/g, "_")).slice(-50).join("").replace(/[. ]+$/, "_");
  return `.karilaa-files/${threadId}/${session}-${clean}`;
}

// A PC file only has an owner-scoped locator. Never hash, index, spool or
// deduplicate it against a Telegram, local or Modal transfer.
export async function recordComputerFile(repo: FilesRepo, userId: number, threadId: string,
  device: DeviceWorkspace, file: ComputerFile): Promise<FileRow> {
  const path = transferPath(file.path);
  const stored = await repo.insertFile({
    userId, threadId, requireMessage: true, name: file.name, size: file.size, type: classifyFile(file.name, file.type),
    mimeType: file.type || null, extractionStatus: "source_only", isInline: false,
  });
  try {
    await repo.rememberSource(stored.id, { transport: "device", connectionKey: "default", remoteKey: stored.id,
      locator: { deviceId: device.deviceId, folder: device.folder, path }, mimeType: stored.mime_type });
    return stored;
  } catch (error) {
    await repo.deleteFileIfUnattached(stored.id);
    throw error;
  }
}

// A worker may start as soon as the message transaction commits, even
// before accept() returns. Join the very same final write on a racing read.
export const pendingComputerFiles = new Map<FileRow["id"], () => Promise<void>>();

export const missingFile = () => new DeviceError("fileMissing", 404);

export async function computerFilePath(repo: FilesRepo, file: FileRow, device: DeviceWorkspace) {
  const source = (await repo.listSources(file.id)).find(s => s.transport === "device" && s.remote_key === file.id);
  if (!source) throw missingFile();
  const loc = JSON.parse(source.locator_json);
  if (loc?.deviceId !== device.deviceId || loc?.folder !== device.folder || typeof loc?.path !== "string") throw missingFile();
  if (file.message_id != null) await pendingComputerFiles.get(file.id)?.();
  return transferPath(loc.path);
}

export async function computerFileSize(client: DeviceConnection, device: DeviceWorkspace, path: string, signal?: AbortSignal) {
  const result = await client.request({ action: "stat", folder: device.folder, mode: device.mode, path: transferPath(path) }, signal)
    .catch(error => {
      if (!client.signal.aborted && error instanceof ConversationError) throw missingFile();
      throw error;
    });
  if (typeof result.size !== "number" || !Number.isSafeInteger(result.size) || result.size < 0) throw missingFile();
  return result.size;
}

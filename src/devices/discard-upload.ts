import { isUuid } from "../utils/uuid.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import { uploadPath } from "./files.js";

export interface AbandonedUpload {
  threadId: string;
  session: string;
  name: string;
  size: number;
  createdAt: number;
}
export type ExecutorReply = { id: number; result?: Record<string, unknown>; error?: { code: number } };
type Request = (method: "initialize" | "fs/getMetadata" | "fs/remove", params: object) => Promise<Record<string, unknown> | null>;

function folderUrl(device: DeviceWorkspace) {
  const windows = device.platform === "windows";
  const folder = windows ? device.folder.replaceAll("\\", "/") : device.folder;
  const root = windows ? "file:///" + folder.slice(0, 2) : "file://";
  return root + folder.slice(windows ? 2 : 0).split("/").map(encodeURIComponent).join("/").replace(/\/$/, "");
}

// Never accept a path from the browser or run a shell for cleanup. Even a Full
// chat uses the native Auto sandbox and only a single generated filename.
export async function discardUpload(device: DeviceWorkspace, windowsSandbox: DeviceWorkspace["windowsSandbox"],
  file: AbandonedUpload, request: Request) {
  if (!isUuid(file.session) || !isUuid(file.threadId)) throw new Error("Invalid transfer identity");
  if (device.platform === "windows" && !windowsSandbox) throw new Error("Missing Windows sandbox");
  const cwd = folderUrl(device);
  const sandbox = {
    cwd, workspaceRoots: [cwd], windowsSandboxLevel: windowsSandbox ?? "disabled", useLegacyLandlock: false,
    permissions: { type: "managed", network: "restricted", file_system: { type: "restricted", entries: [
      { access: "read", path: { type: "special", value: { kind: "minimal" } } },
      { access: "write", path: { type: "special", value: { kind: "project_roots" } } },
    ] } },
  };
  await request("initialize", { clientName: "ai-karilaa", clientVersion: "1" });
  const parts = uploadPath(file.threadId, file.session, file.name).split("/");
  let path = cwd;
  for (const [i, part] of parts.entries()) {
    path += "/" + encodeURIComponent(part);
    const meta = await request("fs/getMetadata", { path, sandbox });
    if (!meta) return "absent";
    if (meta.isSymlink !== false) return "changed";
    if (i < parts.length - 1) {
      if (meta.isDirectory !== true) return "changed";
    } else if (meta.isFile !== true || meta.size !== file.size || typeof meta.modifiedAtMs !== "number"
      || Math.abs(meta.modifiedAtMs - file.createdAt) > 120_000) return "changed";
  }
  await request("fs/remove", { path, sandbox, recursive: false, force: false });
  return "removed";
}

import path from "node:path";
import { z } from "zod";
import type { ThreadRow } from "../db/types.js";
import type { DevicePlatform, DeviceWorkspace } from "../web/device-types.js";
import { ConversationError } from "../application/errors.js";

export const Platform = z.enum(["macos", "windows", "linux"]);
export const DeviceName = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/);
export const DeviceTargetSchema = z.strictObject({
  deviceId: z.uuid(), folder: z.string().trim().max(2048).optional(),
  mode: z.enum(["auto", "full"]).default("auto"), confirmation: z.string().max(128).optional(),
});

const Workspace = z.strictObject({
  deviceId: z.uuid(), name: DeviceName, platform: Platform, mode: z.enum(["auto", "full"]),
  folder: z.string().min(1).max(4096), windowsSandbox: z.enum(["mxc", "elevated"]).optional(),
});

export function nativePath(platform: DevicePlatform) {
  return platform === "windows" ? path.win32 : path.posix;
}

export function checkFolder(platform: DevicePlatform, folder: string): string {
  const windows = platform === "windows";
  const paths = nativePath(platform);
  if (!paths.isAbsolute(folder) || folder.length > 4096 || /[\x00-\x1f\x7f]/.test(folder)
    || (windows && (!/^[A-Za-z]:[\\/]/.test(folder) || /[<>:"|?*]/.test(folder.slice(2))))
    || folder.split(windows ? /[\\/]/ : /\//).some(p => p === ".." || (windows && /[. ]$/.test(p)))
    || paths.normalize(folder) === paths.parse(folder).root) {
    throw new ConversationError(400, "Choose an absolute folder on the computer, below the drive root.");
  }
  return paths.normalize(folder);
}

// Invalid bindings must fail closed. Only a NULL binding means a Modal chat.
export function workspace(thread: Pick<ThreadRow, "device_workspace">): DeviceWorkspace | undefined {
  if (thread.device_workspace == null) return undefined;
  const device = Workspace.parse(JSON.parse(thread.device_workspace));
  checkFolder(device.platform, device.folder);
  return device;
}

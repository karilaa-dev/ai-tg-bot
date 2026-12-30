import type { ToolActivity, ToolCallDetail } from "../ai/toolActivity.js";
import { computerImage } from "../devices/files.js";
import { sha256Hex } from "../files/hash.js";
import type { DeviceWorkspace } from "./device-types.js";

type Source = number | "live";

// The path is always recovered from a completed call, never from a browser
// parameter. Bind live IDs to the path too, since tool numbers restart each turn.
function reference(device: DeviceWorkspace, source: Source, call: ToolCallDetail) {
  if (call.name !== "view_image" || call.status !== "succeeded" || call.imageIds?.some(id => !id.startsWith("admin-"))
    || call.args?.format !== "json" || call.args.truncated) return;
  let path: unknown;
  try { path = JSON.parse(call.args.text)?.path; } catch { return; }
  const image = typeof path === "string" && computerImage(device, path);
  if (!image) return;
  const snapshot = call.computerSnapshot;
  const digest = sha256Hex(JSON.stringify([device.deviceId, device.folder, device.mode, call.id, image.path, snapshot]));
  const kind = !snapshot ? "file" : call.computerSnapshotVerified ? "verified" : "snapshot";
  const id = `pc-${kind}-${source}-${digest}`;
  return { id, ...image, snapshot };
}

// Project into the owner's response only. Never mutate the shared live draft
// or add links to the administrator's view of the same message.
export function withComputerImages<T extends { toolActivity?: ToolActivity }>(item: T, device: DeviceWorkspace, source: Source): T {
  const activity = item.toolActivity;
  if (!activity) return item;
  const calls = activity.calls.map(call => {
    const ref = reference(device, source, call);
    if (!ref) return call.imageIds?.some(id => id.startsWith("admin-")) ? { ...call, imageIds: undefined } : call;
    return { ...call, computerSnapshot: undefined, computerSnapshotVerified: undefined, imageIds: [ref.id] };
  });
  return { ...item, toolActivity: { ...activity, calls } };
}

export function computerImageSource(id: string): Source | undefined {
  const match = /^pc-(?:verified|snapshot|file)-(live|[1-9]\d{0,15})-[\da-f]{64}$/.exec(id);
  if (!match) return;
  if (match[1] === "live") return "live";
  const source = Number(match[1]);
  if (Number.isSafeInteger(source)) return source;
}

export function findComputerImage(activity: ToolActivity | undefined, device: DeviceWorkspace, source: Source, id: string) {
  for (const call of activity?.calls ?? []) {
    const ref = reference(device, source, call);
    if (ref?.id === id) return ref;
  }
}

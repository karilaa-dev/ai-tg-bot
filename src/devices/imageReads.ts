import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { asRecord } from "../util/records.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import { computerImage } from "./files.js";

// A native imageView notification names the path, not the fs/readFile RPC.
// Retain bounded input only until the corresponding successful view can
// be rendered. Overlapping reads of different versions are ambiguous.
const maxInput = 12 * 1024 * 1024;
type Read = { count: number; digest?: string; bytes?: Buffer };
export class ComputerImageReads {
  private readonly pending = new Map<string, string>();
  private readonly completed = new Map<string, Read>();
  private remaining = 2 * maxInput;
  private overflow = false;

  constructor(private readonly device: DeviceWorkspace) {}

  request(session: string, packet: Record<string, unknown>) {
    if (this.overflow || packet.method !== "fs/readFile" || (typeof packet.id !== "string" && typeof packet.id !== "number")) return;
    const url = asRecord(packet.params)?.path;
    if (typeof url !== "string" || !url.startsWith("file:")) return;
    let path: string;
    try { path = fileURLToPath(url, { windows: this.device.platform === "windows" }); } catch { return; }
    const image = computerImage(this.device, path);
    if (!image) return;
    const key = JSON.stringify([session, packet.id]);
    // Stop taking snapshots if correlation is lost. Never block the tool.
    if (this.pending.size + this.completed.size >= 64 || this.pending.has(key)) {
      this.overflow = true;
      this.completed.clear();
      this.pending.clear();
      return;
    }
    this.pending.set(key, image.path);
  }

  reply(session: string, packet: unknown) {
    if (this.overflow || !this.pending.size) return;
    const response = asRecord(packet);
    if (!response || (typeof response.id !== "string" && typeof response.id !== "number") || response.method != null) return;
    const key = JSON.stringify([session, response.id]);
    const path = this.pending.get(key);
    if (!path) return;
    this.pending.delete(key);
    const encoded = asRecord(response.result)?.dataBase64;
    if (response.error || typeof encoded !== "string" || !encoded) return;
    const previous = this.completed.get(path);
    const bytes = !previous && encoded.length <= Math.min(maxInput, this.remaining) * 4 / 3
      ? Buffer.from(encoded, "base64") : undefined;
    const hash = createHash("sha256");
    const digest = (bytes ? hash.update(bytes) : hash.update(encoded, "base64")).digest("hex");
    if (previous) {
      previous.count++;
      if (previous.digest !== digest) {
        previous.digest = undefined;
        previous.bytes = undefined;
      }
      return;
    }
    if (bytes) this.remaining -= bytes.length;
    this.completed.set(path, { count: 1, digest, bytes });
  }

  take(filePath: string) {
    if (this.overflow) return;
    const path = computerImage(this.device, filePath)?.path;
    if (!path) return;
    const read = this.completed.get(path);
    if (!read) return;
    if (--read.count === 0) this.completed.delete(path);
    if (read.digest) return { digest: read.digest, bytes: read.bytes };
  }
}

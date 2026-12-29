import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { asRecord } from "../util/records.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import { computerImage } from "./files.js";

// A native imageView notification names the path, not the fs/readFile RPC.
// Keep only digests until the notification arrives. Overlapping reads of
// different versions cannot be attributed to individual views by order.
export class ComputerImageReads {
  private readonly pending = new Map<string, string>();
  private readonly completed = new Map<string, { count: number; digest?: string }>();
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
    const digest = createHash("sha256").update(encoded, "base64").digest("hex");
    const previous = this.completed.get(path);
    if (!previous) this.completed.set(path, { count: 1, digest });
    else {
      previous.count++;
      if (previous.digest !== digest) previous.digest = undefined;
    }
  }

  take(filePath: string) {
    if (this.overflow) return;
    const path = computerImage(this.device, filePath)?.path;
    if (!path) return;
    const read = this.completed.get(path);
    if (!read) return;
    if (--read.count === 0) this.completed.delete(path);
    return read.digest;
  }
}

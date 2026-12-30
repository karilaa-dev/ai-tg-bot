import path from "node:path";
import { randomUUID } from "node:crypto";
import { computerImage } from "../devices/files.js";
import { detectImageMediaType } from "../files/mediaType.js";
import { sha256Hex } from "../files/hash.js";
import { SANDBOX_TELEGRAM_FILES, SANDBOX_WORKSPACE } from "../sandbox/paths.js";
import { getScopedFile } from "../ai/tools/helpers.js";
import type { ThreadBridge } from "./threadBridge.js";
import type { ContentItem } from "./tools.js";

const maxInput = 12 * 1024 * 1024;
const maxPixels = 16_000_000;
const maxImages = 24;
const maxBytes = 24 * 1024 * 1024;

// Only these tools return user-visible images. Private browser snapshots and
// raw provider responses must never become permanent chat history.
const visibleTools = new Set(["load_message", "render_pdf_pages", "render_office_preview", "browser_screenshot"]);

/** Per-turn snapshots. Only opaque IDs enter drafts, activity JSON and logs. */
export class ToolImages {
  private readonly ids = new Map<string, string>();
  private remaining = maxBytes;
  private snapshots = 0;
  private readonly previews = new Map<string, string>();
  private previewBudget = 4 * 1024 * 1024;
  private previewTail = Promise.resolve();
  private disposed = false;
  private tail = Promise.resolve();

  constructor(private readonly bridge: ThreadBridge) {}

  dispose() {
    this.disposed = true;
    for (const id of this.ids.values()) this.bridge.repos.messages.liveToolImages.delete(id);
    this.ids.clear();
    for (const id of this.previews.values()) this.bridge.repos.messages.liveToolImages.delete(id);
    this.previews.clear();
  }

  async fromContent(name: string, items: ContentItem[], signal: AbortSignal) {
    if (!visibleTools.has(name)) return [];
    const ids = new Set<string>();
    for (const item of items) {
      if (item.type !== "inputImage") continue;
      const data = item.imageUrl;
      const prefix = /^data:image\/(?:png|webp|jpeg);base64,/i.exec(data);
      if (!prefix || data.length > maxInput * 1.4) continue;
      const id = await this.capture(() => Buffer.from(data.slice(prefix[0].length), "base64"), signal);
      if (id) ids.add(id);
    }
    return [...ids];
  }

  async preview(filePath: string, signal: AbortSignal, snapshotSha256?: string, bytes?: Buffer) {
    const { device, commandRuntime, thread, user } = this.bridge;
    if (!device) {
      const imageIds = await this.fromPath(filePath, signal);
      return imageIds.length ? { imageIds } : {};
    }
    const image = computerImage(device, filePath);
    if (!image || !snapshotSha256 || this.disposed || signal.aborted) return {};
    // Local snapshot and admin rendering are independent. Never read a path
    // again for the admin view or substitute a preview for a missing file.
    const preview = this.adminPreview(snapshotSha256, bytes, signal);
    if (!commandRuntime?.snapshotComputerImage) return preview;
    // Include time spent waiting behind other images. A slow desktop should
    // not block the end of the turn for a full timeout per queued call.
    const active = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
    const task = this.tail.then(async () => {
      if (this.disposed || active.aborted || this.snapshots + this.ids.size >= maxImages || !this.remaining) return {};
      const snapshot = randomUUID();
      const maxBytes = Math.min(maxInput, this.remaining);
      const size = await commandRuntime.snapshotComputerImage!({
        userId: user.tg_id, threadId: thread.id, virtualPath: image.path, snapshot, snapshotSha256, maxBytes,
        signal: active,
      });
      if (this.disposed || active.aborted || !size || !Number.isSafeInteger(size) || size < 0 || size > maxBytes) return {};
      this.snapshots++;
      this.remaining -= size;
      return { computerSnapshot: snapshot, computerSnapshotVerified: true };
    }).catch(() => ({}));
    this.tail = task.then(() => {});
    return { ...await task, ...await preview };
  }

  private adminPreview(hash: string, bytes: Buffer | undefined, signal: AbortSignal) {
    const task = this.previewTail.then(async () => {
      if (this.disposed || signal.aborted) return {};
      const saved = this.previews.get(hash);
      if (saved) return { imageIds: [saved] };
      if (!bytes || !bytes.length || bytes.length > maxInput || this.previews.size >= maxImages || !this.previewBudget
        || !detectImageMediaType(bytes) || sha256Hex(bytes) !== hash) return {};
      // Both variants are re-encoded, metadata-free previews. Even the
      // expanded admin viewer never receives the original file.
      const resize = (size: number) => new Bun.Image(bytes, { maxPixels })
        .resize(size, size, { fit: "inside", withoutEnlargement: true }).webp({ quality: 75 }).buffer();
      const full = await resize(768);
      if (this.disposed || signal.aborted || full.length > this.previewBudget) return {};
      const thumbnail = await resize(240);
      const size = full.length + thumbnail.length;
      if (this.disposed || signal.aborted || size > this.previewBudget) return {};
      const id = "admin-" + randomUUID();
      this.previewBudget -= size;
      this.previews.set(hash, id);
      this.bridge.repos.messages.liveToolImages.set(id, { threadId: this.bridge.thread.id, thumbnail, full });
      return { imageIds: [id] };
    }).catch(() => ({}));
    this.previewTail = task.then(() => {});
    return task;
  }

  async fromPath(filePath: string, signal: AbortSignal) {
    // Paired-computer files are previewed directly by the browser. Never
    // read a device path into server-side chat history.
    if (this.bridge.device || this.bridge.thread.device_workspace) return [];
    const id = await this.capture(async () => {
      const bridge = this.bridge;
      // Native view_image can open either a materialized chat file or a workspace
      // file. Never forward this path to a host filesystem or unrestricted RPC.
      if (filePath.startsWith(SANDBOX_TELEGRAM_FILES + "/")) {
        if (!bridge.canUseReadOnlyPath(filePath)) return;
        const staged = bridge.readStagedFile(filePath, maxInput, signal);
        if (staged) return staged;
        const fileId = path.posix.basename(filePath).split("--", 1)[0]!;
        const file = await getScopedFile(bridge.buildInput(), fileId);
        if (!file || file.size > maxInput) return;
        return (await bridge.resolveFile(file, signal)).bytes;
      }
      const absolute = path.posix.resolve(SANDBOX_WORKSPACE, filePath);
      if (!absolute.startsWith(SANDBOX_WORKSPACE + "/") || !bridge.commandRuntime) return;
      return (await bridge.commandRuntime.readWorkspaceFile({
        userId: bridge.user.tg_id, threadId: bridge.thread.id, virtualPath: absolute, maxBytes: maxInput, signal,
      })).bytes;
    }, signal);
    return id ? [id] : [];
  }

  // One decoder per turn bounds peak memory even when several tools complete
  // at once. A missing file or an unsupported image must not fail the tool.
  private capture(read: () => Buffer | undefined | Promise<Buffer | undefined>, signal: AbortSignal) {
    const task = this.tail.then(async () => {
      if (this.disposed || signal.aborted) return;
      const bytes = await read();
      if (this.disposed || signal.aborted || !bytes || bytes.length > maxInput || !detectImageMediaType(bytes)) return;
      const hash = sha256Hex(bytes);
      const previous = this.ids.get(hash);
      if (previous) return previous;
      if (this.snapshots + this.ids.size >= maxImages || !this.remaining) return;
      // Re-encode pixels to leave metadata and any embedded file data behind.
      const thumbnail = await new Bun.Image(bytes, { maxPixels }).resize(240, 240, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 80 }).buffer();
      const full = await new Bun.Image(bytes, { maxPixels }).webp({ quality: 92 }).buffer();
      if (this.disposed || signal.aborted || full.length + thumbnail.length > this.remaining) return;
      const id = randomUUID();
      this.remaining -= full.length + thumbnail.length;
      this.ids.set(hash, id);
      this.bridge.repos.messages.liveToolImages.set(id, { threadId: this.bridge.thread.id, thumbnail, full });
      return id;
    }).catch(() => undefined);
    this.tail = task.then(() => {});
    return task;
  }
}

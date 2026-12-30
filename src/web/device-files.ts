import { computerImageSource, findComputerImage } from "./computer-tool-images.js";
import { DeviceError } from "../devices/errors.js";
import { workspace } from "../devices/workspace.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DeviceConnection } from "../devices/connection.js";
import { computerFileSize, missingFile, uploadPath, withComputerFiles, type ComputerUpload } from "../devices/files.js";
import { MAX_CHAT_UPLOAD_FILES, webFileLimits } from "../files/limits.js";
import { WebHttpError } from "./auth.js";
import { readBoundedBody, readBoundedBytes } from "./chat-auth.js";
import type { DeviceWorkspace } from "./device-types.js";
import type { WebServerOptions } from "./server.js";

const chunk = 1024 * 1024;
const ticketLifetime = 10 * 60_000;
const previewHeaders = { "Cache-Control": "private, no-store", "X-Karilaa-Computer": "1" };
const uploadSchema = z.strictObject({
  name: z.string().min(1).max(512), type: z.string().max(255), size: z.number().int().positive(), resume: z.uuid().optional(),
});
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const peerSchema = z.string().regex(/^[\w+/]{43}=$/);
const offsetSchema = z.string().regex(/^(0|[1-9]\d{0,14})$/).transform(Number);
const offline = () => new DeviceError("fileOffline");
const invalid = () => new WebHttpError(409, "This file transfer expired. Please try again.");

type Pending = {
  client: DeviceConnection; threadId: string; file: ComputerUpload; offset: number;
  peer?: string; busy: boolean; expires: ReturnType<typeof setTimeout>;
  tail?: Buffer; published?: boolean; claimed?: boolean; expired?: boolean; onDisconnect: () => void;
};

// Only metadata, tickets and bounded ciphertext enter the relay. The browser
// and the paired computer are the endpoints of each encrypted file transfer.
export class ComputerFiles {
  private readonly pending = new Map<string, Pending>();
  private stagedBytes = 0;
  private recoveryCursor = "";

  constructor(private readonly options: Pick<WebServerOptions, "repository" | "devices" | "config" | "turnDraft">) {}

  clear() { for (const id of this.pending.keys()) this.forget(id); }

  private forget(id: string) {
    const item = this.pending.get(id);
    if (!item) return;
    clearTimeout(item.expires);
    item.client.signal.removeEventListener("abort", item.onDisconnect);
    this.pending.delete(id);
    if (item.tail) this.stagedBytes -= item.tail.length;
    if (!item.published) {
      try { item.client.cancel(id); } catch { /* The client also removes partial files on disconnect. */ }
    }
  }

  async recover(access: Pick<WebServerOptions["access"], "isAllowed">, signal: AbortSignal, now = Date.now()) {
    const { repository, devices } = this.options;
    if (!devices) return;
    const rows = await repository.abandonedComputerUploads(now - ticketLifetime, this.recoveryCursor);
    this.recoveryCursor = rows.length === 25 ? rows.at(-1)!.id : "";
    for (const row of rows) {
      if (signal.aborted) return;
      if (this.pending.has(row.remote_key)) continue;
      try {
        const device = workspace(row);
        const loc = JSON.parse(row.locator_json);
        if (!device || device.deviceId !== row.device_id || loc.deviceId !== device.deviceId || loc.folder !== device.folder
          || loc.path !== uploadPath(row.thread_id, row.remote_key, row.name)) continue;
        const client = devices.connection(row.user_id, { deviceId: device.deviceId, mode: "auto" });
        // An upload without a durable desktop receipt is ambiguous. Never
        // try to infer ownership from file length or the two machines' clocks.
        const revision = revisionSchema.safeParse(loc.revision);
        if (!revision.success || !client.uploadRevisions || client.busy || !client.verified) continue;
        await withComputerFiles(device.deviceId, async () => {
          if (signal.aborted || this.pending.has(row.remote_key) || client.busy || !await access.isAllowed(row.user_id)) return;
          if (await repository.computerUploadReferenced(row.id, row.user_id, device, loc.path, row.remote_key)) return;
          const result = await client.request({ action: "discard-upload", mode: "auto", folder: device.folder,
            path: loc.path, session: row.remote_key, data: revision.data, limit: row.size }, signal);
          // Only the desktop can establish that it removed the original, the
          // file is gone, or the path now belongs to a different revision.
          if (result.data === "removed" || result.data === "absent" || result.data === "changed") {
            await repository.forgetComputerUpload(row.id);
          }
        });
      } catch { /* Offline, denied or temporarily unavailable. Retry from the durable row. */ }
    }
  }

  private connection(userId: number, device: DeviceWorkspace) {
    if (!this.options.devices) throw offline();
    try { return this.options.devices.connection(userId, device); }
    catch (error) {
      if (error instanceof DeviceError && error.reason === "offline") throw offline();
      throw error;
    }
  }

  private async key(client: DeviceConnection, { mode, folder }: DeviceWorkspace, signal: AbortSignal) {
    const { data } = await client.request({ action: "key", mode, folder }, signal);
    if (!data || !peerSchema.safeParse(data).success) throw new WebHttpError(409, "Update the computer client to use files.");
    return data;
  }

  async upload(request: Request, userId: number, threadId: string) {
    const device = await this.options.repository.computer(threadId);
    if (!device) throw invalid();
    const client = this.connection(userId, device);
    const { mode, folder } = device;
    const session = request.headers.get("X-File-Session");
    if (!session) {
      let body: unknown;
      const raw = await readBoundedBody(request, 4096);
      try { body = JSON.parse(raw); } catch { throw new WebHttpError(400, "Invalid JSON."); }
      const { name, type, size, resume } = uploadSchema.parse(body);
      if (size > this.options.config.WEB_FILE_MAX_BYTES) throw new WebHttpError(413, "Upload exceeds the file size limit.");
      const displayName = Array.from(name.replace(/[\x00-\x1f/\\]/g, "_")).slice(0, 240).join("");
      if (resume) {
        const previous = this.pending.get(resume);
        if (previous && previous.client === client && previous.threadId === threadId && !previous.claimed && !previous.busy
          && previous.file.name === displayName && previous.file.size === size && previous.file.type === type) {
          // Only a confirmed file can be reused. A failed final write may have
          // removed the desktop's .part, so restart that transfer from byte zero.
          if (previous.published) return Response.json({ session: resume, ready: true });
          this.forget(resume);
        }
      }
      const key = await this.key(client, device, request.signal);
      if (this.pending.size >= 512 || [...this.pending.values()].filter(p => p.client === client).length >= MAX_CHAT_UPLOAD_FILES * 3) {
        throw new WebHttpError(429, "Too many pending transfers. Please try again later.");
      }
      const id = randomUUID();
      const file = { session: id, name: displayName, type, size, path: uploadPath(threadId, id, displayName) };
      // A disconnect can race the DB commit. Hold the claim until its
      // owner settles, even if we can already reconnect to the same PC.
      const expire = () => {
        const item = this.pending.get(id);
        if (item?.claimed) item.expired = true;
        else this.forget(id);
      };
      const expires = setTimeout(expire, ticketLifetime);
      expires.unref();
      this.pending.set(id, { client, threadId, file, offset: 0, busy: false, expires, onDisconnect: expire });
      client.signal.addEventListener("abort", expire, { once: true });
      if (client.signal.aborted) { this.forget(id); throw offline(); }
      return Response.json({ key, session: id });
    }
    const item = this.pending.get(session);
    const peer = peerSchema.parse(request.headers.get("X-File-Peer"));
    const offset = offsetSchema.parse(request.headers.get("X-File-Offset"));
    if (!item || item.busy || item.client !== client || item.threadId !== threadId || item.offset !== offset ||
      offset >= item.file.size || (item.peer && peer !== item.peer)) throw invalid();
    item.busy = true;
    item.peer = peer;
    try {
      const count = Math.min(chunk, item.file.size - offset);
      const data = await readBoundedBytes(request, count + 28);
      if (data.length !== count + 28 || !this.pending.has(session)) throw invalid();
      const end = offset + count === item.file.size;
      if (end && !client.uploadRevisions) {
        // The desktop renames .part on the authenticated final frame. Hold
        // only that opaque frame in bounded RAM until a send claims the file.
        if (this.stagedBytes + data.length > 64 * chunk) throw new WebHttpError(429, "Too many pending transfers. Please try again later.");
        item.tail = data;
        this.stagedBytes += data.length;
      } else {
        const reply = await client.request({ action: "upload", session, mode, folder, offset, end, path: item.file.path,
          stage: end || undefined, peer, data: data.toString("base64") }, request.signal);
        // The client holds the completed .part until recordComputerFile has
        // persisted this receipt. Even a lost publish reply is recoverable.
        if (end) item.file.revision = revisionSchema.parse(reply.data);
      }
      item.offset += count;
      return new Response(null, { status: 204 });
    } catch (error) {
      this.forget(session);
      throw error;
    } finally { item.busy = false; }
  }

  async claim(userId: number, threadId: string, ids: string[]) {
    const device = await this.options.repository.computer(threadId);
    if (!device || new Set(ids).size !== ids.length) throw invalid();
    const client = this.connection(userId, device);
    const items = ids.map(session => {
      const item = this.pending.get(session);
      if (!item || item.claimed || item.busy || item.client !== client || item.threadId !== threadId ||
        (!item.published && !item.tail && !item.file.revision) || !item.peer || item.offset !== item.file.size) throw invalid();
      return { session, item, peer: item.peer };
    });
    for (const { item } of items) item.claimed = true;
    const commit = async () => {
      for (const { session, item, peer } of items) {
        if (!this.pending.has(session) || this.connection(userId, device) !== client) throw invalid();
        if (item.published) {
          // A later file or the database may have failed. The desktop has
          // already closed this upload, so verify its result instead of replaying it.
          try {
            if (await computerFileSize(client, device, item.file.path) !== item.file.size) throw missingFile();
          } catch (error) { this.forget(session); throw error; }
          continue;
        }
        const target = { session, mode: device.mode, folder: device.folder, path: item.file.path };
        if (item.file.revision) {
          await client.request({ action: "publish", ...target, data: item.file.revision });
        } else {
          const tail = item.tail!;
          await client.request({ action: "upload", ...target, peer, offset: item.offset - (tail.length - 28),
            end: true, data: tail.toString("base64") });
          this.stagedBytes -= tail.length;
          item.tail = undefined;
        }
        if (!this.pending.has(session) || client.signal.aborted) throw invalid();
        item.published = true;
      }
    };
    let publication: Promise<void> | undefined;
    return {
      files: items.map(({ item }) => item.file),
      publish: () => publication ??= commit(),
      release: (accepted: boolean) => {
        for (const { session, item } of items) {
          item.claimed = false;
          // Before acceptance the same tickets can be reclaimed for retry.
          if (accepted || item.expired) this.forget(session);
        }
      },
    };
  }

  async preview(request: Request, userId: number, threadId: string, fileId: string, device: DeviceWorkspace) {
    const { path, file } = await this.options.repository.computerFile(userId, threadId, fileId, device);
    return this.transfer(request, userId, device, path, file.mime_type);
  }

  async toolPreview(request: Request, userId: number, threadId: string, id: string) {
    const source = computerImageSource(id);
    if (!source) throw missingFile();
    const device = await this.options.repository.computer(threadId);
    if (!device) throw missingFile();
    const activity = source === "live" ? this.options.turnDraft?.(threadId)?.toolActivity
      : await this.options.repository.computerToolActivity(threadId, source, device);
    const image = findComputerImage(activity, device, source, id);
    if (!image) throw missingFile();
    return this.transfer(request, userId, device, image.path, image.mime, image.snapshot);
  }

  private async transfer(request: Request, userId: number, device: DeviceWorkspace, path: string, mime: string | null, snapshot?: string) {
    const client = this.connection(userId, device);
    // Older clients ignore unknown fields. Never let one substitute today's
    // file for a snapshot taken before that file was overwritten.
    if (snapshot && !client.verifiedToolImageSnapshots) throw missingFile();
    const policy = new URL(request.url).searchParams.get("mode") ?? "download";
    if (policy !== "auto" && policy !== "download") throw new WebHttpError(400, "Invalid file mode.");
    const { maxFileBytes, autoLoadMaxBytes } = webFileLimits(this.options.config);
    const limit = policy === "auto" ? autoLoadMaxBytes : maxFileBytes;
    const { mode, folder } = device;
    try {
      if (request.method !== "POST") {
        const size = await computerFileSize(client, device, path, request.signal, snapshot);
        if (size > maxFileBytes) throw new WebHttpError(413, "Attachment exceeds the download limit.");
        if (policy === "auto" && (!size || size > limit)) throw new WebHttpError(413, "Load this attachment manually.");
        if (request.method === "HEAD") return new Response(null, { headers: previewHeaders });
        const key = await this.key(client, device, request.signal);
        return Response.json({ key, session: randomUUID(), size, mime }, { headers: previewHeaders });
      }
      const session = z.uuid().parse(request.headers.get("X-File-Session"));
      const peer = peerSchema.parse(request.headers.get("X-File-Peer"));
      const offset = offsetSchema.parse(request.headers.get("X-File-Offset"));
      const size = offsetSchema.parse(request.headers.get("X-File-Size"));
      if (offset > size || size > limit || offset % chunk !== 0) throw invalid();
      const reply = await client.request({ action: "preview", session, mode, folder, path, peer, offset, limit: chunk, ...(snapshot && { snapshot }) }, request.signal);
      const bytes = Buffer.from(reply.data ?? "", "base64");
      if (reply.size !== size || !!reply.end !== (offset + chunk >= size) || bytes.length !== Math.min(chunk, size - offset) + 28) {
        throw missingFile();
      }
      return new Response(bytes, { headers: { ...previewHeaders, "Content-Type": "application/octet-stream" } });
    } catch (error) {
      if (client.signal.aborted) throw offline();
      throw error;
    }
  }
}

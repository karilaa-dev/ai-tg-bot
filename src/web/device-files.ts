import { DeviceError } from "../devices/errors.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { DeviceConnection } from "../devices/connection.js";
import { computerFileSize, missingFile, uploadPath, type ComputerFile } from "../devices/files.js";
import { MAX_CHAT_UPLOAD_FILES, webFileLimits } from "../files/limits.js";
import { WebHttpError } from "./auth.js";
import { readBoundedBody, readBoundedBytes } from "./chat-auth.js";
import type { DeviceWorkspace } from "./device-types.js";
import type { WebServerOptions } from "./server.js";

const chunk = 1024 * 1024;
const previewHeaders = { "Cache-Control": "private, no-store", "X-Karilaa-Computer": "1" };
const uploadSchema = z.strictObject({ name: z.string().min(1).max(512), type: z.string().max(255), size: z.number().int().positive() });
const peerSchema = z.string().regex(/^[\w+/]{43}=$/);
const offsetSchema = z.string().regex(/^(0|[1-9]\d{0,14})$/).transform(Number);
const offline = () => new WebHttpError(409, "Start the AI KaRiLaA client on your computer to view this file.");
const invalid = () => new WebHttpError(409, "This file transfer expired. Please try again.");

type Pending = {
  client: DeviceConnection; threadId: string; file: ComputerFile; offset: number;
  peer?: string; busy: boolean; expires: ReturnType<typeof setTimeout>;
};

// Only metadata and short-lived tickets enter the bot. The browser and the
// paired computer are the two endpoints of each encrypted file transfer.
export class ComputerFiles {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly options: Pick<WebServerOptions, "repository" | "devices" | "config">) {}

  clear() { for (const id of this.pending.keys()) this.forget(id); }

  private forget(id: string) {
    const item = this.pending.get(id);
    if (!item) return;
    clearTimeout(item.expires);
    this.pending.delete(id);
    if (item.offset < item.file.size) {
      try { item.client.cancel(id); } catch { /* The client also removes partial files on disconnect. */ }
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
      const { name, type, size } = uploadSchema.parse(body);
      if (size > this.options.config.WEB_FILE_MAX_BYTES) throw new WebHttpError(413, "Upload exceeds the file size limit.");
      const key = await this.key(client, device, request.signal);
      if (this.pending.size >= 512 || [...this.pending.values()].filter(p => p.client === client).length >= MAX_CHAT_UPLOAD_FILES * 3) {
        throw new WebHttpError(429, "Too many pending transfers. Please try again later.");
      }
      const id = randomUUID();
      const file = { name: name.replace(/[\x00-\x1f/\\]/g, "_").slice(0, 240), type, size, path: uploadPath(threadId, id, name) };
      const expires = setTimeout(() => this.forget(id), 10 * 60_000);
      expires.unref();
      this.pending.set(id, { client, threadId, file, offset: 0, busy: false, expires });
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
      await client.request({ action: "upload", session, mode, folder, offset, end, path: item.file.path,
        peer, data: data.toString("base64") }, request.signal);
      item.offset += count;
      return new Response(null, { status: 204 });
    } catch (error) {
      this.forget(session);
      throw error;
    } finally { item.busy = false; }
  }

  async consume(userId: number, threadId: string, ids: string[]) {
    const device = await this.options.repository.computer(threadId);
    if (!device || new Set(ids).size !== ids.length) throw invalid();
    const client = this.connection(userId, device);
    const files = ids.map(id => {
      const item = this.pending.get(id);
      if (!item || item.busy || item.client !== client || item.threadId !== threadId || item.offset !== item.file.size) throw invalid();
      return item.file;
    });
    for (const id of ids) this.forget(id);
    return files;
  }

  async preview(request: Request, userId: number, threadId: string, fileId: string, device: DeviceWorkspace) {
    const client = this.connection(userId, device);
    const { path, file } = await this.options.repository.computerFile(userId, threadId, fileId, device);
    const policy = new URL(request.url).searchParams.get("mode") ?? "download";
    if (policy !== "auto" && policy !== "download") throw new WebHttpError(400, "Invalid file mode.");
    const { maxFileBytes, autoLoadMaxBytes } = webFileLimits(this.options.config);
    const limit = policy === "auto" ? autoLoadMaxBytes : maxFileBytes;
    const { mode, folder } = device;
    try {
      if (request.method !== "POST") {
        const size = await computerFileSize(client, device, path, request.signal);
        if (size > maxFileBytes) throw new WebHttpError(413, "Attachment exceeds the download limit.");
        if (policy === "auto" && (!size || size > limit)) throw new WebHttpError(413, "Load this attachment manually.");
        if (request.method === "HEAD") return new Response(null, { headers: previewHeaders });
        const key = await this.key(client, device, request.signal);
        return Response.json({ key, session: randomUUID(), size, mime: file.mime_type }, { headers: previewHeaders });
      }
      const session = z.uuid().parse(request.headers.get("X-File-Session"));
      const peer = peerSchema.parse(request.headers.get("X-File-Peer"));
      const offset = offsetSchema.parse(request.headers.get("X-File-Offset"));
      const size = offsetSchema.parse(request.headers.get("X-File-Size"));
      if (offset > size || size > limit || offset % chunk !== 0) throw invalid();
      const reply = await client.request({ action: "preview", session, mode, folder, path, peer, offset, limit: chunk }, request.signal);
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

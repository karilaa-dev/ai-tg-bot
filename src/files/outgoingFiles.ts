import { workspace } from "../devices/workspace.js";
import { recordComputerFile, withComputerFiles, uploadPath } from "../devices/files.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { officeFormat, type OfficeValidation } from "../office/validation.js";
import type { AppConfig } from "../config.js";
import type { Repos } from "../db/repos/index.js";
import type { FileRow, ThreadRow, UserRow } from "../db/types.js";
import type { Logger } from "../logger.js";
import type { CommandRuntime } from "../sandbox/types.js";
import { SANDBOX_WORKSPACE, sandboxWorkspaceFile } from "../sandbox/paths.js";
import { sandboxFileSource } from "../sandbox/fileSource.js";
import { cardForFile, classifyFile, ingestFileBytes } from "./ingest.js";
import { chatFileMarker, withoutChatFileMarkers } from "./contextMarker.js";
import { sha256Hex } from "./hash.js";
import { MAX_CREATED_FILES_PER_ANSWER, MAX_FILE_BYTES, TG_PHOTO_MAX_BYTES } from "./limits.js";
import { OutgoingBuffers, prepareWithTwoWorkers } from "./outgoingBuffers.js";
import { FileResolver } from "./resolver.js";
import { LocalFileStore } from "./localStore.js";
import { attachmentMayHaveBeenSent, type CreatedFileAttachment, type CreatedFileDeliveryPreference } from "./types.js";

type FileOptions = { name?: string; mime?: string; caption?: string; delivery?: CreatedFileDeliveryPreference };
type DirectFile = Omit<FileOptions, "delivery"> & {
  bytes: Buffer; name: string; summary?: string; origin?: "created_file" | "generated_image";
  delivery?: CreatedFileDeliveryPreference | "voice";
};
type Input = {
  config: AppConfig;
  repos: Repos;
  user: UserRow;
  thread: ThreadRow;
  commandRuntime?: CommandRuntime;
  officeValidation?: OfficeValidation;
  fileResolver?: FileResolver;
  logger?: Logger;
};

/** Owns the attachment queue and every export reservation for one turn. */
export class OutgoingFiles {
  readonly buffers = new OutgoingBuffers();
  readonly fileResolver: FileResolver;
  private pendingBytes = 0;
  private readonly slots = new Map<string, { phase: "reserved" | "ready" } | { phase: "failed"; error: string }>();
  private readonly officeHashes = new Map<CreatedFileAttachment, { input: string; delivery: string }>();

  constructor(private readonly input: Input, readonly items: CreatedFileAttachment[] = []) {
    this.fileResolver = input.fileResolver ?? new FileResolver(input.repos.files, undefined, new LocalFileStore(input.config.FILE_STORAGE_PATH));
    for (const file of items) this.slots.set(fileKey(file), { phase: "ready" });
  }

  get unresolved(): Array<{ path: string; error: string }> {
    return [...this.slots].flatMap(([path, slot]) => slot.phase === "ready" ? []
      : [{ path, error: slot.phase === "failed" ? slot.error : "File preparation is incomplete." }]);
  }

  /** A failed replacement can still own an older copy for repair and cleanup. */
  get ready(): CreatedFileAttachment[] {
    return this.items.filter(file => this.slots.get(fileKey(file))?.phase === "ready");
  }

  async workspace(files: Array<FileOptions & { path: string }>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const paths = files.map((file) => normalizeCreatedFilePath(file.path));
    // A rejected batch must not leave an older revision eligible for delivery.
    const added = paths.filter(key => !this.slots.has(key));
    for (const key of paths) if (this.slots.has(key)) this.slots.set(key, { phase: "reserved" });
    if (new Set(paths).size !== paths.length) throw new Error("File paths must be unique.");
    this.assertCapacity(added.length);
    for (const key of added) this.slots.set(key, { phase: "reserved" });
    const results = await prepareWithTwoWorkers(files, (file, index) => this.input.thread.device_workspace
      ? this.computerAttachment(file, paths[index]!, signal)
      : this.prepare(async () => {
      if (!this.input.commandRuntime) throw new Error("Sandbox command runtime is unavailable.");
      const virtualPath = paths[index]!;
      const name = file.name ?? path.posix.basename(virtualPath);
      const validation = this.input.officeValidation;
      const office = officeFormat(name, file.mime) ?? officeFormat(virtualPath, undefined);
      let exported = await this.input.commandRuntime.readWorkspaceFile({
        userId: this.input.user.tg_id, threadId: this.input.thread.id,
        virtualPath, maxBytes: MAX_FILE_BYTES, signal,
        preserveSource: office ? hash => validation?.isApprovedHash(hash) ?? false : true,
      });
      const inputHash = exported.contentSha256;
      exported = await validation?.readPreparedCopy(inputHash, { name, mime: file.mime }, signal) ?? exported;
      return { file: { ...file, bytes: exported.bytes, name }, exported, inputHash };
    }, signal));
    if (signal?.aborted) {
      await Promise.all(results.map((result) => result.status === "fulfilled" ? this.remove(result.value) : undefined));
      signal.throwIfAborted();
    }
    const prepared: Array<{ attachment: CreatedFileAttachment; replaced: boolean }> = [];
    const errors: Array<{ path: string; error: string }> = [];
    for (let index = 0; index < results.length; index++) {
      const result = results[index]!;
      const key = paths[index]!;
      if (result.status === "rejected") {
        const error = String(result.reason);
        this.slots.set(key, { phase: "failed", error });
        errors.push({ path: key, error });
        const oldIndex = this.items.findIndex(file => file.sourceVirtualPath === key);
        const oldFile = this.items[oldIndex];
        if (oldFile && officeFormat(oldFile.name, oldFile.mimeType, oldFile.data ?? Buffer.alloc(0))) await this.remove(this.items.splice(oldIndex, 1)[0]!);
        continue;
      }
      this.slots.set(key, { phase: "ready" });
      const attachment = result.value;
      attachment.sourceVirtualPath = paths[index];
      const oldIndex = this.items.findIndex((file) => file.sourceVirtualPath === paths[index]);
      const old = oldIndex < 0 ? undefined : this.items.splice(oldIndex, 1, attachment)[0];
      if (!old) this.items.push(attachment);
      else await this.remove(old);
      prepared.push({ attachment, replaced: Boolean(old) });
    }
    const order = [...this.slots.keys()];
    this.items.sort((a, b) => order.indexOf(fileKey(a)) - order.indexOf(fileKey(b)));
    return { prepared, errors };
  }

  async bytes(load: () => Promise<DirectFile>, signal?: AbortSignal): Promise<CreatedFileAttachment> {
    this.assertCapacity(1);
    this.pendingBytes++;
    try {
      const attachment = this.input.thread.device_workspace
        ? await this.generatedOnComputer(await load(), signal)
        : await this.prepare(async () => ({ file: await load() }), signal);
      this.items.push(attachment);
      this.slots.set(fileKey(attachment), { phase: "ready" });
      return attachment;
    } finally {
      this.pendingBytes--;
    }
  }

  private async generatedOnComputer(file: DirectFile, signal?: AbortSignal) {
    const { commandRuntime: runtime, thread, user } = this.input;
    if (!runtime?.writeWorkspaceFile) throw new Error("Computer storage is unavailable.");
    if (file.bytes.length > MAX_FILE_BYTES) throw new Error("Generated file exceeds the size limit.");
    const virtualPath = "/" + uploadPath(thread.id, randomUUID(), file.name);
    await runtime.writeWorkspaceFile({ userId: user.tg_id, threadId: thread.id, virtualPath, bytes: file.bytes, signal });
    return this.computerAttachment(file, virtualPath, signal);
  }

  private async computerAttachment(file: FileOptions | DirectFile, virtualPath: string, signal?: AbortSignal): Promise<CreatedFileAttachment> {
    const { commandRuntime: runtime, thread, user, repos } = this.input;
    const device = workspace(thread);
    if (!device || !runtime?.computerFileSize) throw new Error("Computer storage is unavailable.");
    const stat = runtime.computerFileSize.bind(runtime);
    return withComputerFiles(device.deviceId, async () => {
      const size = await stat({ userId: user.tg_id, threadId: thread.id, virtualPath, maxBytes: MAX_FILE_BYTES, signal });
      signal?.throwIfAborted();
      const name = normalizeCreatedFileName(file.name ?? path.posix.basename(virtualPath));
      const type = file.mime ?? Bun.file(name).type.split(";")[0] ?? "";
      const stored = await recordComputerFile(repos.files, user.tg_id, thread.id, device, { name, type, size, path: virtualPath });
      return {
        fileId: stored.id, name, type: stored.type, size, mimeType: stored.mime_type, inline: false,
        card: `${chatFileMarker(stored.id)} File on the computer: ${name}`, caption: file.caption,
        delivery: file.delivery === "voice" ? "voice" : stored.type === "image" && file.delivery !== "document" ? "photo" : "document",
        origin: "origin" in file ? file.origin : "created_file",
      };
    });
  }

  async retainDrafts(paths: string[]): Promise<void> {
    for (const source of paths) {
      const key = normalizeCreatedFilePath(source);
      this.slots.delete(key);
      const index = this.items.findIndex(file => file.sourceVirtualPath === key);
      if (index >= 0) await this.remove(this.items.splice(index, 1)[0]!);
    }
  }

  async dispose(): Promise<void> {
    try {
      for (const attachment of this.items.splice(0)) {
        if (attachmentMayHaveBeenSent(attachment)) continue;
        try {
          const stored = await this.input.repos.files.get(attachment.fileId);
          if (stored && (stored.user_id !== this.input.user.tg_id || stored.thread_id !== this.input.thread.id)) continue;
          if (stored && stored.message_id !== null
            && (await this.input.repos.files.listSources(attachment.fileId)).length) continue;
          await this.remove(attachment);
        } catch (error) {
          this.input.logger?.warn("failed to clean up undelivered created file", { fileId: attachment.fileId, error: String(error) });
        }
      }
    } finally {
      this.slots.clear();
      this.officeHashes.clear();
      await this.buffers.dispose();
    }
  }

  /** Recheck approval and mutable workspace sources immediately before final delivery. */
  async verifyOfficeAttachments(signal?: AbortSignal): Promise<void> {
    for (const attachment of [...this.items]) {
      const hashes = this.officeHashes.get(attachment);
      if (!hashes) continue;
      try {
        if (!this.input.officeValidation) throw new Error("Office validation is unavailable.");
        this.input.officeValidation.assertApprovedHash(hashes.delivery, { name: attachment.name, mime: attachment.mimeType });
        if (attachment.data && sha256Hex(attachment.data) !== hashes.delivery)
          throw new Error("Office attachment changed after review. Prepare the file again.");
        if (attachment.sourceVirtualPath) {
          if (!this.input.commandRuntime) throw new Error("Office workspace is unavailable.");
          const current = await this.input.commandRuntime.readWorkspaceFile({
            userId: this.input.user.tg_id, threadId: this.input.thread.id,
            virtualPath: attachment.sourceVirtualPath, maxBytes: MAX_FILE_BYTES, signal,
          });
          if (sha256Hex(current.bytes) !== hashes.input) throw new Error("Office file changed after attachment preparation. Validate the current file and prepare it again.");
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        this.slots.set(fileKey(attachment), { phase: "failed", error: String(error) });
        this.items.splice(this.items.indexOf(attachment), 1);
        await this.remove(attachment);
      }
    }
  }

  private assertCapacity(additional: number): void {
    if (this.slots.size + this.pendingBytes + additional > MAX_CREATED_FILES_PER_ANSWER) {
      throw new Error(`File limit reached: at most ${MAX_CREATED_FILES_PER_ANSWER} files per answer.`);
    }
  }

  private async prepare(load: () => Promise<{
    file: DirectFile;
    inputHash?: string;
    exported?: { sandboxId: string; sourceCanonicalPath: string | null; size: number; contentSha256: string };
  }>, signal?: AbortSignal): Promise<CreatedFileAttachment> {
    const startedAt = Date.now();
    const reservation = await this.buffers.reserve(MAX_FILE_BYTES, signal);
    let attachment: CreatedFileAttachment | undefined;
    try {
      const { file, exported, inputHash } = await load();
      signal?.throwIfAborted();
      if (file.bytes.length > MAX_FILE_BYTES) throw new Error(file.origin === "generated_image" ? "Generated image exceeds the file delivery limit." : "File exceeds the configured size limit.");
      const office = officeFormat(file.name, file.mime, file.bytes);
      if (office) {
        try {
          if (!this.input.officeValidation) throw new Error("Office validation is unavailable.");
          this.input.officeValidation.assertApproved(file.bytes, file);
        } catch (error) {
          if (!exported && this.input.commandRuntime?.writeWorkspaceFile) {
            const staged = `/office-imports/${randomUUID()}${office}`;
            await this.input.commandRuntime.writeWorkspaceFile({userId:this.input.user.tg_id,threadId:this.input.thread.id,virtualPath:staged,bytes:file.bytes,signal});
            throw new Error(`${String(error)} File staged at ${staged}; validate and deliver that workspace path.`);
          }
          throw error;
        }
      }
      attachment = await this.store(file, signal);
      const stored = await this.input.repos.files.get(attachment.fileId);
      if (!stored) throw new Error(`Created file #${attachment.fileId} disappeared before persistence.`);
      await this.fileResolver.persistFile(stored, file.bytes, signal);
      if (office) {
        const delivery = sha256Hex(file.bytes);
        this.officeHashes.set(attachment, { input: inputHash ?? delivery, delivery });
      }
      if (exported) {
        if (!exported.sourceCanonicalPath) throw new Error("Sandbox export has no durable source path.");
        await this.input.repos.files.rememberSource(attachment.fileId, sandboxFileSource(this.input.config, {
          ...exported, sourceCanonicalPath: exported.sourceCanonicalPath, fileId: attachment.fileId,
          userId: this.input.user.tg_id, threadId: this.input.thread.id, mimeType: file.mime,
        }));
      } else await this.buffers.spool(attachment, file.bytes);
      signal?.throwIfAborted();
      reservation.commit(attachment, file.bytes);
      this.input.logger?.info("outgoing file prepared", {
        threadId: this.input.thread.id, fileId: attachment.fileId, bytes: attachment.size,
        preparationMs: Date.now() - startedAt, ...this.buffers.snapshot(),
      });
      return attachment;
    } catch (error) {
      if (attachment) await this.remove(attachment);
      throw error;
    } finally { reservation.release(); }
  }

  private async store(file: DirectFile, signal?: AbortSignal): Promise<CreatedFileAttachment> {
    const name = normalizeCreatedFileName(file.name);
    const type = classifyFile(name, file.mime ?? "", file.bytes);
    const preference = file.delivery ?? "auto";
    if (preference === "voice" && type !== "audio") throw new Error("Voice delivery requires an audio file.");
    if ((preference === "photo" || preference === "photo_only") && type !== "image") throw new Error(`delivery photo requires an image file: ${name}`);
    if (preference === "photo_only" && file.bytes.length > TG_PHOTO_MAX_BYTES) throw new Error(`delivery photo_only requires an image no larger than ${TG_PHOTO_MAX_BYTES} bytes: ${name}`);
    let stored: FileRow | undefined;
    let card: string | undefined;
    if (file.origin !== "generated_image") {
      try {
        const ingested = await ingestFileBytes({
          config: this.input.config, repo: this.input.repos.files, userId: this.input.user.tg_id,
          threadId: this.input.thread.id, requireMessage: true, bytes: file.bytes, name, mime: file.mime,
          imageSummary: file.summary, logger: this.input.logger, signal,
        });
        stored = await this.input.repos.files.get(ingested.fileId);
        if (!stored) throw new Error(`created file was not stored: ${ingested.fileId}`);
        card = ingested.card;
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error;
        this.input.logger?.warn("created file ingest failed; storing as generic attachment", { threadId: this.input.thread.id, name, type, err: String(error) });
      }
    }
    stored ??= await this.input.repos.files.insertFile({
      userId: this.input.user.tg_id, threadId: this.input.thread.id,
      type: type === "image" ? "image" : "other", contentSha256: sha256Hex(file.bytes), requireMessage: true,
      extractionStatus: type === "image" ? "ready" : "source_only",
      mimeType: file.mime?.trim() || null, name, size: file.bytes.length,
      summary: file.origin === "generated_image" ? file.summary : `Outbound file ${name}`, isInline: false,
    });
    return {
      fileId: stored.id, type: stored.type, name: stored.name, mimeType: stored.mime_type, size: stored.size,
      caption: withoutChatFileMarkers(file.caption ?? "").trim() || null, inline: Boolean(stored.is_inline),
      card: file.origin === "generated_image" ? `${chatFileMarker(stored.id)} [Generated image #${stored.id}: ${file.summary}]`
        : card ?? cardForFile(stored),
      delivery: preference === "voice" ? "voice" : preference === "document" || stored.type !== "image" ? "document" : "photo",
      ...(preference === "photo_only" ? { photoFallback: "none" as const } : {}),
      origin: file.origin ?? "created_file",
    };
  }

  private async remove(attachment: CreatedFileAttachment): Promise<void> {
    this.officeHashes.delete(attachment);
    this.buffers.release(attachment);
    try {
      if (await this.input.repos.files.deleteFileIfUnattached(attachment.fileId)) {
        if (!this.input.thread.device_workspace) await this.fileResolver.removeLocalFile(attachment.fileId);
      }
    } catch (error) {
      this.input.logger?.warn("failed to remove unqueued created file", { fileId: attachment.fileId, error: String(error) });
    }
  }
}

function fileKey(file: CreatedFileAttachment): string { return file.sourceVirtualPath ?? `#${file.fileId}`; }

function normalizeCreatedFilePath(value: string): string {
  const normalized = path.posix.normalize(value);
  return `/${path.posix.relative(SANDBOX_WORKSPACE, sandboxWorkspaceFile(normalized.startsWith("/") ? normalized : `/${normalized}`))}`;
}
function normalizeCreatedFileName(value: string): string {
  const normalized = value.replace(/[\r\n\0]/g, " ").trim();
  const base = path.basename(normalized);
  if (!base || base === "." || base === "..") throw new Error("file name is empty");
  return Array.from(base).slice(0, 180).join("");
}

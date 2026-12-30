import { questionsEnabled } from "../application/question.js";
import { withComputerImages } from "./computer-tool-images.js";
import { recordComputerFile } from "../devices/files.js";
import { computerUploadScope } from "../devices/uploadInput.js";
import { chatFileMarker } from "../files/contextMarker.js";
import { workspace } from "../devices/workspace.js";
import type { ChatScheduleInput, ChatSchedulePatch } from "../scheduling/types.js";
import type { Api } from "grammy";
import { fileTypeFromBuffer } from "file-type";
import { ChatSendSchema, type ChatSendInput, type ComputerUploadClaim } from "./chat-types.js";
import type { SqlExecutor } from "../db/sql.js";
import type { ApplicationServices } from "../application/services.js";
import type { ConversationService } from "../application/conversations.js";
import { telegramConversationLink } from "../telegram/conversationLink.js";
import type { FileRow, ThreadRow, UserRow } from "../db/types.js";
import { QuestionClosedError, type AcceptedTurnRun } from "../db/repos/turnRuns.js";
import { ingestFileBytes } from "../files/ingest.js";
import { uploadMessage, type UploadItem } from "../files/uploadMessage.js";
import { downloadTelegramFile, type TelegramFileDownloader } from "../files/telegram.js";
import { MAX_CHAT_UPLOAD_FILES, webFileLimits } from "../files/limits.js";
import { WebHttpError } from "./auth.js";
import { ConversationRepository, WebNotFound } from "./repository.js";
import type { ChatService, ChatSettings, ChatSettingsPatch, ChatThread, ChatSendResult } from "./chat-types.js";
import { deleteUserMemory } from "../memory/view.js";
import { UploadBudget } from "./upload-budget.js";
import type { UploadRecovery } from "./upload-recovery.js";

type Avatar = { bytes: Uint8Array; mime: string };
const AVATAR_TTL_MS = 60 * 60_000;
const MAX_CACHED_AVATARS = 256;
const avatarMimeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

export class BotChatService implements ChatService {
  private readonly submitting = new Map<string, Promise<ChatSendResult>>();
  private readonly avatars = new Map<number, { expires: number; value: Promise<Avatar | null> }>();
  private readonly conversations: ConversationService;
  constructor(private readonly input: { devices?: import("../devices/hub.js").DeviceHub; services: ApplicationServices & { conversations: ConversationService }; repository: ConversationRepository; api: Api; downloadFile?: TelegramFileDownloader; uploadRecovery?: UploadRecovery }) {
    this.conversations = input.services.conversations;
  }

  private get repos() { return this.input.services.repos; }

  private async user(userId: number): Promise<UserRow> {
    return this.conversations.user(userId);
  }

  async schedules(userId: number) { await this.user(userId); return { items: await this.repos.schedules.list(userId) }; }
  async createSchedule(userId: number, input: ChatScheduleInput) {
    await this.user(userId); return this.repos.schedules.create(userId, input);
  }
  async updateSchedule(userId: number, id: string, patch: ChatSchedulePatch) {
    await this.user(userId); return this.repos.schedules.update(userId, id, patch);
  }
  async deleteSchedule(userId: number, id: string) { await this.user(userId); await this.repos.schedules.delete(userId, id); }

  async profile(userId: number) {
    const user = await this.user(userId);
    return { id: user.tg_id, name: user.first_name, username: user.username };
  }

  /** Cached for an hour and shared by concurrent tabs; a failed lookup is retried on the next request. */
  async avatar(userId: number): Promise<Avatar | null> {
    await this.user(userId);
    const now = Date.now();
    for (const [id, entry] of this.avatars) if (entry.expires <= now) this.avatars.delete(id);
    const cached = this.avatars.get(userId);
    if (cached) return cached.value;
    if (this.avatars.size >= MAX_CACHED_AVATARS) this.avatars.delete(this.avatars.keys().next().value!);
    const entry = { expires: now + AVATAR_TTL_MS, value: this.loadAvatar(userId).catch((error: unknown) => {
      if (this.avatars.get(userId) === entry) this.avatars.delete(userId);
      this.input.services.logger.debug("telegram avatar unavailable", { userId, error: error instanceof Error ? error.message : String(error) });
      return null;
    }) };
    this.avatars.set(userId, entry);
    return entry.value;
  }

  private async loadAvatar(userId: number): Promise<Avatar | null> {
    const signal = AbortSignal.timeout(15_000);
    const photos = await this.input.api.getUserProfilePhotos(userId, { limit: 1 }, signal as Parameters<Api["getUserProfilePhotos"]>[2]);
    const sizes = photos.photos[0];
    if (!sizes?.length) return null;
    // Sizes run from small to large; the first one past 96px stays sharp on high-density screens.
    const size = sizes.find(candidate => candidate.width >= 96) ?? sizes.at(-1)!;
    const { bytes } = await (this.input.downloadFile ?? downloadTelegramFile)({
      api: this.input.api, config: this.input.services.config, fileId: size.file_id, signal, maxBytes: 1024 * 1024,
    });
    const mime = (await fileTypeFromBuffer(bytes))?.mime;
    return mime && avatarMimeTypes.has(mime) ? { bytes, mime } : null;
  }

  private async thread(userId: number, threadId: ThreadRow["id"]): Promise<ThreadRow> {
    return this.conversations.thread(userId, threadId);
  }

  async requireThread(userId: number, threadId: ThreadRow["id"]): Promise<void> { await this.thread(userId, threadId); }

  async markRead(userId: number, threadId: ThreadRow["id"], messageId: number) {
    await this.thread(userId, threadId);
    if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new WebHttpError(400, "Invalid message ID.");
    const state = await this.repos.threadReads.markRead(userId, threadId, messageId);
    if (!state) throw new WebNotFound();
    return { readMessageId: state.readMessageId, unread: state.unread };
  }

  async threads(userId: number, offset: number, search = "") {
    await this.user(userId);
    return this.input.repository.threads(userId, offset, 50, search);
  }

  async history(userId: number, threadId: ThreadRow["id"], before?: number, after?: number) {
    const thread = await this.thread(userId, threadId);
    const history = await this.input.repository.history(threadId, before, after, {
      questionsEnabled: questionsEnabled(this.input.services.config.CODEX_QUESTIONS_ENABLED, !!thread.device_workspace),
    });
    const device = await this.input.repository.chatDevice(thread);
    const draft = this.input.services.turnCoordinator.draft(threadId);
    return { ...history, thread: { ...history.thread, device, origin: thread.origin, topicId: thread.topic_id },
      messages: device ? history.messages.map(message => withComputerImages(message, device, message.id)) : history.messages,
      draft: device && draft ? withComputerImages(draft, device, "live") : draft,
      ...webFileLimits(this.input.services.config) };
  }

  async createThread(userId: number, title = "New conversation", device?: import("./device-types.js").DeviceWorkspace): Promise<ChatThread> {
    const thread = await this.conversations.create({ userId, title, device, origin: "web",
      link: telegramConversationLink(this.input.api, this.input.services.logger) });
    return threadView(thread, await this.input.repository.chatDevice(thread));
  }

  async send(userId: number, threadId: ThreadRow["id"], input: ChatSendInput): Promise<ChatSendResult> {
    const parsed = ChatSendSchema.safeParse(input);
    if (!parsed.success) throw new WebHttpError(400, "Enter a message of at most 32,000 characters and a valid request ID.");
    const key = `${userId}:${threadId}:${input.requestId}`;
    const existing = this.submitting.get(key);
    if (existing) return existing;
    const task = this.accept(userId, threadId, input);
    this.submitting.set(key, task);
    try { return await task; } finally { this.submitting.delete(key); }
  }

  private async accept(userId: number, threadId: ThreadRow["id"], input: ChatSendInput): Promise<ChatSendResult> {
    const thread = await this.thread(userId, threadId);
    const prior = await this.repos.turnRuns.webRequest(userId, threadId, input.requestId);
    if (prior) return sendResult(prior);
    const device = workspace(thread);
    if (device) {
      if (!this.input.devices) throw new WebHttpError(409, "Computer connections are unavailable.");
      this.input.devices.connection(userId, device);
    }
    if (input.questionId && !questionsEnabled(this.input.services.config.CODEX_QUESTIONS_ENABLED, !!thread.device_workspace)) {
      throw new WebHttpError(409, "This question is closed.", { "X-Chat-Action-Closed": "1" });
    }
    if (thread.archived) throw new WebHttpError(409, "Fork this archived conversation to continue it.");
    // Replays resolve above, even after the desktop connection and upload tickets expire.
    const claim = await input.claimUploads?.();
    let accepted = false;
    try {
      const result = await this.submit(userId, threadId, input, device, claim);
      accepted = true;
      return result;
    } finally { claim?.release(accepted); }
  }

  private async submit(userId: number, threadId: ThreadRow["id"], input: ChatSendInput, device: ReturnType<typeof workspace>,
    claim?: ComputerUploadClaim) {
    const files = input.files ?? [];
    const computerFiles = claim?.files ?? [];
    if ((device && files.length) || (!device && computerFiles.length)) throw new WebHttpError(400, "Wrong upload destination.");
    const uploads = [...files, ...computerFiles];
    if (!input.text.trim() && !uploads.length) throw new WebHttpError(400, "Write a message or attach a file.");
    if (uploads.length > MAX_CHAT_UPLOAD_FILES) throw new WebHttpError(413, `Upload up to ${MAX_CHAT_UPLOAD_FILES} files.`);
    if (uploads.some(file => !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > this.input.services.config.WEB_FILE_MAX_BYTES)) {
      throw new WebHttpError(413, "Upload exceeds the file size limit.");
    }
    await this.user(userId);
    // A retry frees quota abandoned by an earlier crash before this upload is measured against it.
    if (files.length) await this.input.uploadRecovery?.recover().catch(error => this.input.services.logger.warn("upload recovery failed", { error: String(error) }));
    const budget = files.length ? await new UploadBudget(this.input.services.db.db, this.input.services.config)
      .reserve(userId, files.reduce((sum, file) => sum + file.size, 0)) : undefined;
    const prepared: UploadItem[] = [];
    const cloudFileIds: FileRow["id"][] = [];
    try {
      if (device) for (const file of computerFiles) {
        const row = await recordComputerFile(this.repos.files, userId, threadId, device, file);
        // The ticket's unattached row is also the durable cleanup record. Keep it
        // across failed sends until a retry attaches it or recovery removes it.
        prepared.push({ fileId: row.id, name: row.name, type: row.type, inline: false,
          card: `${chatFileMarker(row.id)} File on the computer: ${row.name} (${row.size} bytes). Use materialize_chat_files for the path.` });
      }
      for (const file of files) {
        await budget!.beforeWrite(file.size);
        const bytes = Buffer.from(await file.arrayBuffer());
        if (bytes.length !== file.size) throw new WebHttpError(400, "Upload size changed.");
        const result = await budget!.prepareFile(file.size, async (repo, own) => {
          const ingested = await ingestFileBytes({ config: this.input.services.config, repo,
            requireMessage: true,
            userId, threadId, name: file.name.replace(/[\x00-\x1f/\\]/g, "_").slice(0, 240) || "attachment",
            mime: file.type, bytes, logger: this.input.services.logger });
          // Recorded in the transaction that creates the file, before anything can interrupt this request.
          await own(ingested.fileId);
          return ingested;
        });
        cloudFileIds.push(result.fileId);
        const stored = await this.repos.files.get(result.fileId);
        if (!stored) throw new Error("Upload record disappeared.");
        await this.input.services.fileResolver.persistFile(stored, bytes);
        // Recovery may have claimed this request's lease and removed its files while bytes were being written.
        await budget!.assertActive();
        await budget!.written(file.size);
        prepared.push({ ...result, name: stored.name });
      }
      const { kind, text, content } = uploadMessage(prepared, input.text);
      // Rebuild native paths only for the bound model input. Keep the stored,
      // searchable text usable as a fallback for clients without this metadata.
      const computerUpload = device && computerFiles.length ? {
        computerUploadScope: computerUploadScope(device, threadId),
        files: content.files.map((item, i) => ({ ...item, uploadSession: computerFiles[i]!.session, size: computerFiles[i]!.size })),
      } : undefined;
      // Acceptance must not outlive the lease that owns these files.
      await budget?.assertActive();
      // Acceptance makes the message immediately runnable. Confirm all desktop
      // writes first, without holding a database transaction across the network.
      await claim?.publish();
      const accepted = await this.conversations.accept({
        userId, threadId, source: { kind: "web", requestId: input.requestId },
        kind, text, content: { ...content, ...computerUpload, webText: input.text.trim(), browserMessageId: input.browserMessageId, questionId: input.questionId, questionAnswers: input.questionAnswers },
        attachments: prepared.map(file => ({ fileId: file.fileId })),
      });
      return sendResult(accepted);
    } catch (error) {
      if (error instanceof QuestionClosedError) throw new WebHttpError(409, error.message, { "X-Chat-Action-Closed": "1" });
      throw error;
    } finally {
      let cleanup: "checking" | "release" | "recover" = "checking";
      try {
        // Failed preparations and losing retries never leave unreferenced upload blobs. A removal that fails
        // stays recorded in the database and is retried by recovery.
        for (const id of cloudFileIds) {
          const deleted = await this.repos.files.deleteFileIfUnattached(id, tx => budget!.queueFileCleanup(tx, id));
          // An attached file belongs to an accepted message and is never removed.
          if (!deleted && await this.repos.files.get(id)) continue;
          // A missing row means recovery already reclaimed the file and may have forgotten its ownership, so any
          // bytes written since need their own durable record before removal can fail.
          const recorded = deleted || await this.recordFileCleanup(budget!, id);
          try {
            // Reclaimed files are fenced, not just deleted, so nothing can publish them afterwards.
            if (deleted) await this.input.services.fileResolver.removeLocalFile(id);
            else await this.input.services.fileResolver.revokeLocalFile(id);
            if (recorded) await budget!.fileCleaned(id);
          } catch (error) {
            if (recorded) this.input.services.logger.warn("upload file removal will be retried", { fileId: id, error: String(error) });
            else {
              this.input.services.logger.error("upload file removal failed and could not be recorded for retry", { fileId: id, error: String(error) });
              cleanup = "recover";
            }
          }
        }
        if (cleanup === "checking") cleanup = "release";
      } finally {
        // Unresolved ownership is left to expire so recovery finishes it, instead of being forgotten.
        if (cleanup === "release") await budget?.release(); else budget?.abandon();
      }
    }
  }

  /** Retries briefly: this is the last chance to keep the removal owed if the file can't be deleted right now. */
  private async recordFileCleanup(budget: { queueFileCleanup(tx: SqlExecutor, fileId: string): Promise<unknown> }, fileId: string): Promise<boolean> {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await budget.queueFileCleanup(this.input.services.db.db, fileId);
        return true;
      } catch (error) {
        this.input.services.logger.warn("could not record upload cleanup", { fileId, attempt, error: String(error) });
        if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 50 * attempt));
      }
    }
    return false;
  }

  async stop(userId: number, threadId: ThreadRow["id"]): Promise<void> {
    await this.conversations.stop(userId, threadId);
  }

  async fork(userId: number, threadId: ThreadRow["id"], messageId?: number): Promise<ChatThread> {
    const created = await this.conversations.fork({ userId, threadId, messageId, origin: "web",
      link: telegramConversationLink(this.input.api, this.input.services.logger) });
    const reads = (await this.repos.threadReads.states(userId, [created.id])).get(created.id);
    return { ...threadView(created, await this.input.repository.chatDevice(created)), unread: reads?.unread ?? false, lastMessageId: reads?.lastMessageId ?? null };
  }

  async compact(userId: number, threadId: ThreadRow["id"]): Promise<{ messageId: number }> {
    const run = await this.conversations.compact(userId, threadId);
    return { messageId: run.messageId };
  }

  settings(userId: number): Promise<ChatSettings> { return this.conversations.settings(userId); }
  updateSettings(userId: number, patch: ChatSettingsPatch): Promise<ChatSettings> {
    return this.conversations.updateSettings(userId, patch);
  }

  async memories(userId: number, offset: number) { await this.user(userId); return this.input.repository.memories(userId, offset); }
  async deleteMemory(userId: number, memoryId: number): Promise<void> {
    await this.user(userId);
    if (!await deleteUserMemory(this.input.services.db.db, userId, memoryId)) throw new WebNotFound();
  }
  async usage(userId: number, days: number, signal?: AbortSignal) { await this.user(userId); return this.input.repository.usageReport({ userId, days }, signal); }
}

function threadView(thread: ThreadRow, device: ChatThread["device"]): ChatThread {
  return { id: thread.id, device, userId: thread.user_id, title: thread.title, archived: Boolean(thread.archived),
    parentThreadId: thread.parent_thread_id, forkPointMessageId: thread.fork_point_message_id,
    lastActivity: thread.created_at, activity: null, origin: thread.origin, topicId: thread.topic_id,
    unread: false, lastMessageId: null };
}

function sendResult(accepted: AcceptedTurnRun): ChatSendResult {
  return { turnId: accepted.turnRun.id, messageId: accepted.userMessage.id, queued: accepted.queuedBehind };
}

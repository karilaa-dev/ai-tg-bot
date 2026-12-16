import { sha256Hex } from "../files/hash.js";

import type { Api } from "grammy";
import type { AppConfig } from "../config.js";
import type { AppDatabase } from "../db/index.js";
import type { Repos } from "../db/repos/index.js";
import type { FileRow, ThreadRow, UserRow } from "../db/types.js";
import { loadThreadSessionContext } from "../ai/prompt.js";
import type { ToolBuildInput } from "../ai/tools/types.js";
import type { CreatedFileAttachment } from "../files/types.js";
import type { Logger } from "../logger.js";
import { detectImageMediaType, imageMediaTypeFromName } from "../files/mediaType.js";
import type { ResolvedChatFile } from "../files/source.js";
import type { CommandRuntime } from "../sandbox/types.js";
import { threadVisibilityScope, type ThreadScope } from "../memory/retrieval.js";
import { BrowserUseRuntimeManager } from "../browserUse/runtime.js";
import { OutgoingFiles } from "../files/outgoingFiles.js";
import { OfficeValidation } from "../office/validation.js";
import type { FileResolver } from "../files/resolver.js";
import { raceWithAbort } from "../files/cancel.js";

interface TurnTransport {
  fileResolver?: FileResolver;
  api: Api;
  chatId: number;
  messageThreadId?: number;
  resolveFile(file: FileRow, signal?: AbortSignal): Promise<ResolvedChatFile>;
  currentFileIds?: string[];
  userMessageId?: number;
}

export class ThreadBridge {
  modelCycle = 0;
  user: UserRow;
  thread: ThreadRow;
  origin: ThreadRow["origin"];
  readonly config: AppConfig;
  readonly db: AppDatabase;
  readonly repos: Repos;
  readonly logger: Logger;
  readonly commandRuntime?: CommandRuntime;
  get activeMessageId(): number | undefined { return this.turn?.transport.userMessageId; }
  outgoingFiles: OutgoingFiles;
  readonly officeValidation: OfficeValidation;
  get attachments(): CreatedFileAttachment[] { return this.outgoingFiles.ready; }
  get outgoingBuffers() { return this.outgoingFiles.buffers; }
  private turn?: {
    transport: TurnTransport;
    visibility: ThreadScope;
    sessionContext: Awaited<ReturnType<typeof loadThreadSessionContext>>;
    fileCache: Map<string, ResolvedChatFile>;
  };
  private readonly browserRuntime?: BrowserUseRuntimeManager;
  responseDraft: NonNullable<ToolBuildInput["responseDraft"]> = { text: "" };

  constructor(input: {
    config: AppConfig;
    db: AppDatabase;
    repos: Repos;
    logger: Logger;
    commandRuntime?: CommandRuntime;
    user: UserRow;
    thread: ThreadRow;
    origin?: ThreadRow["origin"];
    browserRuntime?: BrowserUseRuntimeManager;
  }) {
    this.user = input.user;
    this.thread = input.thread;
    this.origin = input.origin ?? input.thread.origin;
    this.config = input.config;
    this.db = input.db;
    this.repos = input.repos;
    this.logger = input.logger;
    this.commandRuntime = input.commandRuntime;
    this.browserRuntime = input.browserRuntime;
    this.officeValidation = new OfficeValidation({
      runtime: this.commandRuntime, config: this.config, userId: this.user.tg_id, threadId: this.thread.id,
      modelCycle: () => this.modelCycle,
    });
    this.outgoingFiles = this.createOutgoingFiles();
  }

  private createOutgoingFiles(): OutgoingFiles {
    return new OutgoingFiles({
      config: this.config, repos: this.repos, user: this.user, thread: this.thread,
      commandRuntime: this.commandRuntime, logger: this.logger,
      officeValidation: this.officeValidation,
      fileResolver: this.turn?.transport.fileResolver,
    });
  }

  async beginTurn(input: TurnTransport): Promise<void> {
    if (this.turn) await this.endTurn();
    const currentUser = await this.repos.users.get(this.user.tg_id);
    if (currentUser) this.user = { ...this.user, lang: currentUser.lang, memory_enabled: currentUser.memory_enabled };
    this.officeValidation.clear();
    const visibility = await threadVisibilityScope(this.repos, this.thread, input.userMessageId);
    visibility.fileIds = [...new Set([...visibility.fileIds, ...(input.currentFileIds ?? [])])];
    const fileIds = await this.repos.files.listRecoverableIds(visibility.fileIds);
    const sessionContext = await loadThreadSessionContext({
      repos: this.repos,
      user: this.user,
      thread: this.thread,
      maxMessageId: input.userMessageId,
      fileIds,
      messageScopes: visibility.messageScopes,
    });
    await this.browserRuntime?.beginTurn(this.user.tg_id, this.thread.id);
    this.turn = { transport: input, visibility, sessionContext, fileCache: new Map() };
    this.outgoingFiles = this.createOutgoingFiles();
    this.responseDraft = { text: "" };
  }

  /** A correction can change both file visibility and the reply surface. */
  async applySteering(messageId: number, origin: ThreadRow["origin"], reset = true): Promise<void> {
    const turn = this.turn;
    if (!turn) throw new Error("Steering requires an active turn.");
    turn.transport.userMessageId = messageId;
    turn.visibility = await threadVisibilityScope(this.repos, this.thread, messageId);
    this.origin = origin;
    if (!reset) return;
    this.responseDraft = { text: "" };
    await this.outgoingFiles.dispose();
    this.outgoingFiles = this.createOutgoingFiles();
  }

  async releaseCommandActivity(): Promise<void> {
    await this.officeValidation.dispose().catch(error => {
      this.logger.warn("Office preview cleanup failed", { threadId: this.thread.id, error: String(error) });
    });
  }

  async endTurn(): Promise<void> {
    await this.releaseCommandActivity();
    const wasActive = this.turn !== undefined;
    this.turn = undefined;
    this.responseDraft.text = "";
    await this.outgoingFiles?.dispose();
    if (wasActive) await this.browserRuntime?.endTurn(this.user.tg_id, this.thread.id);
  }

  currentTurnSessionContext(): string | undefined {
    return this.turn?.sessionContext.text;
  }

  currentTurnVideos() {
    return this.turn?.sessionContext.videos ?? [];
  }

  buildInput(imageGeneration?: ToolBuildInput["imageGeneration"]): ToolBuildInput {
    return {
      imageGeneration,
      config: this.config,
      db: this.db,
      repos: this.repos,
      user: this.user,
      thread: this.thread,
      origin: this.origin,
      maxMessageId: this.activeMessageId,
      currentScope: () => this.currentScope(),
      outgoingFiles: this.outgoingFiles,
      officeValidation: this.officeValidation,
      responseDraft: this.responseDraft,
      logger: this.logger,
      commandRuntime: this.commandRuntime,
      browserRuntime: this.browserRuntime?.forThread(this.user.tg_id, this.thread.id),
      resolveFile: (file, signal) => this.resolveFile(file, signal),
    };
  }

  async currentScope(): Promise<ThreadScope> {
    const scope = this.turn?.visibility ?? await threadVisibilityScope(this.repos, this.thread, this.activeMessageId);
    // Visibility is fixed at acceptance; source recoverability is checked live.
    const fileIds = await this.repos.files.listRecoverableIds(scope.fileIds);
    return { ...scope, fileIds: [...new Set([...fileIds, ...this.attachments.map((file) => file.fileId)])] };
  }

  async resolveFile(file: FileRow, signal?: AbortSignal): Promise<ResolvedChatFile> {
    signal?.throwIfAborted();
    const turn = this.turn;
    const cached = turn?.fileCache.get(file.id);
    if (cached && (!file.content_sha256 || cached.contentSha256 === file.content_sha256)) return cached;
    const currentAttachment = this.attachments.find((attachment) => attachment.fileId === file.id);
    const currentBytes = currentAttachment?.data ?? (currentAttachment ? await this.outgoingBuffers.readSpool(currentAttachment, signal) : undefined);
    if (currentAttachment && currentBytes) {
      const bytes = currentBytes;
      const resolved: ResolvedChatFile = {
        bytes,
        mimeType: currentAttachment.mimeType ?? file.mime_type,
        size: bytes.length,
        contentSha256: file.content_sha256 ?? sha256Hex(bytes),
        source: {
          transport: "memory",
          connectionKey: "current-turn",
          remoteKey: file.id,
          locator: {},
          mimeType: currentAttachment.mimeType ?? file.mime_type,
        },
      };
      return resolved;
    }
    if (!turn) throw new Error(`File #${file.id} has no active chat transport resolver.`);
    const loaded = await raceWithAbort(turn.transport.resolveFile(file, signal), signal);
    signal?.throwIfAborted();
    if (this.turn !== turn) throw new DOMException("File load outlived its turn", "AbortError");
    const resolved: ResolvedChatFile = {
      ...loaded,
      mimeType: file.type === "image"
        ? detectImageMediaType(loaded.bytes) ?? loaded.mimeType ?? imageMediaTypeFromName(file.name) ?? "image/jpeg"
        : loaded.mimeType,
    };
    turn.fileCache.set(file.id, resolved);
    return resolved;
  }

}

import { sha256Hex } from "../files/hash.js";

import type { Api } from "grammy";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { ModelRegistry, type InlineExtension } from "@earendil-works/pi-coding-agent";
import type { AppConfig, availableWebTools } from "../config.js";
import type { AppDatabase } from "../db/index.js";
import type { Repos } from "../db/repos/index.js";
import type { FileRow, ThreadRow, UserRow } from "../db/types.js";
import { renderSystemPrompt, renderThreadSessionContext } from "../ai/prompt.js";
import type { ToolBuildInput } from "../ai/tools/types.js";
import type { CreatedFileAttachment } from "../files/types.js";
import type { Logger } from "../logger.js";
import { detectImageMediaType, imageMediaTypeFromName, isVideoFile } from "../files/mediaType.js";
import { type ChatImageBridge } from "./imageExtension.js";
import { type PiProviderRouter } from "./provider.js";
import { type PiToolBridge } from "./toolAdapter.js";
import type { ResolvedChatFile } from "../files/source.js";
import type { CommandRuntime, PublishedWebsite, SandboxActivityLease } from "../sandbox/types.js";
import { chatFileIdsFromText } from "../files/contextMarker.js";
import { threadChainScope, threadVisibilityScope, type ThreadScope } from "../memory/retrieval.js";
import { refreshExtractedFileBytes } from "../files/ingest.js";
import { BrowserUseRuntimeManager } from "../browserUse/runtime.js";
import { type TurnPromptContextSource } from "./turnContext.js";
import { TurnBudget, type TurnBudgetSource } from "./turnBudget.js";
import { OutgoingFiles } from "../files/outgoingFiles.js";
import { OfficeValidation } from "../office/validation.js";
import { officeFormat, officeImportTarget } from "../office/formats.js";
import { searchCodexWeb } from "./codexWebSearch.js";
import { inspectCodexMedia } from "./media.js";
import type { FileResolver } from "../files/resolver.js";
import { raceWithAbort } from "../files/cancel.js";

interface PiTurnTransport {
  fileResolver?: FileResolver;
  api: Api;
  chatId: number;
  messageThreadId?: number;
  resolveFile(file: FileRow, signal?: AbortSignal): Promise<ResolvedChatFile>;
  currentFileIds?: string[];
  userMessageId?: number;
}

export class ThreadBridge implements PiToolBridge, ChatImageBridge, TurnPromptContextSource, TurnBudgetSource {
  user: UserRow;
  thread: ThreadRow;
  readonly config: AppConfig;
  readonly db: AppDatabase;
  readonly repos: Repos;
  readonly logger: Logger;
  readonly commandRuntime?: CommandRuntime;
  readonly modelRegistry: ModelRegistry;
  readonly providerRouter: PiProviderRouter;
  readonly webTools?: ReturnType<typeof availableWebTools>;
  publishedWebsites: PublishedWebsite[] = [];
  get activeMessageId(): number | undefined { return this.turn?.transport.userMessageId; }
  outgoingFiles: OutgoingFiles;
  readonly officeValidation: OfficeValidation;
  get attachments(): CreatedFileAttachment[] { return this.outgoingFiles.ready; }
  get outgoingBuffers() { return this.outgoingFiles.buffers; }
  private turn?: {
    transport: PiTurnTransport;
    visibility: ThreadScope;
    systemPrompt: string;
    sessionContext: string;
    fileCache: Map<string, ResolvedChatFile>;
  };
  private readonly contextFileIds = new Set<string>();
  private readonly durableContextFileIds = new Set<string>();
  private commandActivity:
    | { phase: "idle" }
    | { phase: "held"; lease: SandboxActivityLease }
    | { phase: "releasing"; done: Promise<void> } = { phase: "idle" };
  private readonly browserRuntime?: BrowserUseRuntimeManager;
  private turnBudget?: TurnBudget;
  private responseDraft = { text: "" };

  constructor(input: {
    config: AppConfig;
    db: AppDatabase;
    repos: Repos;
    logger: Logger;
    commandRuntime?: CommandRuntime;
    user: UserRow;
    thread: ThreadRow;
    modelRegistry: ModelRegistry;
    providerRouter: PiProviderRouter;
    webTools?: ReturnType<typeof availableWebTools>;
    browserRuntime?: BrowserUseRuntimeManager;
  }) {
    this.user = input.user;
    this.thread = input.thread;
    this.config = input.config;
    this.db = input.db;
    this.repos = input.repos;
    this.logger = input.logger;
    this.commandRuntime = input.commandRuntime;
    this.modelRegistry = input.modelRegistry;
    this.providerRouter = input.providerRouter;
    this.webTools = input.webTools;
    this.browserRuntime = input.browserRuntime;
    this.officeValidation = new OfficeValidation({
      runtime: this.commandRuntime, config: this.config, userId: this.user.tg_id, threadId: this.thread.id,
      modelCycle: () => this.turnBudget?.snapshot().modelCycles,
    });
    this.outgoingFiles = this.createOutgoingFiles();
  }

  private createOutgoingFiles(): OutgoingFiles {
    return new OutgoingFiles({
      config: this.config, repos: this.repos, user: this.user, thread: this.thread,
      commandRuntime: this.commandRuntime, logger: this.logger,
      officeValidation: this.officeValidation,
      fileResolver: this.turn?.transport.fileResolver,
      selectContextFiles: (ids) => this.selectContextFiles(ids),
    });
  }

  async beginTurn(input: PiTurnTransport): Promise<void> {
    if (this.turn) await this.endTurn();
    const currentUser = await this.repos.users.get(this.user.tg_id);
    if (currentUser) this.user = { ...this.user, memory_enabled: currentUser.memory_enabled };
    this.commandActivity = { phase: "idle" };
    this.officeValidation.clear();
    const visibility = await threadVisibilityScope(this.repos, this.thread, input.userMessageId);
    visibility.fileIds = [...new Set([...visibility.fileIds, ...(input.currentFileIds ?? [])])];
    const fileIds = await this.repos.files.listRecoverableIds(visibility.fileIds);
    const [turnSystemPrompt, turnSessionContext] = await Promise.all([
      renderSystemPrompt({ user: this.user, thread: this.thread, config: this.config, webTools: this.webTools }),
      renderThreadSessionContext({
        repos: this.repos,
        user: this.user,
        thread: this.thread,
        maxMessageId: input.userMessageId,
        fileIds,
        messageScopes: visibility.messageScopes,
      }),
    ]);
    await this.browserRuntime?.beginTurn(this.user.tg_id, this.thread.id);
    this.turn = { transport: input, visibility, systemPrompt: turnSystemPrompt, sessionContext: turnSessionContext, fileCache: new Map() };
    this.outgoingFiles = this.createOutgoingFiles();
    this.publishedWebsites = [];
    this.responseDraft = { text: "" };
    this.turnBudget = new TurnBudget({
      maxModelCycles: this.config.PI_MAX_MODEL_CYCLES,
      maxToolCalls: this.config.PI_MAX_TOOL_CALLS,
      maxConsecutiveToolFailures: this.config.PI_MAX_CONSECUTIVE_TOOL_FAILURES,
      maxIdenticalToolFailures: this.config.PI_MAX_IDENTICAL_TOOL_FAILURES,
    });
    this.contextFileIds.clear();
    this.durableContextFileIds.clear();
    for (const fileId of input.currentFileIds ?? []) this.contextFileIds.add(fileId);
  }

  /** Advance the input cutoff without resetting the sandbox, tools or loop budget. */
  async applySteering(messageIds: number[]): Promise<void> {
    const turn = this.turn;
    const latest = messageIds.at(-1);
    if (!turn || latest === undefined) throw new Error("Steering requires an active turn and a user message.");
    const [visibility, files] = await Promise.all([
      threadVisibilityScope(this.repos, this.thread, latest),
      this.repos.files.listForMessages(messageIds),
    ]);
    turn.transport.userMessageId = latest;
    turn.visibility = visibility;
    this.selectContextFiles(files.map(file => file.id));

    // A previous finish_response may already have prepared a complete answer.
    // Keep workspace files, but require fresh delivery choices after a correction.
    this.responseDraft.text = "";
    for (const file of this.outgoingFiles.items) this.contextFileIds.delete(file.fileId);
    await this.outgoingFiles.dispose();
    this.outgoingFiles = this.createOutgoingFiles();
  }

  holdCommandActivity(): void {
    if (this.commandActivity.phase !== "idle" || !this.commandRuntime?.acquireActivityLease) return;
    const lease = this.commandRuntime.acquireActivityLease(this.user.tg_id, this.thread.id);
    this.commandActivity = { phase: "held", lease };
  }

  async releaseCommandActivity(): Promise<void> {
    const activity = this.commandActivity;
    if (activity.phase === "releasing") return activity.done;
    const done = this.officeValidation.dispose().catch(error => {
      this.logger?.warn("Office preview cleanup failed", {threadId: this.thread.id, error: String(error)});
    }).then(() => activity.phase === "held" ? activity.lease.release() : undefined);
    this.commandActivity = { phase: "releasing", done };
    await done;
  }

  async endTurn(): Promise<void> {
    await this.releaseCommandActivity();
    const wasActive = this.turn !== undefined;
    this.turn = undefined;
    this.contextFileIds.clear();
    this.durableContextFileIds.clear();
    this.responseDraft.text = "";
    await this.outgoingFiles?.dispose();
    if (wasActive) await this.browserRuntime?.endTurn(this.user.tg_id, this.thread.id);
  }

  currentTurnSystemPrompt(): string | undefined {
    return this.turn?.systemPrompt;
  }

  currentTurnSessionContext(): string | undefined {
    return this.turn?.sessionContext;
  }

  currentTurnBudget(): TurnBudget | undefined {
    return this.turnBudget;
  }

  buildInput(): ToolBuildInput {
    return {
      config: this.config,
      db: this.db,
      repos: this.repos,
      user: this.user,
      thread: this.thread,
      maxMessageId: this.activeMessageId,
      currentScope: () => this.currentScope(),
      outgoingFiles: this.outgoingFiles,
      officeValidation: this.officeValidation,
      responseDraft: this.responseDraft,
      logger: this.logger,
      commandRuntime: this.commandRuntime,
      inspectCodexMedia: this.providerRouter.codexConfigured("main")
        ? (media, signal) => inspectCodexMedia(this, media, signal) : undefined,
      codexWebSearch: this.providerRouter.codexConfigured("helper")
        ? (query, maxResults, signal) => searchCodexWeb(this, query, maxResults, signal) : undefined,
      browserRuntime: this.browserRuntime?.forThread(this.user.tg_id, this.thread.id),
      resolveFile: (file, signal) => this.resolveFile(file, signal),
      selectContextFiles: (fileIds) => this.selectContextFiles(fileIds),
      selectDurableContextFiles: (fileIds) => this.selectDurableContextFiles(fileIds),
      publishedWebsites: this.publishedWebsites,
      registerPublishedWebsite: (website) => {
        if (!this.publishedWebsites.some((existing) => existing.url === website.url)) {
          this.publishedWebsites.push(website);
        }
      },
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

  async resolveImage(file: FileRow, signal?: AbortSignal): Promise<{ bytes: Buffer; mimeType: string }> {
    const resolved = await this.resolveFile(file, signal);
    return { bytes: resolved.bytes, mimeType: resolved.mimeType ?? "image/jpeg" };
  }

  selectContextFiles(fileIds: string[]): void {
    for (const fileId of fileIds) this.contextFileIds.add(fileId);
  }

  selectDurableContextFiles(fileIds: string[]): void {
    for (const fileId of fileIds) {
      this.contextFileIds.add(fileId);
      this.durableContextFileIds.add(fileId);
    }
  }

  selectedContextFileIds(): ReadonlySet<string> {
    return this.contextFileIds;
  }

  selectedDurableContextFileIds(): ReadonlySet<string> {
    return this.durableContextFileIds;
  }
}

export function createChatFileContextExtension(bridge: ThreadBridge): InlineExtension {
  return {
    name: "chat-file-context",
    factory: (pi) => {
      pi.on("context_with_system", async (event, ctx) => {
        if (ctx.signal?.aborted || !bridge.selectedContextFileIds().size) return;
        const messages = event.messages.map((message) => cloneMessage(message));
        const scope = bridge.currentScope
          ? await bridge.currentScope()
          : await threadChainScope(bridge.repos, bridge.thread, bridge.activeMessageId);
        const allowedIds = new Set([
          ...scope.fileIds,
          ...bridge.attachments.map((attachment) => attachment.fileId),
        ]);
        let changed = false;
        const injectedIds = new Set<string>();
        for (let index = messages.length - 1; index >= 0; index -= 1) {
          const message = messages[index];
          if (!message || (message.role !== "user" && message.role !== "toolResult")) continue;
          const textParts = messageTextParts(message);
          const fileIds = [...new Set(textParts.flatMap((part) => chatFileIdsFromText(part.text)))]
            .filter((id) => allowedIds.has(id)
              && bridge.selectedContextFileIds().has(id)
              && !injectedIds.has(id));
          if (!fileIds.length) continue;
          const rows = await bridge.repos.files.listByIds(fileIds, scope.messageScopes);
          const byId = new Map(rows.map((file) => [file.id, file]));
          const additions: Array<TextContent | ImageContent> = [];
          for (const fileId of fileIds) {
            if (ctx.signal?.aborted) return;
            let file = byId.get(fileId);
            if (!file) continue;
            if (file.type === "audio") {
              injectedIds.add(file.id);
              additions.push({
                type: "text",
                text: `\n\n[Audio attachment #${file.id}. Reuse the transcript if supplied. For missing words use transcribe_audio with transcript_id and next offset or file_id: "${file.id}". For sound use inspect_media.]`,
              });
              continue;
            }
            if (file.type === "other" && isVideoFile(file.name, file.mime_type)) {
              injectedIds.add(file.id);
              additions.push({ type: "text", text: `\n\n[Video attachment #${file.id}. Use video_view with this file_id only if needed. Request audio explicitly for sound.]` });
              continue;
            }
            if (file.type === "pdf" || file.type === "docx" || file.extraction_status === "source_only") {
              injectedIds.add(file.id);
              additions.push(sandboxDocumentContext(file));
              continue;
            }
            if (file.is_inline && file.content_md && containsInlineAttachment(textParts, file.id)) {
              injectedIds.add(file.id);
              continue;
            }
            if (file.type !== "image"
              && file.type !== "other"
              && file.extraction_status === "ready"
              && bridge.selectedDurableContextFileIds().has(file.id)) {
              injectedIds.add(file.id);
              additions.push(durableDocumentContext(file));
              continue;
            }
            try {
              injectedIds.add(fileId);
              const resolved = await bridge.resolveFile(file, ctx.signal);
              const contentChanged = Boolean(resolved.contentSha256
                && file.content_sha256 !== resolved.contentSha256);
              const needsExtractionRetry = file.type !== "image"
                && file.extraction_status !== "ready";
              if (contentChanged || needsExtractionRetry) {
                bridge.logger.warn(contentChanged ? "chat file content hash changed" : "chat file extraction retrying", {
                  fileId: file.id,
                  threadId: bridge.thread.id,
                  extractionStatus: file.extraction_status,
                });
                try {
                  file = await refreshExtractedFileBytes({
                    config: bridge.config,
                    repo: bridge.repos.files,
                    file,
                    bytes: resolved.bytes,
                    mime: resolved.mimeType,
                    logger: bridge.logger,
                  });
                } catch (error) {
                  bridge.logger.warn("chat file extracted content refresh failed", {
                    fileId: file.id,
                    threadId: bridge.thread.id,
                    error: String(error),
                  });
                  additions.push({
                    type: "text",
                    text: `\n\n[Attachment #${file.id} could not be refreshed from its chat source.]`,
                  });
                  continue;
                }
              }
              if (file.type === "image") {
                additions.push({
                  type: "image",
                  data: resolved.bytes.toString("base64"),
                  mimeType: resolved.mimeType ?? "image/jpeg",
                });
              } else {
                additions.push(durableDocumentContext(file));
              }
            } catch (error) {
              if (ctx.signal?.aborted) return;
              bridge.logger.warn("chat file context materialization failed", {
                fileId: file.id,
                threadId: bridge.thread.id,
                error: String(error),
              });
              additions.push(file.type !== "image" && file.extraction_status === "ready"
                ? durableDocumentContext(file)
                : { type: "text", text: `\n\n[Attachment #${file.id} is currently unavailable from its chat source.]` });
            }
          }
          if (!additions.length) continue;
          messages[index] = appendMessageContent(message, additions);
          changed = true;
        }
        return changed ? { messages } : undefined;
      });
    },
  };
}

function durableDocumentContext(file: FileRow): TextContent {
  if (file.extraction_status === "source_only") return sandboxDocumentContext(file);
  if (file.is_inline && file.content_md) {
    return { type: "text", text: `\n\n<attachment id="${file.id}" name="${file.name}">\n${file.content_md}\n</attachment>` };
  }
  return {
    type: "text",
    text: `\n\n[Indexed attachment #${file.id}. Find matches with search_in_file and verify the relevant passages with read_file_section. Metadata: ${JSON.stringify({ name: file.name, summary: file.summary })}]`,
  };
}

function sandboxDocumentContext(file: FileRow): TextContent {
  const format = officeFormat(file.name, file.mime_type);
  const target = officeImportTarget(file.name);
  const next = format
    ? `Read the ${format === ".docx" ? "docx-cli" : format === ".pptx" ? "pptx-edit" : "xlsx"} skill. Use inspect_office_file with this file_id for structure and text, or materialize_chat_files for the original.`
    : target
    ? `Read sandbox-files, call materialize_chat_files, then use office-files import <path> converted${target} for an editable copy. Compare it with the original.`
    : file.type === "pdf"
    ? "Call materialize_chat_files and classify with pdf-inspector. Verify scanned pages and layout with render_pdf_pages."
    : file.type === "docx"
    ? "Call materialize_chat_files, read the docx-cli skill, and inspect it with docx."
    : "Call materialize_chat_files, then inspect the original file with suitable sandbox commands.";
  const fallback = file.extraction_status === "ready"
    ? " If the original source cannot be restored, use search_in_file/read_file_section as a legacy extracted-text fallback."
    : "";
  return {
    type: "text",
    text: `\n\n[Sandbox attachment #${file.id}. ${next}${fallback} Filename: ${JSON.stringify(file.name)}]`,
  };
}

function containsInlineAttachment(parts: TextContent[], fileId: string): boolean {
  return parts.some((part) => part.text.includes(`<attachment id="${fileId}"`));
}

function messageTextParts(message: AgentMessage): TextContent[] {
  if (message.role === "user") {
    return typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content.filter((part): part is TextContent => part.type === "text");
  }
  if (message.role === "toolResult") return message.content.filter((part): part is TextContent => part.type === "text");
  return [];
}

function appendMessageContent(
  message: AgentMessage,
  additions: Array<TextContent | ImageContent>,
): AgentMessage {
  if (message.role === "user") {
    const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
    return { ...message, content: [...content, ...additions] };
  }
  if (message.role === "toolResult") return { ...message, content: [...message.content, ...additions] };
  return message;
}

function cloneMessage(message: AgentMessage): AgentMessage {
  if (message.role === "user") {
    return {
      ...message,
      content: typeof message.content === "string" ? message.content : [...message.content],
    };
  }
  if (message.role === "toolResult") return { ...message, content: [...message.content] };
  return { ...message };
}

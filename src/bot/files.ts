import type { FileRow } from "../db/types.js";
import { isAbortError, raceWithAbort, throwIfAborted } from "../files/cancel.js";
import { sha256Hex } from "../files/hash.js";
import { cardForFile, classifyFile, ingestFileBytes, type AcceptedFileType, type FileIngestProgress } from "../files/ingest.js";
import { audioFormat, detectAudioType, EmptyTranscriptError, TranscriptionHttpError, transcribeAudio } from "../audio/transcription.js";
import { boundTranscript } from "../audio/transcripts.js";
import { chatFileMarker } from "../files/contextMarker.js";
import { FileTooLargeError, TG_DOWNLOAD_MAX_BYTES } from "../files/limits.js";
import { detectImageMediaType } from "../files/mediaType.js";
import { telegramFileSource } from "../files/telegramSource.js";
import { escapeHtml } from "../util/text.js";
import { cancelMediaGroup, enqueueMediaGroup, holdPendingMediaGroup, isMediaGroupCancelled } from "./batching.js";
import type { BotContext } from "./context.js";
import { ctxLogMeta } from "./logging.js";
import { replyWithThreadFallback, threadExtra } from "./replies.js";
import { handleUserText } from "./turns.js";

interface TelegramFileInput {
  fileId: string;
  fileUniqueId?: string | null;
  name: string;
  mime?: string;
  caption?: string;
  type: AcceptedFileType;
  mediaKind: "document" | "photo" | "voice" | "audio";
  size?: number;
  mediaGroupId?: string;
  telegramRefs?: Array<{
    fileId: string;
    fileUniqueId?: string | null;
    width?: number | null;
    height?: number | null;
    size?: number | null;
    primary: boolean;
  }>;
}

interface PreparedTelegramFile {
  fileId: FileRow["id"];
  card: string;
  inline: boolean;
  type: AcceptedFileType;
}

export async function stopActiveFileProcessing(ctx: BotContext, quiet = false): Promise<boolean> {
  const key = activeFileJobKey(ctx);
  const job = key ? ctx.services.routerState.activeFileJobs.get(key) : undefined;
  if (!job) {
    ctx.services.logger.info("file stop requested with no active job", ctxLogMeta(ctx));
    if (!quiet) await replyWithThreadFallback(ctx, ctx.t("stop-none"), threadExtra(ctx.thread));
    return false;
  }
  ctx.services.logger.info("file stop requested", ctxLogMeta(ctx));
  if (!job.controller.signal.aborted) {
    job.cancel();
    await job.status.updateKey("file-processing-stopping");
  }
  return true;
}

function activeFileJobKey(ctx: BotContext): string | undefined {
  return ctx.thread?.id;
}

export class FileProcessingStatus {
  private message: { phase: "absent" } | { phase: "visible"; id: number; text: string } = { phase: "absent" };
  // /stop bypasses topic sequencing and can arrive during the first send or an edit.
  private pending = Promise.resolve();

  constructor(
    private readonly ctx: BotContext,
    private readonly name: string,
  ) {}

  updateIngestStage(progress: FileIngestProgress): Promise<void> {
    if (progress.stage === "extracting") return this.updateKey("file-processing-extracting");
    return this.updateKey("file-processing-indexing", { percent: indexingPercent(progress) });
  }

  async updateKey(key: string, params: Record<string, string | number> = {}): Promise<void> {
    await this.updateText(this.ctx.t(key, { name: escapeHtml(this.name), ...params }));
  }

  clear(): Promise<void> {
    return this.enqueue(async () => {
      if (this.message.phase === "absent" || !this.ctx.chat) return;
      try {
        await this.ctx.api.deleteMessage(this.ctx.chat.id, this.message.id);
        this.message = { phase: "absent" };
      } catch (err) {
        this.ctx.services.logger.warn("failed to delete file status message", { err: String(err), name: this.name });
      }
    });
  }

  updateText(text: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.message.phase === "absent") {
        if (!text) return;
        try {
          const sent = await replyWithThreadFallback(this.ctx, text, {
            ...threadExtra(this.ctx.thread),
            parse_mode: "HTML",
          });
          this.message = { phase: "visible", id: sent.message_id, text };
        } catch (err) {
          this.ctx.services.logger.warn("failed to send file status message", { err: String(err), name: this.name });
        }
        return;
      }
      if (this.message.text === text || !this.ctx.chat) return;
      try {
        await this.ctx.api.editMessageText(this.ctx.chat.id, this.message.id, text, { parse_mode: "HTML" });
        this.message = { ...this.message, text };
      } catch (err) {
        this.ctx.services.logger.warn("failed to edit file status message", { err: String(err), name: this.name });
      }
    });
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    this.pending = this.pending.then(operation, operation);
    return this.pending;
  }
}

function indexingPercent(progress: Extract<FileIngestProgress, { stage: "indexing" }>): number {
  if (progress.total <= 0) return 100;
  const completed = Math.max(0, Math.min(progress.completed, progress.total));
  return Math.floor((completed / progress.total) * 100);
}

type IngestOutcome = "reused-cached" | "reused-hash" | "ingested";

type IngestTelegramResult =
  | { outcome: IngestOutcome; prepared: PreparedTelegramFile }
  | "too-big"
  | undefined;

async function ingestTelegramFile(
  ctx: BotContext,
  input: TelegramFileInput,
  opts: {
    signal: AbortSignal | undefined;
    status?: FileProcessingStatus;
    logLabel: "file" | "image";
    bytes?: Buffer;
  },
): Promise<IngestTelegramResult> {
  if (!ctx.user || !ctx.thread || !ctx.chat) return undefined;
  const { signal, status, logLabel } = opts;
  const withType = logLabel === "file";
  const source = telegramFileSource({ fileId: input.fileId, fileUniqueId: input.fileUniqueId, mimeType: input.mime });
  const cached = await ctx.services.repos.files.findBySource(source);
  if (cached) {
    ctx.services.logger.debug(withType ? "telegram file cache hit by unique id" : "image cache hit by unique id", ctxLogMeta(ctx, {
      fileId: cached.id,
      name: input.name,
      ...(withType ? { type: cached.type } : {}),
    }));
  }
  const reused = cached && isCompatibleStoredFile(cached, input)
    ? await prepareCachedTelegramFile(ctx, input, cached, signal, opts.bytes)
    : undefined;
  if (reused) return { outcome: "reused-cached", prepared: reused };

  if ((input.size ?? 0) > TG_DOWNLOAD_MAX_BYTES) throw new FileTooLargeError();

  if (!opts.bytes) await status?.updateKey("file-processing-downloading");
  ctx.services.logger.debug(withType ? "telegram file download starting" : "telegram image download starting", ctxLogMeta(ctx, {
    name: input.name,
    ...(withType ? { type: input.type } : {}),
  }));
  const bytes = opts.bytes ?? (await ctx.services.fileResolver.resolveSource(source, signal)).bytes;
  throwIfAborted(signal);
  ctx.services.logger.debug(withType ? "telegram file download complete" : "telegram image download complete", ctxLogMeta(ctx, {
    name: input.name,
    ...(withType ? { type: input.type } : {}),
    bytes: bytes.length,
  }));
  if ((input.size ?? bytes.length) > TG_DOWNLOAD_MAX_BYTES || bytes.length > TG_DOWNLOAD_MAX_BYTES) {
    ctx.services.logger.warn(withType ? "downloaded file rejected; too large" : "downloaded image rejected; too large", ctxLogMeta(ctx, {
      name: input.name,
      ...(withType ? { type: input.type } : {}),
      bytes: bytes.length,
    }));
    if (status) await status.updateText(ctx.t("file-too-big"));
    else await replyWithThreadFallback(ctx, ctx.t("file-too-big"), threadExtra(ctx.thread));
    return "too-big";
  }
  input = { ...input, type: classifyFile(input.name, input.mime, bytes) };
  const contentSha256 = sha256Hex(bytes);
  const cachedByHash = await ctx.services.repos.files.findByContentHash(contentSha256, {
    type: input.type,
    size: bytes.length,
  });
  if (cachedByHash) {
    ctx.services.logger.debug(withType ? "file cache hit by content hash" : "image cache hit by content hash", ctxLogMeta(ctx, {
      fileId: cachedByHash.id,
      name: input.name,
      ...(withType ? { type: cachedByHash.type } : {}),
    }));
    const hashReused = await prepareCachedTelegramFile(ctx, input, cachedByHash, signal, bytes);
    if (hashReused) return { outcome: "reused-hash", prepared: hashReused };
  }
  if (input.type === "image") {
    const mimeType = detectImageMediaType(bytes) ?? input.mime ?? "image/jpeg";
    // The file cache is shared across users. Keep private attachment captions
    // in the accepted turn, never in the reusable image description.
    const summary = await raceWithAbort(ctx.services.pi.captionImage(bytes, mimeType, signal), signal);
    throwIfAborted(signal);
    const file = await ctx.services.repos.files.insertFile({
      userId: ctx.user.tg_id,
      threadId: ctx.thread.id,
      type: "image",
      contentSha256,
      mimeType,
      name: input.name,
      size: bytes.length,
      summary,
      isInline: true,
    });
    const canonical = await claimTelegramSource(ctx, file, { ...source, mimeType }, input, true);
    await ctx.services.fileResolver.persistFile(canonical, bytes, signal);
    return {
      outcome: "ingested",
      prepared: await preparedTelegramFile(ctx, input, canonical, signal),
    };
  }
  const ingested = await ingestFileBytes({
    config: ctx.services.config,
    repo: ctx.services.repos.files,
    userId: ctx.user.tg_id,
    threadId: ctx.thread.id,
    bytes,
    name: input.name,
    mime: input.mime,
    contentSha256,
    logger: ctx.services.logger,
    signal,
    onStage: status ? (stage) => status.updateIngestStage(stage) : undefined,
  });
  throwIfAborted(signal);
  const stored = await ctx.services.repos.files.get(ingested.fileId);
  if (!stored) throw new Error(`Ingested file #${ingested.fileId} disappeared before source registration.`);
  const canonical = await claimTelegramSource(ctx, stored, source, input, true);
  await ctx.services.fileResolver.persistFile(canonical, bytes, signal);
  return {
    outcome: "ingested",
    prepared: canonical.id === ingested.fileId ? ingested : await preparedTelegramFile(ctx, input, canonical, signal),
  };
}

export async function handleTelegramFile(ctx: BotContext, input: TelegramFileInput): Promise<void> {
  if (!ctx.user || !ctx.thread || !ctx.chat) return;
  if (isMediaGroupCancelled(ctx, input.mediaGroupId)) return;
  // Acceptance remains atomic in TurnRunsRepo. This early lookup avoids repeating
  // paid transcription and status messages when Telegram redelivers accepted audio.
  if ((input.mediaKind === "voice" || input.mediaKind === "audio")
    && await ctx.services.repos.turnRuns.hasTelegramUpdate(ctx.update.update_id)) return;
  const activeFileJobs = ctx.services.routerState.activeFileJobs;
  const jobKey = activeFileJobKey(ctx);
  if (!jobKey) return;
  if (activeFileJobs.has(jobKey)) {
    ctx.services.logger.info("file job rejected; thread already processing", ctxLogMeta(ctx, {
      name: input.name,
      type: input.type,
    }));
    await replyWithThreadFallback(ctx, ctx.t("busy"), threadExtra(ctx.thread));
    return;
  }
  const controller = new AbortController();
  const status = new FileProcessingStatus(ctx, input.name);
  activeFileJobs.set(jobKey, { controller, status, cancel: () => {
    cancelMediaGroup(ctx, input.mediaGroupId);
    controller.abort();
  } });
  const startedAt = Date.now();
  ctx.services.logger.info("file job starting", ctxLogMeta(ctx, {
    name: input.name,
    type: input.type,
    size: input.size ?? null,
    mediaGroupId: input.mediaGroupId ?? null,
  }));
  const clearJob = () => {
    const current = activeFileJobs.get(jobKey);
    if (current?.controller === controller) activeFileJobs.delete(jobKey);
  };
  const releaseMediaGroup = holdPendingMediaGroup(ctx, input.mediaGroupId);
  const failureMessages = {
    downloadingAudio: "audio-download-failed", transcribingAudio: "audio-transcription-failed", ingesting: "error-generic",
  };
  let phase: keyof typeof failureMessages = "ingesting";
  try {
    let transcript: Awaited<ReturnType<typeof transcribeAudio>> | undefined;
    let downloadedBytes: Buffer | undefined;
    // Failed or cancelled transcription must not create or claim durable file records.
    if (input.mediaKind === "voice" || input.mediaKind === "audio") {
      phase = "downloadingAudio";
      const downloaded = await ctx.services.fileResolver.resolveSource(telegramFileSource({
        fileId: input.fileId, fileUniqueId: input.fileUniqueId, mimeType: input.mime,
      }), controller.signal);
      downloadedBytes = downloaded.bytes;
      input = { ...input, size: downloaded.size };
      phase = "transcribingAudio";
      let format = audioFormat(input.name, input.mime);
      if (!format) {
        const detected = await detectAudioType(downloaded.bytes);
        format = detected.format;
        input = { ...input, name: `${input.name}.${format}`, mime: detected.mimeType };
      }
      if (format === "webm") input = { ...input, mime: "audio/webm" };
      await status.updateKey("audio-transcribing");
      try {
        transcript = await transcribeAudio(ctx.services.config, {
          bytes: downloaded.bytes, format, signal: controller.signal,
        });
      } catch (error) {
        // A song or environmental sound may have no words. Keep it for on-demand listening.
        if (!(error instanceof EmptyTranscriptError) || (input.mediaKind === "voice" && !input.caption?.trim())) throw error;
      }
      throwIfAborted(controller.signal);
      await status.clear();
      throwIfAborted(controller.signal);
    }
    phase = "ingesting";
    const result = await ingestTelegramFile(ctx, input, {
      signal: controller.signal,
      status: input.type === "image" ? undefined : status,
      logLabel: input.type === "image" ? "image" : "file",
      bytes: downloadedBytes,
    });
    throwIfAborted(controller.signal);
    if (result === "too-big" || result === undefined) return;
    if (input.type === "image") {
      await handlePreparedTelegramFile(ctx, input, result.prepared, controller.signal);
      return;
    }
    if (transcript !== undefined) {
      const bounded = await boundTranscript(ctx.services.config, ctx.services.repos.audioTranscripts, {
        userId: ctx.user.tg_id, threadId: ctx.thread.id, fileId: result.prepared.fileId,
        telegramUpdateId: ctx.update.update_id,
      }, transcript);
      const note = "transcript_id" in bounded
        ? `[Audio transcript preview; full transcript saved (${bounded.total_chars} characters). Read more with transcribe_audio(${JSON.stringify({ transcript_id: bounded.transcript_id, offset: bounded.next_offset })}).]`
        : "[Audio message transcribed above]";
      result.prepared.card = `${bounded.text}\n\n${chatFileMarker(result.prepared.fileId)} ${note}`;
      throwIfAborted(controller.signal);
      await handlePreparedTelegramFile(ctx, input, result.prepared, controller.signal);
      return;
    }
    if (result.outcome !== "ingested") {
      await status.updateKey("file-reused");
      ctx.services.logger.info(result.outcome === "reused-cached" ? "file job reused cached file" : "file job reused content hash", ctxLogMeta(ctx, {
        fileId: result.prepared.fileId,
        name: input.name,
        ms: Date.now() - startedAt,
      }));
      await handlePreparedTelegramFile(ctx, input, result.prepared, controller.signal);
      return;
    }
    await status.updateKey(result.prepared.type === "pdf" || result.prepared.type === "docx" || result.prepared.type === "audio" || result.prepared.type === "other"
      ? "file-source-registered"
      : "file-processed");
    ctx.services.logger.info("file job complete", ctxLogMeta(ctx, {
      fileId: result.prepared.fileId,
      name: input.name,
      type: input.type,
      inline: result.prepared.inline,
      ms: Date.now() - startedAt,
    }));
    await handlePreparedTelegramFile(ctx, input, result.prepared, controller.signal);
  } catch (err) {
    if (isAbortError(err) || controller.signal.aborted) {
      ctx.services.logger.info("file job cancelled", ctxLogMeta(ctx, { name: input.name, type: input.type }));
      await status.updateKey("file-processing-cancelled");
      return;
    }
    ctx.services.logger.warn("file ingestion failed", { err: String(err), name: input.name });
    await status.updateText(ctx.t(err instanceof FileTooLargeError ? "file-too-big"
      : err instanceof EmptyTranscriptError ? "audio-no-speech"
      : err instanceof TranscriptionHttpError && err.status === 429 ? "audio-transcription-rate-limited"
      : failureMessages[phase]));
  } finally {
    clearJob();
    releaseMediaGroup();
  }
}

async function prepareCachedTelegramFile(
  ctx: BotContext,
  input: TelegramFileInput,
  cached: FileRow,
  signal: AbortSignal | undefined,
  bytes?: Buffer,
): Promise<PreparedTelegramFile> {
  throwIfAborted(signal);
  const canonical = await claimTelegramSource(ctx, cached, telegramFileSource({
    fileId: input.fileId,
    fileUniqueId: input.fileUniqueId,
    mimeType: input.mime,
  }), input);
  assertCompatibleTelegramFile(canonical, input);
  if (bytes) await ctx.services.fileResolver.persistFile(canonical, bytes, signal);
  else await ctx.services.fileResolver.resolveFile(canonical, signal);
  const prepared = await preparedTelegramFile(ctx, input, canonical, signal);
  ctx.services.logger.debug("prepared indexed telegram file", ctxLogMeta(ctx, {
    fileId: canonical.id,
    inline: prepared.inline,
  }));
  return prepared;
}

async function claimTelegramSource(
  ctx: BotContext,
  candidate: FileRow,
  source: ReturnType<typeof telegramFileSource>,
  input: TelegramFileInput,
  createdHere = false,
): Promise<FileRow> {
  const refs = input.telegramRefs?.length
    ? input.telegramRefs
    : [{
      fileId: input.fileId,
      fileUniqueId: input.fileUniqueId,
      size: input.size,
      primary: true,
    }];
  const observation = await ctx.services.repos.files.rememberTelegramObservation(candidate.id, source, {
    direction: "inbound",
    mediaKind: input.mediaKind,
    telegramMessageId: ctx.message?.message_id ?? null,
    refs,
  });
  const canonical = await ctx.services.repos.files.get(observation.source.file_id);
  if (!canonical) throw new Error(`Canonical file #${observation.source.file_id} is missing.`);
  if (canonical.id === candidate.id) return canonical;
  if (!isCompatibleStoredFile(canonical, input)) {
    throw new Error(`Telegram source already belongs to incompatible file #${canonical.id}.`);
  }
  if (candidate.content_sha256 && canonical.content_sha256 && candidate.content_sha256 !== canonical.content_sha256) {
    throw new Error(`Telegram source already belongs to different bytes for file #${canonical.id}.`);
  }
  if (createdHere && await ctx.services.repos.files.deleteFileIfUnattached(candidate.id)) {
    await ctx.services.fileResolver.removeLocalFile(candidate.id);
  }
  ctx.services.logger.info("reused canonical Telegram source owner", ctxLogMeta(ctx, {
    duplicateFileId: candidate.id,
    canonicalFileId: canonical.id,
  }));
  return canonical;
}

async function preparedTelegramFile(
  ctx: BotContext,
  input: TelegramFileInput,
  file: FileRow,
  signal?: AbortSignal,
): Promise<PreparedTelegramFile> {
  throwIfAborted(signal);
  assertCompatibleTelegramFile(file, input);
  if (file.type === "image" && file.user_id !== ctx.user!.tg_id) {
    // Older cached descriptions (and generated images) may contain the owner's
    // private prompt. Use a fresh description for this attachment only.
    const downloaded = await ctx.services.fileResolver.resolveFile(file, signal);
    const mimeType = detectImageMediaType(downloaded.bytes) ?? input.mime ?? "image/jpeg";
    const summary = await raceWithAbort(ctx.services.pi.captionImage(downloaded.bytes, mimeType, signal), signal);
    throwIfAborted(signal);
    file = { ...file, summary };
  }
  const chunks = file.is_inline ? [] : await ctx.services.repos.files.chunks(file.id);
  return {
    fileId: file.id,
    card: cardForFile(file, chunks, input.name),
    inline: Boolean(file.is_inline),
    type: input.type,
  };
}

function assertCompatibleTelegramFile(file: FileRow, input: TelegramFileInput): void {
  if (!isCompatibleStoredFile(file, input)) {
    throw new Error(`Telegram source resolves to incompatible file #${file.id}.`);
  }
}

function isCompatibleStoredFile(file: FileRow, input: TelegramFileInput): boolean {
  if (file.type !== input.type) return false;
  if (input.type !== "image") {
    return file.extraction_status === "source_only" || file.extraction_status === "ready";
  }
  return file.extraction_status === "ready";
}

async function handlePreparedTelegramFile(
  ctx: BotContext,
  input: TelegramFileInput,
  prepared: PreparedTelegramFile,
  signal: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (input.mediaGroupId) {
    ctx.services.logger.debug("prepared file queued for media group", ctxLogMeta(ctx, {
      groupId: input.mediaGroupId,
      fileId: prepared.fileId,
      type: prepared.type,
    }));
    enqueueMediaGroup(ctx, input.mediaGroupId, {
      caption: input.caption,
      card: prepared.card,
      file: { id: prepared.fileId, type: prepared.type, name: input.name, inline: prepared.inline },
    });
    return;
  }

  const kind = input.type === "image" ? "image" : "file";
  const text = [input.caption, prepared.card].filter((part) => part?.trim()).join("\n\n");
  ctx.services.logger.debug("dispatching prepared file as user turn", ctxLogMeta(ctx, {
    fileId: prepared.fileId,
    type: prepared.type,
    textChars: text.length,
  }));
  await handleUserText(ctx, text, {
    signal,
    userMessageKind: kind,
    userMessageContent: {
      text,
      caption: input.caption ?? null,
      files: [{ id: prepared.fileId, type: prepared.type, name: input.name, inline: prepared.inline }],
    },
    attachments: [{
      fileId: prepared.fileId,
      displayName: input.name,
      caption: input.caption ?? null,
      telegramMessageId: ctx.message?.message_id ?? null,
    }],
  });
}

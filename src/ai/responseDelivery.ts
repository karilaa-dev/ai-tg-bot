import { asRecord } from "../util/records.js";
import { workspace } from "../devices/workspace.js";
import { computerFilePath } from "../devices/files.js";
import type { InlineKeyboardMarkup } from "grammy/types";
import { questionsEnabled, numberedQuestion } from "../application/question.js";
import { telegramQuestion } from "../telegram/question.js";
import { activeTurnStatuses } from "../db/turnLifecycle.js";
import { GrammyError, InputFile, type Api } from "grammy";
import { sql } from "drizzle-orm";
import type { MessageRow } from "../db/types.js";
import { renderFinalAnswer, renderFinalThinking, variantsForRichRetry } from "../telegram/render.js";
import { closeOpenStructures } from "../telegram/mdRepair.js";
import { isRichParseError, editRich, prefixPlainForThreadFallback, prefixRichForThreadFallback, sendRich, withThreadNotFoundFallback, type InputRichMessage } from "../telegram/richApi.js";
import { MAX_CREATED_FILES_PER_ANSWER, MAX_FILE_BYTES, TG_PHOTO_MAX_BYTES } from "../files/limits.js";
import { attachmentMayHaveBeenSent, canSendTelegramAttachment, recordTelegramAttachmentSend, telegramAttachmentDelivery, type CreatedFileAttachment } from "../files/types.js";
import { escapeHtml } from "../util/text.js";
import { telegramFileSource } from "../files/telegramSource.js";
import { OutgoingBuffers } from "../files/outgoingBuffers.js";
import { isAbortError } from "../files/cancel.js";
import { AttachmentPreparation } from "./attachmentPreparation.js";

import type { TurnInput, ThinkingDelivery, TurnInferenceMetadata } from "./types.js";
import { validateReplyOpenUi, retainOpenUiImages } from "./openui.js";
import { resolveOpenUiLanguage, type OpenUiLanguage } from "../openui/language.js";
import { sha256Hex } from "../files/hash.js";
import { FileResolver } from "../files/resolver.js";
import { LocalFileStore } from "../files/localStore.js";
import { queryOne } from "../db/sql.js";
import { createTextSearch } from "../db/search.js";
import { FilesRepo } from "../db/repos/files.js";
import { MessagesRepo } from "../db/repos/messages.js";

const TG_CAPTION_LIMIT = 1024;
const TG_MESSAGE_LIMIT = 4096;
const MIN_SPLIT_RATIO = 0.5;

export async function sendFinal(
  input: TurnInput,
  thinking: string,
  answer: string,
  elapsedMs = 0,
  attachments: CreatedFileAttachment[] = [],
  inference?: TurnInferenceMetadata,
): Promise<void> {
  await sendFinalVisible(input, thinking, answer, elapsedMs, attachments, undefined, undefined, inference);
}

interface FinalVisibleDelivery {
  assistantMessageId: number;
  thinkingMessageIds: number[];
}

export async function sendFinalVisible(
  input: TurnInput,
  visibleThinking: string,
  visibleAnswer: string,
  elapsedMs: number,
  attachments: CreatedFileAttachment[],
  codexTurnId?: string,
  thinkingDelivery?: ThinkingDelivery,
  inference?: TurnInferenceMetadata,
  onPersisted?: () => void,
): Promise<FinalVisibleDelivery> {
  input.signal?.throwIfAborted();
  if (input.onDeliveryStarting && !input.onDeliveryStarting()) {
    throw input.signal?.reason ?? new Error("Turn cancellation won the delivery race.");
  }
  const outboundAttachments = attachments.slice(0, MAX_CREATED_FILES_PER_ANSWER);
  const webOnly = !!input.thread.device_workspace;
  if (!webOnly) normalizeTelegramAttachmentDeliveries(outboundAttachments);
  if (attachments.length > outboundAttachments.length) {
    input.logger.warn("created file attachment limit exceeded before final send; sending capped subset", {
      threadId: input.thread.id,
      requestedFiles: attachments.length,
      sentFiles: outboundAttachments.length,
      limit: MAX_CREATED_FILES_PER_ANSWER,
    });
  }
  const thinkingMessages = webOnly || input.origin === "web" || thinkingDelivery?.handled
    ? []
    : renderFinalThinking({
        thinkingLog: visibleThinking,
        elapsedMs,
        t: input.t,
      });
  let deliveredAnswer = visibleAnswer;
  const initialPersistedText = visibleAnswer.trim() ? visibleAnswer : "";
  const openui = validateReplyOpenUi(input, inference?.openui, initialPersistedText);
  const fileResolver = input.fileResolver ?? new FileResolver(input.repos.files, undefined, new LocalFileStore(input.config.FILE_STORAGE_PATH));
  input = { ...input, fileResolver };
  if (openui) await retainOpenUiImages({ ...input, source: openui, fileResolver,
    attachments: outboundAttachments, maxMessageId: input.userMessageId });
  const visualContent = openui
    ? { openui, openuiLanguage: resolveOpenUiLanguage(initialPersistedText, inference?.openuiLanguage) }
    : undefined;
  const browserHandoff = inference?.browserHandoff;
  const question = questionsEnabled(input.config.CODEX_QUESTIONS_ENABLED, webOnly) && !browserHandoff && !visualContent && !outboundAttachments.length
    ? numberedQuestion(initialPersistedText) : undefined;
  const assistantMessage = await input.repos.messages.insert({
    threadId: input.thread.id,
    role: "assistant",
    kind: question ? "question" : "text",
    content: {
      text: initialPersistedText, question, browserHandoff,
      ...visualContent,
      ...(outboundAttachments.length && input.turnRunId ? { attachmentDeliveryTurnId: input.turnRunId } : {}),
      ...(inference?.toolActivity ? { toolActivity: inference.toolActivity } : {}),
    },
    toolImageIds: inference?.toolActivity?.calls.flatMap(call => call.imageIds ?? []),
    textPlain: initialPersistedText,
    thinking: visibleThinking,
    tgMessageId: null,
    codexTurnId: codexTurnId ?? null,
  });
  onPersisted?.();
  await persistRecoverableAttachments(input, assistantMessage, outboundAttachments);
  await input.onAwaitingDelivery?.({
    assistantMessageId: assistantMessage.id,
    provider: inference?.provider,
    model: inference?.model,
    usage: inference?.usage,
  });
  input.signal?.throwIfAborted();
  if (webOnly) {
    // This message only links to the computer. The file stays in the selected folder.
    // Do not start Telegram uploads, create placeholders or synthesize receipts.
    const files = outboundAttachments.filter(file => !file.telegramDeliveryFailure);
    const text = [initialPersistedText || attachmentPersistedText(files),
      ...(files.length < outboundAttachments.length ? [input.t("files-withheld")] : [])].filter(Boolean).join("\n\n");
    if (outboundAttachments.length) {
      await retryFinalizedAssistantContentWrite(input, assistantMessage.id, () =>
        writeVisibleDelivery(input, repos => repos.messages.setDeliveryContent({
          messageId: assistantMessage.id, tgMessageId: null, textPlain: text,
          content: { text, question, browserHandoff, ...visualContent, files: files.map(deliveredFile),
            ...(inference?.toolActivity ? { toolActivity: inference.toolActivity } : {}) },
        })));
    }
    await input.onDeliveryConfirmed?.({ assistantMessageId: assistantMessage.id });
    return { assistantMessageId: assistantMessage.id, thinkingMessageIds: [] };
  }
  const card = question && telegramQuestion(assistantMessage.id, question, input.t);
  const browserButton = browserHandoff && input.config.WEB_PUBLIC_URL ? {
    inline_keyboard: [[{ text: input.t(browserHandoff.signIn ? "browser-sign-in" : "browser-open"),
      url: `${input.config.WEB_PUBLIC_URL}/?thread=${input.thread.id}&browser=${assistantMessage.id}` }]],
  } : undefined;
  const scheduled = typeof asRecord(input.userMessageContent)?.scheduledTaskId === "string";
  const label = scheduled ? `⏰ **${input.t("scheduled-reply")}**\n\n` : "";
  const answerMessages = renderFinalAnswer({
    answerMd: label + (visualContent
      ? `${closeOpenStructures(visibleAnswer)}\n\n${webVisualizationMarker(input, visualContent.openuiLanguage)}`
      : card?.text ?? visibleAnswer),
  });
  input.logger.debug("sending final answer", {
    threadId: input.thread.id,
    thinkingParts: thinkingMessages.length,
    answerParts: answerMessages.length,
    answerChars: visibleAnswer.length,
    persistedChars: initialPersistedText.length,
    thinkingChars: visibleThinking.length,
  });
  const thinkingIds = [...(thinkingDelivery?.messageIds ?? [])];
  const answerIds: number[] = [];
  const ownsBuffers = !input.outgoingBuffers;
  input = { ...input, outgoingBuffers: input.outgoingBuffers ?? new OutgoingBuffers() };
  const preparation = createAttachmentPreparation(input, outboundAttachments);
  preparation.start();
  let delivery: { phase: "sending" } | { phase: "failed"; error: unknown } = { phase: "sending" };
  try {
    for (const rich of thinkingMessages) {
      const sent = await sendRichWithFallback(input, rich);
      thinkingIds.push(...sent.map((message) => message.message_id));
    }
    // Telegram photos open its image viewer. The attached URL button opens
    // the interactive view after sign-in. Keep web-only login images off the mirror.
    const preview = input.origin !== "web" && input.replyOrigin !== "web"
      && browserButton && browserHandoff?.thumbnail && label.length + visibleAnswer.length <= TG_CAPTION_LIMIT
      ? await sendBrowserPreview(input, browserHandoff.thumbnail, label + visibleAnswer, browserButton) : undefined;
    if (preview) {
      answerIds.push(preview.message_id);
      if (input.deliveryTiming) input.deliveryTiming.firstTextMs ??= Date.now() - input.deliveryTiming.startedAt;
    }
    for (const rich of preview ? [] : answerMessages) {
      const sent = await sendAnswerReplacingPlaceholder(input, rich, answerIds.length ? undefined : browserButton ?? card?.keyboard);
      answerIds.push(...sent.map((message) => message.message_id));
      if (input.deliveryTiming) input.deliveryTiming.firstTextMs ??= Date.now() - input.deliveryTiming.startedAt;
    }
    await sendCreatedFileAttachments(input, assistantMessage, outboundAttachments, preparation);
  } catch (error) {
    delivery = { phase: "failed", error };
  } finally {
    // Drain source reads before the terminal callback releases durable thread
    // ownership; the next worker may immediately start using this sandbox.
    await preparation.close();
    if (ownsBuffers) await input.outgoingBuffers?.dispose();
  }
  const generatedAttachments = outboundAttachments.filter((attachment) =>
    attachment.origin === "generated_image");
  const retainedAttachments = outboundAttachments.filter((attachment) => attachment.telegramDelivery);
  const unknownAttachments = outboundAttachments.filter((attachment) =>
    telegramAttachmentDelivery(attachment).phase === "unknown");
  const attachmentFailures = outboundAttachments.filter((attachment) => attachment.telegramDeliveryFailure);
  const generatedDeliveryFailed = generatedAttachments.length > 0
    && generatedAttachments.every((attachment) =>
      !attachmentMayHaveBeenSent(attachment));
  const strictPhotoDeliveryFailed = outboundAttachments.some((attachment) =>
    attachment.delivery === "photo"
    && attachment.photoFallback === "none"
    && ["unknown", "source_unavailable", "rejected"].includes(telegramAttachmentDelivery(attachment).phase));
  const everyRegularAttachmentFailed = !deliveredAnswer.trim()
    && outboundAttachments.length > 0
    && retainedAttachments.length === 0
    && unknownAttachments.length === 0
    && attachmentFailures.length === outboundAttachments.length;
  if (delivery.phase === "sending" && (generatedDeliveryFailed || strictPhotoDeliveryFailed || everyRegularAttachmentFailed)) {
    deliveredAnswer = input.t(generatedDeliveryFailed || strictPhotoDeliveryFailed ? "image-delivery-failed" : "file-delivery-failed");
    try {
      for (const rich of renderFinalAnswer({ answerMd: deliveredAnswer })) {
        const sent = await sendAnswerReplacingPlaceholder(input, rich);
        answerIds.push(...sent.map((message) => message.message_id));
      }
    } catch (error) {
      delivery = { phase: "failed", error };
    }
  }
  if (delivery.phase === "sending" && input.telegramPlaceholder?.state === "pending") {
    try {
      const sent = await sendAnswerReplacingPlaceholder(input, { markdown: input.t("thinking-done") });
      answerIds.push(...sent.map(message => message.message_id));
    } catch (error) {
      delivery = { phase: "failed", error };
    }
  }
  const persistedText = deliveredAnswer.trim() ? deliveredAnswer : attachmentPersistedText(retainedAttachments);
  const persistedContent: Record<string, unknown> = { text: persistedText, question, browserHandoff, ...visualContent, ...(inference?.toolActivity ? { toolActivity: inference.toolActivity } : {}) };
  if (retainedAttachments.length) {
    persistedContent.files = retainedAttachments.map(deliveredFile);
  }
  if (attachmentFailures.length) {
    // This operational record is intentionally not rendered to Telegram. The product
    // policy keeps partial source-recovery failures silent while retaining diagnostics.
    persistedContent.attachment_failures = attachmentFailures.map((file) => ({
      file_id: file.fileId,
      status: file.telegramDeliveryFailure,
    }));
  }
  if (unknownAttachments.length) {
    persistedContent.attachment_delivery_unknown = unknownAttachments.map((file) => ({
      file_id: file.fileId,
      status: "delivery_unknown",
    }));
  }
  const attachmentMessageId = retainedAttachments
    .map((attachment) => attachment.telegramDelivery?.messageId)
    .find((id) => typeof id === "number" && id > 0);
  try {
    await retryFinalizedAssistantContentWrite(input, assistantMessage.id, () =>
      writeVisibleDelivery(input, repos => repos.messages.setDeliveryContent({
        messageId: assistantMessage.id,
        content: persistedContent,
        textPlain: persistedText,
        tgMessageId: answerIds.find((id) => id > 0)
          ?? thinkingIds.find((id) => id > 0)
          ?? attachmentMessageId
          ?? null,
      })));
  } finally {
    if (delivery.phase === "failed") {
      if (isDefinitiveTelegramRejection(delivery.error)) {
        await input.onDeliveryFailed?.({
          assistantMessageId: assistantMessage.id,
          failureCode: "telegram_delivery_rejected",
        });
      } else {
        await input.onDeliveryUnknown?.({
          assistantMessageId: assistantMessage.id,
          failureCode: "telegram_delivery_unknown",
        });
      }
    }
  }
  if (delivery.phase === "failed") throw delivery.error;
  input.logger.info("assistant message persisted", {
    threadId: input.thread.id,
    messageId: assistantMessage.id,
    telegramMessages: thinkingIds.length + answerIds.length,
    files: retainedAttachments.length,
    unknownFiles: unknownAttachments.length,
    failedFiles: attachmentFailures.length,
  });
  await input.onDeliveryConfirmed?.({ assistantMessageId: assistantMessage.id });
  return {
    assistantMessageId: assistantMessage.id,
    thinkingMessageIds: thinkingIds,
  };
}

async function sendBrowserPreview(input: TurnInput, thumbnail: string, caption: string, keyboard: InlineKeyboardMarkup) {
  const send = (message_thread_id?: number) => input.api.sendPhoto(input.chatId,
    new InputFile(Buffer.from(thumbnail, "base64"), "browser.jpg"),
    { caption, message_thread_id, protect_content: true, reply_markup: keyboard }, telegramSignal(input));
  try {
    return await withThreadFallback(input, { message: "Telegram browser preview topic unavailable" },
      () => send(input.messageThreadId), () => send());
  } catch (error) {
    if (!isDefinitiveTelegramRejection(error)) throw error;
    // If Telegram rejected the thumbnail, keep the text and action.
  }
}

function webVisualizationMarker(input: TurnInput, language: OpenUiLanguage): string {
  const label = language === "uk" ? "🧩 Інтерактивна візуалізація доступна на сайті." : language === "ru"
    ? "🧩 Интерактивная визуализация доступна на сайте."
    : "🧩 Interactive visualization available on the website.";
  if (!input.config.WEB_PUBLIC_URL) return label;
  const url = new URL("/", input.config.WEB_PUBLIC_URL);
  url.searchParams.set("thread", String(input.thread.id));
  const href = escapeHtml(url.href).replaceAll('"', "&quot;");
  return `<a href="${href}">${label}</a>`;
}

export async function sendFinalThinkingVisible(
  input: TurnInput,
  visibleThinking: string,
  elapsedMs: number,
): Promise<number[]> {
  const ids: number[] = [];
  for (const rich of renderFinalThinking({
    thinkingLog: visibleThinking,
    elapsedMs,
    t: input.t,
  })) {
    const sent = await sendRichWithFallback(input, rich);
    ids.push(...sent.map((message) => message.message_id));
  }
  return ids;
}

export async function refreshFinalThinkingVisible(
  input: TurnInput,
  existingMessageIds: number[],
  visibleThinking: string,
  elapsedMs: number,
): Promise<number[]> {
  const messages = renderFinalThinking({
    thinkingLog: visibleThinking,
    elapsedMs,
    t: input.t,
  });
  const existing = existingMessageIds.filter((id) => id > 0);
  if (existing.length) {
    const sharedParts = Math.min(existing.length, messages.length);
    for (let index = 0; index < sharedParts; index += 1) {
      const edited = await editFinalMessageVisible(input, existing[index]!, messages[index]!);
      if (!edited) return existingMessageIds;
    }

    const updatedIds = [...existing];
    for (const rich of messages.slice(sharedParts)) {
      const sent = await sendRichWithFallback(input, rich);
      updatedIds.push(...sent.map((message) => message.message_id).filter((id) => id > 0));
    }

    if (existing.length > messages.length) {
      const staleIds = existing.slice(messages.length);
      const retainedStaleIds: number[] = [];
      for (const messageId of staleIds) {
        try {
          await input.api.deleteMessage(input.chatId, messageId, telegramSignal(input));
        } catch (error) {
          retainedStaleIds.push(messageId);
          input.logger.warn("failed to delete stale multipart final-thinking message", {
            threadId: input.thread.id,
            telegramMessageId: messageId,
            err: String(error),
          });
        }
      }
      return [...updatedIds.slice(0, messages.length), ...retainedStaleIds];
    }
    return updatedIds;
  }
  const sent = await sendFinalThinkingVisible(input, visibleThinking, elapsedMs);
  return [...existingMessageIds, ...sent];
}

async function editFinalMessageVisible(
  input: TurnInput,
  messageId: number,
  rich: InputRichMessage,
  keyboard?: InlineKeyboardMarkup,
): Promise<boolean> {
  const variants = [rich, ...variantsForRichRetry(rich.markdown ?? rich.html ?? "")];
  const seen = new Set<string>();
  for (const variant of variants) {
    const hash = JSON.stringify(variant);
    if (seen.has(hash)) continue;
    seen.add(hash);
    try {
      input.signal?.throwIfAborted();
      const edited = await editRich(input.api, {
        chat_id: input.chatId,
        message_id: messageId,
        rich_message: variant,
        reply_markup: keyboard,
      }, input.signal);
      if (edited) return true;
    } catch (err) {
      if (err instanceof GrammyError && /message is not modified/i.test(err.description)) return true;
      if (!isRichParseError(err)) throw err;
      input.logger.debug("final thinking edit parse failed; trying repaired variant", {
        threadId: input.thread.id,
        telegramMessageId: messageId,
        err: String(err),
      });
    }
  }
  input.logger.warn("failed to edit stale final thinking; leaving the existing message unchanged", {
    threadId: input.thread.id,
    telegramMessageId: messageId,
  });
  return false;
}

async function sendAnswerReplacingPlaceholder(input: TurnInput, rich: InputRichMessage, keyboard?: InlineKeyboardMarkup): Promise<Array<{ message_id: number }>> {
  const placeholder = input.origin === "web" ? input.telegramPlaceholder : undefined;
  if (placeholder?.state === "pending") {
    // A network failure may have applied the edit; do not send a duplicate answer.
    placeholder.state = "attempted";
    try {
      if (await editFinalMessageVisible(input, placeholder.messageId, rich, keyboard)) return [{ message_id: placeholder.messageId }];
    } catch (error) {
      if (!isDefinitiveTelegramRejection(error)) throw error;
    }
    const sent = await sendRichWithFallback(input, rich, keyboard);
    await input.api.deleteMessage(input.chatId, placeholder.messageId, telegramSignal(input)).catch(() => undefined);
    return sent;
  }
  return sendRichWithFallback(input, rich, keyboard);
}

export async function sendCreatedFileAttachments(
  input: TurnInput,
  assistantMessage: MessageRow,
  attachments: CreatedFileAttachment[],
  preparation?: AttachmentPreparation,
): Promise<void> {
  if (!attachments.length) return;
  normalizeTelegramAttachmentDeliveries(attachments);
  const ownsBuffers = !input.outgoingBuffers;
  input = { ...input, outgoingBuffers: input.outgoingBuffers ?? new OutgoingBuffers() };
  const pipeline = preparation ?? createAttachmentPreparation(input, attachments);
  try {
    for (let index = 0; index < pipeline.batches.length; index++) {
      const ready = await pipeline.ready(index);
      // Exactly two preparation workers overlap the next batch with this upload.
      pipeline.start(index + 1);
      await sendAttachmentBatch(input, assistantMessage, ready,
        ready[0]?.delivery === "photo" ? photoSendStrategy : ready[0]?.delivery === "voice" ? voiceSendStrategy : documentSendStrategy);
    }
  } finally {
    if (!preparation) await pipeline.close();
    if (ownsBuffers) await input.outgoingBuffers?.dispose();
  }
}

function createAttachmentPreparation(input: TurnInput, attachments: CreatedFileAttachment[]): AttachmentPreparation {
  return new AttachmentPreparation({
    attachments,
    buffers: input.outgoingBuffers!,
    signal: input.signal,
    load: async (attachment, signal) => {
      const stored = await input.repos.files.get(attachment.fileId);
      if (!stored) throw new Error(`Attachment file #${attachment.fileId} no longer exists.`);
      if (input.fileResolver) return (await input.fileResolver.resolveFile(stored, signal)).bytes;
      if (!input.resolveFile) throw new Error("Chat file resolution is unavailable.");
      return (await input.resolveFile(stored, signal)).bytes;
    },
    onPrepared: (attachment, ms, error) => {
      if (error && !input.signal?.aborted) attachment.telegramDeliveryFailure = "source_unavailable";
      input.logger.info("outgoing attachment prepared", {
        threadId: input.thread.id, turnRunId: input.turnRunId, fileId: attachment.fileId,
        preparationMs: ms, bytes: attachment.size, error: error ? String(error) : undefined,
        ...input.outgoingBuffers?.snapshot(),
      });
    },
  });
}

export function normalizeTelegramAttachmentDeliveries(
  attachments: CreatedFileAttachment[],
): void {
  for (const attachment of attachments) {
    if (
      attachment.delivery === "photo"
      && attachment.size > TG_PHOTO_MAX_BYTES
      && attachment.photoFallback !== "none"
    ) {
      attachment.delivery = "document";
    }
  }
}

interface AttachmentSendStrategy {
  label: string;
  sendOne(input: TurnInput, attachment: CreatedFileAttachment): Promise<SentTelegramFileMessage>;
  sendGroup?(input: TurnInput, attachments: CreatedFileAttachment[]): Promise<SentTelegramFileMessage[]>;
}

const documentSendStrategy: AttachmentSendStrategy = {
  label: "created file attachment",
  sendOne: sendDocumentWithThreadFallback,
  sendGroup: sendDocumentMediaGroupWithThreadFallback,
};

const photoSendStrategy: AttachmentSendStrategy = {
  label: "generated image photo",
  sendOne: sendPhotoWithThreadFallback,
  sendGroup: sendPhotoMediaGroupWithThreadFallback,
};

// Telegram accepts MP3 voice messages individually, outside media groups.
const voiceSendStrategy: AttachmentSendStrategy = {
  label: "voice message",
  sendOne: (input, attachment) => withThreadFallback(
    input,
    { message: "telegram topic send failed; retrying voice without message_thread_id", fields: { fileId: attachment.fileId } },
    () => input.api.sendVoice(input.chatId, attachmentInput(attachment), {
      ...threadOnlySendOptions(input.messageThreadId), caption: attachment.caption ?? undefined,
    }, telegramSignal(input)),
    () => input.api.sendVoice(input.chatId, attachmentInput(attachment), {
      caption: documentFallbackCaption(input.thread.title, attachment),
    }, telegramSignal(input)),
  ),
};

async function sendAttachmentBatch(
  input: TurnInput,
  assistantMessage: MessageRow,
  attachments: CreatedFileAttachment[],
  strategy: AttachmentSendStrategy,
): Promise<void> {
  if (!attachments.length) return;
  const delivered = attachments.filter((attachment) => attachment.telegramDelivery);
  for (const attachment of delivered) {
    await rememberSentCreatedFileAttachment(input, assistantMessage, attachment).catch((error) => {
      input.logger.warn("failed to persist previously delivered attachment", {
        threadId: input.thread.id,
        messageId: assistantMessage.id,
        fileId: attachment.fileId,
        telegramMessageId: attachment.telegramDelivery?.messageId,
        err: String(error),
      });
    });
  }
  const ready = attachments.filter(canSendTelegramAttachment);
  if (!ready.length) return;
  if (ready.length === 1 || !strategy.sendGroup) {
    for (const attachment of ready) await sendOneBufferedAttachment(input, assistantMessage, attachment, strategy);
    return;
  }
  let sent: SentTelegramFileMessage[];
  try {
    sent = await strategy.sendGroup(input, ready);
    if (sent.length !== ready.length || sent.some((message) => !Number.isSafeInteger(message?.message_id))) {
      throw new Error("Telegram returned an incomplete media group acknowledgment.");
    }
  } catch (err) {
    if (!isDefinitiveTelegramRejection(err)) {
      for (const attachment of ready) {
        recordTelegramAttachmentSend(attachment, { phase: "unknown" });
        releaseAttachmentData(input, attachment);
      }
      input.logger.warn(`${strategy.label} media group delivery outcome is unknown; not retrying`, {
        threadId: input.thread.id,
        messageId: assistantMessage.id,
        files: ready.length,
        fileIds: ready.map((attachment) => attachment.fileId),
        err: String(err),
      });
      return;
    }
    input.logger.warn(`failed to send ${strategy.label} media group; retrying files individually`, {
      threadId: input.thread.id,
      messageId: assistantMessage.id,
      files: ready.length,
      fileIds: ready.map((attachment) => attachment.fileId),
      err: String(err),
    });
    for (const attachment of ready) {
      await sendOneBufferedAttachment(input, assistantMessage, attachment, strategy);
    }
    return;
  }
  for (let index = 0; index < ready.length; index += 1) {
    recordTelegramAttachmentSend(ready[index]!, { phase: "confirmed", receipt: telegramDeliveryFromSent(sent[index]!) });
    releaseAttachmentData(input, ready[index]!);
  }
  for (const attachment of ready) {
    await rememberSentCreatedFileAttachment(input, assistantMessage, attachment).catch((error) => {
      input.logger.warn(`failed to persist delivered ${strategy.label}`, {
        threadId: input.thread.id,
        messageId: assistantMessage.id,
        fileId: attachment.fileId,
        telegramMessageId: attachment.telegramDelivery?.messageId,
        err: String(error),
      });
    });
  }
  input.logger.info(`${strategy.label} media group sent`, {
    threadId: input.thread.id,
    messageId: assistantMessage.id,
    files: ready.length,
    telegramMessages: sent.map((message) => message.message_id),
  });
}

async function sendOneBufferedAttachment(
  input: TurnInput,
  assistantMessage: MessageRow,
  attachment: CreatedFileAttachment,
  strategy: AttachmentSendStrategy,
): Promise<void> {
  let failure: unknown;
  try {
    const sent = await strategy.sendOne(input, attachment);
    recordTelegramAttachmentSend(attachment, { phase: "confirmed", receipt: telegramDeliveryFromSent(sent) });
    releaseAttachmentData(input, attachment);
    await rememberSentCreatedFileAttachment(input, assistantMessage, attachment);
    input.logger.info(`${strategy.label} sent`, {
      threadId: input.thread.id,
      messageId: assistantMessage.id,
      fileId: attachment.fileId,
      telegramMessageId: sent.message_id,
      name: attachment.name,
    });
    return;
  } catch (error) {
    failure = error;
  }
  if (attachment.telegramDelivery) {
    input.logger.warn(`failed to persist delivered ${strategy.label}`, {
      threadId: input.thread.id,
      messageId: assistantMessage.id,
      fileId: attachment.fileId,
      telegramMessageId: attachment.telegramDelivery.messageId,
      err: String(failure),
    });
    return;
  }
  if (!isDefinitiveTelegramRejection(failure)) {
    recordTelegramAttachmentSend(attachment, { phase: "unknown" });
    releaseAttachmentData(input, attachment);
    input.logger.warn(`${strategy.label} delivery outcome is unknown; not retrying`, {
      threadId: input.thread.id,
      messageId: assistantMessage.id,
      fileId: attachment.fileId,
      name: attachment.name,
      err: String(failure),
    });
    return;
  }
  if (strategy === voiceSendStrategy || (strategy === photoSendStrategy && attachment.photoFallback !== "none")) {
    try {
      const sent = await documentSendStrategy.sendOne(input, attachment);
      attachment.delivery = "document";
      recordTelegramAttachmentSend(attachment, { phase: "confirmed", receipt: telegramDeliveryFromSent(sent) });
      releaseAttachmentData(input, attachment);
      await rememberSentCreatedFileAttachment(input, assistantMessage, attachment);
      input.logger.info(`${strategy.label} sent as a document after rejection`, {
        threadId: input.thread.id,
        messageId: assistantMessage.id,
        fileId: attachment.fileId,
        telegramMessageId: sent.message_id,
        name: attachment.name,
      });
      return;
    } catch (error) {
      failure = error;
    }
  }
  const fallbackDelivery = telegramAttachmentDelivery(attachment);
  if (fallbackDelivery.phase === "confirmed") {
    input.logger.warn("failed to persist delivered created file attachment", {
      threadId: input.thread.id,
      messageId: assistantMessage.id,
      fileId: attachment.fileId,
      telegramMessageId: fallbackDelivery.receipt.messageId,
      err: String(failure),
    });
    return;
  }
  if (!isDefinitiveTelegramRejection(failure)) {
    recordTelegramAttachmentSend(attachment, { phase: "unknown" });
    releaseAttachmentData(input, attachment);
    input.logger.warn("created file attachment delivery outcome is unknown; not retrying", {
      threadId: input.thread.id,
      messageId: assistantMessage.id,
      fileId: attachment.fileId,
      name: attachment.name,
      err: String(failure),
    });
    return;
  }
  input.logger.warn(`failed to send ${strategy.label}`, {
    threadId: input.thread.id,
    messageId: assistantMessage.id,
    fileId: attachment.fileId,
    name: attachment.name,
    err: String(failure),
  });
  recordTelegramAttachmentSend(attachment, { phase: "rejected" });
  releaseAttachmentData(input, attachment);
  await removeUnresolvableUndeliveredAttachment(input, attachment);
}

function releaseAttachmentData(input: TurnInput, attachment: CreatedFileAttachment): void {
  if (attachment.telegramDelivery && input.deliveryTiming) {
    const elapsed = Date.now() - input.deliveryTiming.startedAt;
    input.deliveryTiming.firstFileMs ??= elapsed;
    input.deliveryTiming.lastFileMs = elapsed;
  }
  input.outgoingBuffers?.release(attachment);
  attachment.data = undefined;
}

function isDefinitiveTelegramRejection(error: unknown): boolean {
  // The bot transformer retries explicit flood-wait rejections. Transport and
  // 5xx failures reach this layer because acceptance is ambiguous: Telegram
  // has no idempotency key for media sends, so retrying could duplicate them.
  return error instanceof GrammyError
    && error.error_code >= 400
    && error.error_code < 500
    && error.error_code !== 429;
}

async function removeUnresolvableUndeliveredAttachment(
  input: TurnInput,
  attachment: CreatedFileAttachment,
): Promise<void> {
  if (attachment.telegramDelivery?.fileId) return;
  try {
    const stored = await input.repos.files.get(attachment.fileId);
    if (!stored) return;
    const sources = await input.repos.files.listSources(attachment.fileId);
    if (sources.length) return;
    await input.repos.files.deleteFile(attachment.fileId);
    input.logger.warn("removed undelivered attachment without a durable recovery source", {
      threadId: input.thread.id,
      fileId: attachment.fileId,
      name: attachment.name,
    });
  } catch (error) {
    input.logger.warn("failed to remove unresolvable undelivered attachment", {
      threadId: input.thread.id,
      fileId: attachment.fileId,
      name: attachment.name,
      error: String(error),
    });
  }
}

async function rememberSentCreatedFileAttachment(
  input: TurnInput,
  assistantMessage: MessageRow,
  attachment: CreatedFileAttachment,
): Promise<void> {
  await rememberTelegramDeliverySource(input, attachment);
  await retryAttachmentMetadataWrite(input, attachment, "message association", () =>
    writeVisibleDelivery(input, repos => repos.files.setMessageId(attachment.fileId, assistantMessage.id, {
      displayName: attachment.name,
      caption: attachment.caption ?? null,
    })));
}

async function persistRecoverableAttachments(
  input: TurnInput,
  assistantMessage: MessageRow,
  attachments: CreatedFileAttachment[],
): Promise<void> {
  for (const attachment of attachments) {
    const stored = await input.repos.files.get(attachment.fileId);
    if (!stored) {
      attachment.telegramDeliveryFailure = "source_unavailable";
      continue;
    }
    let loaded = false;
    try {
      const device = workspace(input.thread);
      if (device) {
        if (stored.user_id !== input.user.tg_id || stored.thread_id !== input.thread.id) throw new Error("Unexpected file owner.");
        await computerFilePath(input.repos.files, stored, device);
      } else {
        const load = async () => {
          if (input.resolveFile) return (await input.resolveFile(stored, input.signal)).bytes;
          if (input.fileResolver) return (await input.fileResolver.resolveFile(stored, input.signal)).bytes;
          throw new Error("Chat file resolution is unavailable.");
        };
        if (!attachment.data && input.outgoingBuffers) {
          await input.outgoingBuffers.load(attachment, load, input.signal);
          loaded = true;
        }
        const bytes = attachment.data ?? await input.outgoingBuffers?.readSpool(attachment, input.signal) ?? await load();
        if (bytes.length > MAX_FILE_BYTES) throw new Error("Attachment exceeds the local storage limit.");
        if (bytes.length !== stored.size || (stored.content_sha256 && sha256Hex(bytes) !== stored.content_sha256)) {
          throw new Error(`Attachment #${attachment.fileId} did not match its recorded bytes.`);
        }
        await retryAttachmentMetadataWrite(input, attachment, "durable source", async () => {
          const resolver = input.fileResolver ?? new FileResolver(input.repos.files, undefined, new LocalFileStore(input.config.FILE_STORAGE_PATH));
          await resolver.persistFile(stored, bytes, input.signal);
        });
      }
    } catch (error) {
      input.signal?.throwIfAborted();
      if (isAbortError(error)) throw error;
      attachment.telegramDeliveryFailure = "source_unavailable";
      input.logger.warn("failed to preserve outgoing attachment source", {
        fileId: attachment.fileId, threadId: input.thread.id, error: String(error),
      });
      continue;
    } finally { if (loaded) input.outgoingBuffers?.release(attachment); }
    const metadata = { displayName: attachment.name, caption: attachment.caption ?? null };
    await retryAttachmentMetadataWrite(input, attachment, "message association", () =>
      writeVisibleDelivery(input, repos =>
        stored.user_id === input.user.tg_id && stored.thread_id === input.thread.id
          ? repos.files.setMessageId(attachment.fileId, assistantMessage.id, metadata)
          : repos.files.attachToMessage(assistantMessage.id, attachment.fileId, metadata)));
  }
}

async function writeVisibleDelivery(
  input: TurnInput,
  write: (repos: Pick<TurnInput["repos"], "files" | "messages">) => Promise<void>,
): Promise<void> {
  if (input.turnRunId === undefined) return write(input.repos);
  await input.db.db.transaction(async tx => {
    // Recovery can terminalize an expired worker while its source reads drain.
    // Lock the run through the visible write so recovery either observes that
    // content or wins first and prevents any subsequent content from appearing.
    const active = await queryOne(tx, sql`
      select id from turn_runs where id = ${input.turnRunId}
        and user_id = ${input.user.tg_id} and thread_id = ${input.thread.id}
        and status in (${activeTurnStatuses})
      ${tx.dialect === "postgres" ? sql`for update` : sql``}
    `);
    if (!active) return;
    await write({ files: new FilesRepo(tx, createTextSearch(tx, tx.dialect)), messages: new MessagesRepo(tx) });
  });
}

async function rememberTelegramDeliverySource(input: TurnInput, attachment: CreatedFileAttachment): Promise<void> {
  const delivery = attachment.telegramDelivery;
  if (!delivery?.fileId) return;
  await retryAttachmentMetadataWrite(input, attachment, "Telegram source", () =>
    input.repos.files.rememberTelegramObservation(attachment.fileId, telegramFileSource({
      fileId: delivery.fileId!,
      fileUniqueId: delivery.fileUniqueId,
      mimeType: attachment.type === "image"
        ? attachment.delivery === "photo" ? "image/jpeg" : attachment.mimeType ?? null
        : null,
    }), {
      direction: "outbound",
      mediaKind: attachment.delivery ?? "document",
      telegramMessageId: delivery.messageId,
      refs: delivery.refs?.length
        ? delivery.refs
        : [{
          fileId: delivery.fileId!,
          fileUniqueId: delivery.fileUniqueId,
          primary: true,
        }],
    }));
}

async function retryAttachmentMetadataWrite(
  input: TurnInput,
  attachment: CreatedFileAttachment,
  label: string,
  write: () => Promise<unknown>,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      await write();
      return;
    } catch (error) {
      lastError = error;
      if (attempt === 1) {
        input.logger.warn(`retrying attachment ${label} write`, {
          threadId: input.thread.id,
          fileId: attachment.fileId,
          telegramMessageId: attachment.telegramDelivery?.messageId,
          err: String(error),
        });
      }
    }
  }
  throw lastError;
}

async function retryFinalizedAssistantContentWrite(
  input: TurnInput,
  messageId: number,
  write: () => Promise<void>,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await write();
      return;
    } catch (error) {
      lastError = error;
      input.logger.warn("finalized assistant content write failed", {
        threadId: input.thread.id,
        messageId,
        attempt,
        retrying: attempt < 3,
        err: String(error),
      });
      if (attempt < 3) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50 * 2 ** (attempt - 1)));
      }
    }
  }
  throw lastError;
}

type SentTelegramPhotoSize = { file_id?: string; file_unique_id?: string; width?: number; height?: number; file_size?: number };

type SentTelegramFileMessage = {
  message_id: number;
  document?: { file_id?: string; file_unique_id?: string; file_size?: number };
  voice?: { file_id?: string; file_unique_id?: string; file_size?: number };
  photo?: SentTelegramPhotoSize[];
};

function telegramDeliveryFromSent(sent: SentTelegramFileMessage): NonNullable<CreatedFileAttachment["telegramDelivery"]> {
  const file = sent.document ?? sent.voice;
  const fileRecord = file ?? largestTelegramPhoto(sent.photo);
  const refs = file
    ? file.file_id
      ? [{
        fileId: file.file_id,
        fileUniqueId: file.file_unique_id?.trim() || null,
        width: null,
        height: null,
        size: file.file_size ?? null,
        primary: true,
      }]
      : []
    : (sent.photo ?? []).flatMap((photo) => photo.file_id ? [{
      fileId: photo.file_id,
      fileUniqueId: photo.file_unique_id?.trim() || null,
      width: photo.width ?? null,
      height: photo.height ?? null,
      size: photo.file_size ?? null,
      primary: photo.file_id === fileRecord?.file_id,
    }] : []);
  return {
    messageId: sent.message_id,
    fileId: fileRecord?.file_id?.trim() || null,
    fileUniqueId: fileRecord?.file_unique_id?.trim() || null,
    refs,
  };
}

// grammY's Node types name its AbortSignal polyfill. The API accepts a native signal at runtime.
function telegramSignal(input: TurnInput): Parameters<Api["sendMessage"]>[3] {
  return input.signal as Parameters<Api["sendMessage"]>[3];
}

function withThreadFallback<T>(
  input: TurnInput,
  warn: { message: string; fields?: Record<string, unknown> },
  attempt: () => Promise<T>,
  fallback: () => Promise<T>,
): Promise<T> {
  return withThreadNotFoundFallback(
    {
      messageThreadId: input.messageThreadId,
      onFallback: () =>
        input.logger.warn(warn.message, {
          threadId: input.thread.id,
          topicId: input.messageThreadId,
          ...warn.fields,
        }),
    },
    () => { input.signal?.throwIfAborted(); return attempt(); },
    () => { input.signal?.throwIfAborted(); return fallback(); },
  );
}

function sendDocumentWithThreadFallback(
  input: TurnInput,
  attachment: CreatedFileAttachment,
): Promise<SentTelegramFileMessage> {
  return withThreadFallback(
    input,
    {
      message: "telegram topic send failed; retrying created file without message_thread_id",
      fields: { fileId: attachment.fileId },
    },
    () => input.api.sendDocument(input.chatId, attachmentInput(attachment), documentSendOptions(input.messageThreadId, attachment), telegramSignal(input)),
    () => input.api.sendDocument(input.chatId, attachmentInput(attachment), {
      ...documentSendOptions(undefined, attachment),
      caption: documentFallbackCaption(input.thread.title, attachment),
    }, telegramSignal(input)),
  );
}

function sendPhotoWithThreadFallback(
  input: TurnInput,
  attachment: CreatedFileAttachment,
): Promise<SentTelegramFileMessage> {
  return withThreadFallback(
    input,
    {
      message: "telegram topic send failed; retrying generated image photo without message_thread_id",
      fields: { fileId: attachment.fileId },
    },
    () => input.api.sendPhoto(input.chatId, attachmentInput(attachment), {
      ...threadOnlySendOptions(input.messageThreadId),
      caption: attachment.caption ?? undefined,
    }, telegramSignal(input)),
    () => input.api.sendPhoto(input.chatId, attachmentInput(attachment), {
      ...threadOnlySendOptions(undefined),
      caption: attachment.caption
        ? documentFallbackCaption(input.thread.title, attachment)
        : undefined,
    }, telegramSignal(input)),
  );
}

function sendDocumentMediaGroupWithThreadFallback(
  input: TurnInput,
  attachments: CreatedFileAttachment[],
): Promise<SentTelegramFileMessage[]> {
  return withThreadFallback(
    input,
    {
      message: "telegram topic send failed; retrying created file media group without message_thread_id",
      fields: { files: attachments.length, fileIds: attachments.map((attachment) => attachment.fileId) },
    },
    () => input.api.sendMediaGroup(input.chatId, documentMediaGroup(attachments), threadOnlySendOptions(input.messageThreadId), telegramSignal(input)),
    () => input.api.sendMediaGroup(input.chatId, documentMediaGroup(attachments, input.thread.title), threadOnlySendOptions(undefined), telegramSignal(input)),
  );
}

function sendPhotoMediaGroupWithThreadFallback(
  input: TurnInput,
  attachments: CreatedFileAttachment[],
): Promise<SentTelegramFileMessage[]> {
  return withThreadFallback(
    input,
    {
      message: "telegram topic send failed; retrying generated image photo media group without message_thread_id",
      fields: { files: attachments.length, fileIds: attachments.map((attachment) => attachment.fileId) },
    },
    () => input.api.sendMediaGroup(input.chatId, photoMediaGroup(attachments), threadOnlySendOptions(input.messageThreadId), telegramSignal(input)),
    () => input.api.sendMediaGroup(input.chatId, photoMediaGroup(attachments), threadOnlySendOptions(undefined), telegramSignal(input)),
  );
}

function documentSendOptions(
  messageThreadId: number | undefined,
  attachment: CreatedFileAttachment,
): Parameters<Api["sendDocument"]>[2] {
  return {
    message_thread_id: messageThreadId,
    caption: attachment.caption ?? undefined,
  };
}

function threadOnlySendOptions(messageThreadId: number | undefined): { message_thread_id: number | undefined } {
  return {
    message_thread_id: messageThreadId,
  };
}

function documentMediaGroup(
  attachments: CreatedFileAttachment[],
  fallbackThreadTitle?: string,
): Parameters<Api["sendMediaGroup"]>[1] {
  return attachments.map((attachment, index) => ({
    type: "document" as const,
    media: attachmentInput(attachment),
    caption: fallbackThreadTitle && index === 0
      ? documentFallbackCaption(fallbackThreadTitle, attachment)
      : attachment.caption ?? undefined,
  }));
}

function photoMediaGroup(
  attachments: CreatedFileAttachment[],
): Parameters<Api["sendMediaGroup"]>[1] {
  const combinedCaption = combinedPhotoCaption(attachments);
  return attachments.map((attachment, index) => ({
    type: "photo" as const,
    media: attachmentInput(attachment),
    caption: index === 0 ? combinedCaption?.caption : undefined,
    parse_mode: index === 0 ? combinedCaption?.parseMode : undefined,
  }));
}

function combinedPhotoCaption(
  attachments: CreatedFileAttachment[],
): { caption: string; parseMode?: "HTML" } | undefined {
  const captions = attachments.flatMap((attachment, index) => {
    const caption = attachment.caption?.trim();
    return caption ? [{ index, caption }] : [];
  });
  if (!captions.length) return undefined;
  if (captions.length === 1 && captions[0]!.index === 0) {
    return { caption: truncateCaption(captions[0]!.caption) };
  }
  const combined = captions
    .map(({ index, caption }) => `Photo ${index + 1}: ${caption}`)
    .join("\n");
  return {
    caption: `<blockquote>${escapeHtml(truncateCaption(combined))}</blockquote>`,
    parseMode: "HTML",
  };
}

function truncateCaption(caption: string): string {
  const characters = Array.from(caption);
  if (characters.length <= TG_CAPTION_LIMIT) return caption;
  return `${characters.slice(0, TG_CAPTION_LIMIT - 3).join("")}...`;
}

function attachmentInput(attachment: CreatedFileAttachment): InputFile {
  if (attachment.data) return new InputFile(attachment.data, attachment.name);
  throw new Error(`Attachment ${attachment.name} has no in-memory data`);
}

function documentFallbackCaption(title: string, attachment: CreatedFileAttachment): string {
  const text = prefixPlainForThreadFallback(title, attachment.caption || attachment.name);
  return text.length <= TG_CAPTION_LIMIT ? text : `${text.slice(0, TG_CAPTION_LIMIT - 3)}...`;
}

function deliveredFile(file: CreatedFileAttachment) {
  return { id: file.fileId, type: file.type, name: file.name, inline: file.inline, delivery: file.delivery ?? "document" };
}

function attachmentPersistedText(attachments: CreatedFileAttachment[]): string {
  if (!attachments.length) return "";
  const generatedImages = attachments.filter((attachment) => attachment.origin === "generated_image");
  const files = attachments;
  const names = files.map((file) => file.caption?.trim() || file.name).filter(Boolean).join(", ");
  if (generatedImages.length === files.length) return `Generated image: ${names}`;
  return `Attached file${files.length === 1 ? "" : "s"}: ${names}`;
}

function largestTelegramPhoto(photos: SentTelegramPhotoSize[] | undefined): SentTelegramPhotoSize | undefined {
  if (!photos?.length) return undefined;
  return [...photos].sort((left, right) => telegramPhotoScore(right) - telegramPhotoScore(left))[0];
}

function telegramPhotoScore(photo: SentTelegramPhotoSize): number {
  const size = typeof photo.file_size === "number" && Number.isFinite(photo.file_size) ? photo.file_size : 0;
  const width = typeof photo.width === "number" && Number.isFinite(photo.width) ? photo.width : 0;
  const height = typeof photo.height === "number" && Number.isFinite(photo.height) ? photo.height : 0;
  return Math.max(size, width * height);
}

async function sendRichWithFallback(
  input: TurnInput,
  rich: InputRichMessage,
  keyboard?: InlineKeyboardMarkup,
): Promise<SentTelegramFileMessage[]> {
  const markdown = rich.markdown ?? rich.html ?? "";
  try {
    const sent = await sendRichMessageWithThreadFallback(input, rich, keyboard);
    return [sent];
  } catch (err) {
    if (!isRichParseError(err)) throw err;
    input.logger.debug("rich message parse failed; trying repaired variants", {
      threadId: input.thread.id,
      err: String(err),
    });
  }

  for (const variant of variantsForRichRetry(markdown)) {
    try {
      const sent = await sendRichMessageWithThreadFallback(input, variant, keyboard);
      return [sent];
    } catch (err) {
      if (!isRichParseError(err)) throw err;
      input.logger.debug("rich message repaired variant failed", {
        threadId: input.thread.id,
        err: String(err),
      });
    }
  }

  input.logger.error("all rich message repair attempts failed; falling back to plain sendMessage", {
    threadId: input.thread.id,
    chars: markdown.length,
  });
  const ids: number[] = [];
  for (const chunk of splitPlainText(markdown)) {
    const sent = await sendPlainWithThreadFallback(input, chunk, { reply_markup: ids.length ? undefined : keyboard });
    ids.push(sent.message_id);
  }
  input.logger.info("plain fallback messages sent", { threadId: input.thread.id, messages: ids.length });
  return ids.map((message_id) => ({ message_id }));
}

function sendRichMessageWithThreadFallback(
  input: TurnInput,
  rich: InputRichMessage,
  keyboard?: InlineKeyboardMarkup,
): Promise<SentTelegramFileMessage> {
  return withThreadFallback(
    input,
    { message: "telegram topic send failed; retrying final rich message without message_thread_id" },
    () => sendRich(input.api, {
      chat_id: input.chatId,
      reply_markup: keyboard,
      message_thread_id: input.messageThreadId,
      rich_message: rich,
    }, input.signal),
    () => sendRich(input.api, {
      chat_id: input.chatId,
      // URL buttons still target the original thread. Only callbacks depend on the topic.
      reply_markup: urlKeyboard(keyboard) ? keyboard : undefined,
      rich_message: prefixRichForThreadFallback(fallbackTitle(input, !!keyboard && !urlKeyboard(keyboard)), rich),
    }, input.signal),
  );
}

function urlKeyboard(keyboard?: InlineKeyboardMarkup) {
  return !!keyboard?.inline_keyboard.length && keyboard.inline_keyboard.every(row => row.length > 0 && row.every(button => "url" in button));
}

function canAnswerOnWeb(input: TurnInput) {
  return input.config.WEB_ENABLED && !!input.config.WEB_PUBLIC_URL;
}

function fallbackTitle(input: TurnInput, question: boolean) {
  if (!question) return input.thread.title;
  return input.thread.title + " · " + input.t(canAnswerOnWeb(input) ? "question-fallback" : "question-undeliverable");
}

export function sendPlainWithThreadFallback(
  input: TurnInput,
  text: string,
  other: Parameters<Api["sendMessage"]>[2] = {},
  question = !!other.reply_markup,
): Promise<{ message_id: number; questionUnavailable?: boolean }> {
  const keepUrl = other.reply_markup && "inline_keyboard" in other.reply_markup && urlKeyboard(other.reply_markup);
  const send = async (fallback: boolean) => {
    const prefix = fallback ? prefixPlainForThreadFallback(fallbackTitle(input, question && !keepUrl), "", other.parse_mode === "HTML") : "";
    let first: { message_id: number } | undefined;
    for (const part of splitPlainText(text, TG_MESSAGE_LIMIT - prefix.length)) {
      input.signal?.throwIfAborted();
      const sent = await input.api.sendMessage(input.chatId, prefix + part, {
        ...other,
        message_thread_id: fallback ? undefined : input.messageThreadId,
        reply_markup: first || (fallback && !keepUrl) ? undefined : other.reply_markup,
      }, telegramSignal(input));
      first ??= sent;
    }
    return fallback && question && !canAnswerOnWeb(input) ? { ...first!, questionUnavailable: true } : first!;
  };
  return withThreadFallback(
    input,
    { message: "telegram topic send failed; retrying plain message without message_thread_id" },
    () => send(false), () => send(true),
  );
}

function splitPlainText(text: string, max = TG_MESSAGE_LIMIT): string[] {
  if (max < 2) throw new Error("Telegram topic prefix is too long.");
  if (text.length <= max) return [text || " "];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const head = rest.slice(0, max);
    const cut = Math.max(head.lastIndexOf("\n\n"), head.lastIndexOf("\n"), head.lastIndexOf(" "));
    const end = cut > max * MIN_SPLIT_RATIO ? cut : /[\uD800-\uDBFF]$/.test(head) ? max - 1 : max;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

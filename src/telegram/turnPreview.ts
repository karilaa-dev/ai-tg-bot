import type { Api } from "grammy";
import type { ThinkingDelivery, TurnInput } from "../ai/types.js";
import { sendFinalThinkingVisible } from "../ai/responseDelivery.js";
import { DraftStreamer } from "./draftStreamer.js";
import { PreviewQueue } from "./previewQueue.js";
import { renderProgress, variantsForRichRetry } from "./render.js";
import { editRich, isRichParseError, prefixPlainForThreadFallback, prefixRichForThreadFallback, withThreadNotFoundFallback } from "./richApi.js";

/** Keep the composer free during reasoning and tools. Only answer text uses
 * Telegram's native animated draft and its stopped_message_generation route. */
export class TurnPreview {
  private progress: ProgressMessage;
  private answer?: DraftStreamer;
  private stopped = false;

  constructor(private readonly input: TurnInput, private readonly startedAt: number) {
    this.progress = new ProgressMessage(input);
  }

  start(): void {
    if (!this.stopped) this.progress.start();
  }

  update({ thinkingMd, answerMd }: { thinkingMd: string; answerMd: string }): void {
    if (this.stopped) return;
    if (answerMd.trim()) {
      this.startAnswer().update(answerMd);
      return;
    }
    if (this.answer) {
      // Steering or another tool invalidated a provisional answer. A new real
      // message dismisses Telegram's draft without waiting for its expiry.
      this.answer.stop();
      this.answer = undefined;
      this.progress = new ProgressMessage(this.input);
      this.progress.start();
    }
    this.progress.update(thinkingMd);
  }

  private startAnswer(): DraftStreamer {
    if (!this.answer) {
      const ready = this.progress.remove(true);
      const { api, chatId, messageThreadId, thread, config, onCancel } = this.input;
      this.answer = new DraftStreamer({
        api, chatId, messageThreadId, threadTitle: thread.title,
        updateMs: config.DRAFT_UPDATE_MS, onStop: onCancel, ready,
      });
    }
    return this.answer;
  }

  async finish(frame?: { thinkingMd: string; answerMd: string }): Promise<ThinkingDelivery | undefined> {
    if (!frame || this.stopped) {
      await this.stop();
      return undefined;
    }
    await this.progress.remove(true);
    this.input.signal?.throwIfAborted();
    const messageIds = await sendFinalThinkingVisible(this.input, frame.thinkingMd, Date.now() - this.startedAt);
    this.input.signal?.throwIfAborted();
    // Some models supply the entire answer in a successful prepare_response.
    // Only preview that text after validation, never the partial tool arguments.
    if (frame.answerMd.trim()) await this.startAnswer().finish(frame.answerMd);
    else this.answer?.stop();
    return { handled: true, messageIds };
  }

  stop(): Promise<void> {
    this.stopped = true;
    this.answer?.stop();
    return this.progress.remove(false);
  }
}

class ProgressMessage {
  private queue?: PreviewQueue;
  private readonly keyboard;
  private opening?: Promise<number | undefined>;
  private cleanup?: Promise<void>;
  private fallback = false;

  constructor(private readonly input: TurnInput) {
    const { turnRunId } = input;
    this.keyboard = turnRunId === undefined ? undefined
      : { inline_keyboard: [[{ text: input.t("turn-stop-button"), callback_data: `turn:stop:${turnRunId}` }]] };
  }

  start(): void {
    const { api, chatId, messageThreadId, thread, t, logger } = this.input;
    const text = t("thinking-placeholder");
    // Let the initial send settle even on Stop so we can remove the right message.
    const signal = AbortSignal.timeout(5_000) as Parameters<Api["sendMessage"]>[3];
    const options = { reply_markup: this.keyboard, disable_notification: true };
    this.opening = withThreadNotFoundFallback(
      { messageThreadId, onFallback: () => { this.fallback = true; } },
      () => api.sendMessage(chatId, text, { ...options, message_thread_id: messageThreadId }, signal),
      () => api.sendMessage(chatId, prefixPlainForThreadFallback(thread.title, text), options, signal),
    ).then(message => message.message_id).catch(error => {
      logger.warn("telegram preview unavailable", { threadId: thread.id, error: String(error) });
      return undefined;
    });
    this.queue = PreviewQueue.progress(api, chatId, (text, signal) => this.edit(text, signal), this.opening);
  }

  update(thinking: string): void {
    if (thinking.trim()) this.queue?.update(thinking);
  }

  private async edit(thinking: string, signal: AbortSignal): Promise<void> {
    const messageId = await this.opening;
    if (!messageId || signal.aborted) return;
    const { api, chatId, thread, t } = this.input;
    const progress = renderProgress(thinking, t);
    const rich = this.fallback ? prefixRichForThreadFallback(thread.title, progress) : progress;
    const options = { chat_id: chatId, message_id: messageId, reply_markup: this.keyboard };
    try {
      await editRich(api, { ...options, rich_message: rich }, signal);
    } catch (error) {
      if (!isRichParseError(error) || !rich.markdown || signal.aborted) throw error;
      const retry = variantsForRichRetry(rich.markdown)[1];
      if (retry) await editRich(api, { ...options, rich_message: retry }, signal);
    }
  }

  remove(completed: boolean): Promise<void> {
    this.queue?.stop();
    return this.cleanup ??= this.clear(completed);
  }

  private async clear(completed: boolean): Promise<void> {
    const messageId = await this.opening;
    if (!messageId) return;
    const { api, chatId, thread, logger, t } = this.input;
    try {
      await api.deleteMessage(chatId, messageId, AbortSignal.timeout(3_000) as Parameters<Api["deleteMessage"]>[2]);
    } catch (error) {
      // If deletion is unavailable, replace the provisional text and remove Stop.
      const status = this.input.signal?.aborted ? "draft-stopped" : completed ? "thinking-done" : "thinking-incomplete";
      try {
        await api.editMessageText(chatId, messageId, t(status), { reply_markup: { inline_keyboard: [] } },
          AbortSignal.timeout(2_000) as Parameters<Api["editMessageText"]>[4]);
      } catch (editError) {
        logger.warn("failed to clear telegram preview", { threadId: thread.id, messageId, error: String(error), editError: String(editError) });
      }
    }
  }
}

import type { MessageGenerationStopped } from "grammy/types";
import { PreviewQueue } from "./previewQueue.js";
import { isRichParseError, isThreadNotFound, prefixRichForThreadFallback, sendRichDraft, type InputRichMessage, type RawRichApi } from "./richApi.js";
import { renderAnswerDraft, variantsForRichRetry } from "./render.js";

const maxDraftId = 0x7fffffff;
let lastDraftId = (Date.now() & maxDraftId) || 1;
const activeDrafts = new WeakMap<RawRichApi, Map<string, DraftStreamer>>();

interface DraftStreamerOptions {
  api: RawRichApi;
  chatId: number;
  messageThreadId?: number;
  threadTitle?: string;
  updateMs: number;
  onStop?: () => Promise<boolean>;
  ready?: Promise<void>;
}

/** Native drafts are reserved for the answer. Never refresh an idle draft. */
export class DraftStreamer {
  private readonly draftId: number;
  private readonly queue: PreviewQueue;
  private threadUnavailable = false;

  constructor(private readonly options: DraftStreamerOptions) {
    lastDraftId = lastDraftId >= maxDraftId ? 1 : lastDraftId + 1;
    this.draftId = lastDraftId;
    this.queue = new PreviewQueue((text, signal) => this.send(renderAnswerDraft(text), signal), options.updateMs, options.ready);
  }

  static async stopGeneration(api: RawRichApi, stopped: MessageGenerationStopped): Promise<boolean> {
    const streamer = activeDrafts.get(api)?.get(String(stopped.draft_id));
    if (!streamer || stopped.chat.type !== "private" || stopped.chat.id !== streamer.options.chatId) return false;
    const topicId = streamer.threadUnavailable ? undefined : streamer.options.messageThreadId;
    if ((stopped.message_thread_id ?? 1) !== (topicId ?? 1)) return false;
    streamer.stop();
    return await streamer.options.onStop?.() ?? false;
  }

  update(text: string): void {
    if (text.trim()) this.queue.update(text);
  }

  finish(text?: string): Promise<void> {
    return this.queue.finish(text);
  }

  stop(): void {
    this.queue.stop();
    activeDrafts.get(this.options.api)?.delete(String(this.draftId));
  }

  private async send(payload: InputRichMessage, signal: AbortSignal): Promise<boolean> {
    const { api, chatId, messageThreadId, threadTitle, onStop } = this.options;
    if (onStop) {
      let drafts = activeDrafts.get(api);
      if (!drafts) activeDrafts.set(api, drafts = new Map());
      drafts.set(String(this.draftId), this);
    }
    const send = (rich: InputRichMessage) => sendRichDraft(api, {
      chat_id: chatId,
      message_thread_id: this.threadUnavailable ? undefined : messageThreadId,
      draft_id: this.draftId,
      rich_message: this.threadUnavailable && threadTitle ? prefixRichForThreadFallback(threadTitle, rich) : rich,
      can_stop: Boolean(onStop),
    }, signal);
    try {
      return await send(payload);
    } catch (error) {
      if (signal.aborted) return false;
      if (messageThreadId && !this.threadUnavailable && isThreadNotFound(error)) {
        this.threadUnavailable = true;
        return send(payload);
      }
      if (isRichParseError(error) && payload.markdown) {
        const retry = variantsForRichRetry(payload.markdown)[1];
        if (retry) return send(retry);
      }
      throw error;
    }
  }
}

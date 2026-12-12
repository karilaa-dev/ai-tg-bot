import { GrammyError } from "grammy";

const progressIntervalMs = 2_000;
const chatLimits = new WeakMap<object, Map<number, number>>();
const previewSignals = new WeakSet<AbortSignal>();

export function isPreviewRequest(signal: unknown): boolean {
  return signal instanceof AbortSignal && previewSignals.has(signal);
}

type WritePreview = (text: string, signal: AbortSignal) => Promise<unknown>;

/** Serialize preview writes and keep only the newest content during a delay. */
export class PreviewQueue {
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private sending?: Promise<void>;
  private chat?: { limits: Map<number, number>; id: number };
  private nextAt = 0;
  private pending?: string;
  private last?: string;

  constructor(
    private readonly send: WritePreview,
    private readonly intervalMs: number,
    ready?: Promise<void>,
  ) {
    // A slow placeholder request must not replay the first token after the
    // rest of the answer has arrived, or dismiss an already live draft.
    if (ready) this.waitFor(ready);
  }

  static progress(api: object, chatId: number, send: WritePreview, ready?: Promise<unknown>): PreviewQueue {
    // Telegram topics share a chat. Reclaim expired reservations lazily.
    const limits = chatLimits.get(api) ?? new Map();
    chatLimits.set(api, limits);
    const now = Date.now();
    for (const [id, until] of limits) if (until <= now) limits.delete(id);
    const queue = new PreviewQueue(send, progressIntervalMs);
    queue.chat = { limits, id: chatId };
    if (ready) queue.waitFor(ready.then(() => queue.defer(progressIntervalMs)));
    else queue.defer(progressIntervalMs);
    return queue;
  }

  update(text: string): void {
    if (this.controller.signal.aborted) return;
    this.pending = text;
    this.pump();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.pending = undefined;
    this.controller.abort();
  }

  /** Finish any in-flight writes. Never wait out a flood delay before delivery. */
  async finish(text?: string): Promise<void> {
    if (text) this.update(text);
    while (this.sending) await this.sending;
    this.stop();
  }

  private defer(ms: number): void {
    this.nextAt = Date.now() + ms;
    if (this.chat) {
      const { limits, id } = this.chat;
      limits.set(id, Math.max(limits.get(id) ?? 0, this.nextAt));
    }
  }

  private pump(): void {
    if (this.timer || this.sending || this.pending === undefined || this.controller.signal.aborted) return;
    if (this.pending === this.last) {
      this.pending = undefined;
      return;
    }
    const shared = this.chat?.limits.get(this.chat.id) ?? 0;
    const delay = Math.max(this.nextAt, shared) - Date.now();
    if (delay > 0) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.pump();
      }, delay);
      return;
    }
    this.defer(this.intervalMs);
    const text = this.pending;
    this.pending = undefined;
    this.waitFor(this.write(text));
  }

  private waitFor(request: Promise<void>): void {
    this.sending = request.finally(() => {
      this.sending = undefined;
      this.pump();
    });
  }

  private async write(text: string): Promise<void> {
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(5_000)]);
      previewSignals.add(signal);
      await this.send(text, signal);
      this.last = text;
    } catch (error) {
      if (error instanceof GrammyError && error.error_code === 429) {
        const retryMs = (error.parameters.retry_after ?? 1) * 1_000 + 100;
        this.defer(Math.max(this.intervalMs, retryMs));
        if (!this.controller.signal.aborted) this.pending ??= text;
      }
      // Other preview failures are superseded by the next update or final reply.
    }
  }
}

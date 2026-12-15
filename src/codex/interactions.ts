import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { sendPlainWithThreadFallback } from "../ai/responseDelivery.js";
import type { TurnInput } from "../ai/types.js";
import type { ImageGeneration } from "../ai/tools/types.js";
import { raceWithAbort } from "../files/cancel.js";
import { withoutChatFileMarkers } from "../files/contextMarker.js";
import type { TurnRunMessage } from "../db/repos/turnRuns.js";
import { additionalContext, userInput } from "./inputs.js";
import { CodexRpc, RpcError, type Params } from "./rpc.js";
import type { ThreadBridge } from "./threadBridge.js";

const questions = z.array(z.object({
  id: z.string().min(1), question: z.string().min(1), isSecret: z.boolean(),
  options: z.array(z.object({ label: z.string(), description: z.string() })).nullish(),
})).min(1);
const asyncQuestions = z.array(z.object({ title: z.string(), options: z.array(z.string()).nullish() }));
type Choice = { label: string; description?: string };
type Pending = { after: number; resolve(reply?: TurnRunMessage): void };

function answer(text: string, options: Choice[]) {
  // Button replies carry the literal label, which can itself be a number.
  if (options.some(option => option.label === text)) return text;
  const index = /^[1-9]\d*$/.test(text) ? Number(text) - 1 : -1;
  return options[index]?.label ?? text;
}

/** The normal durable intake queue owns both corrections and question replies.
 * Do not consume messages from a different run, user, thread or fork barrier. */
export class Interactions {
  private pending?: Pending;
  private prompts = Promise.resolve();
  private pump?: Promise<void>;
  private readonly done = new AbortController();
  private readonly signal: AbortSignal;
  private active = false;
  private turnId = "";
  readonly failed = new AbortController();

  constructor(
    private readonly rpc: CodexRpc,
    private readonly threadId: string,
    private readonly input: TurnInput,
    private readonly bridge: ThreadBridge,
    private readonly imageGeneration: ImageGeneration,
    private readonly nativeVideo: boolean,
    private readonly onCorrection: () => void,
    signal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([signal, this.done.signal, this.failed.signal, rpc.signal]);
  }

  start(turnId: string) {
    this.turnId = turnId;
    this.active = true;
    if (this.input.steering) this.pump = this.poll().catch(error => {
      if (!this.signal.aborted) this.failed.abort(error);
    });
  }

  async stop(final: boolean) {
    this.active = false;
    this.done.abort();
    await this.pump;
    await this.prompts;
    if (final) await this.input.steering?.pending(true);
  }

  private async publish(title: string, choices: Choice[] = [], asynchronous = false) {
    this.signal.throwIfAborted();
    // Native questions and notices bypass the final answer presenter.
    title = withoutChatFileMarkers(title);
    if (!title.trim()) return;
    choices = choices.map(({ label, description }) => ({
      label: withoutChatFileMarkers(label),
      description: description && withoutChatFileMarkers(description),
    })).filter(option => option.label.trim());
    const text = [title, ...choices.map((option, i) =>
      `${i + 1}. ${option.label}${option.description ? " — " + option.description : ""}`)].join("\n");
    const { input } = this;
    const options = choices.map(choice => choice.label).filter(label => label.trim() && label.length <= 512).slice(0, 12);
    const content = { text, ...(options.length && { question: { options, async: asynchronous } }) };
    const message = await input.repos.messages.insert({
      threadId: input.thread.id, role: "assistant", kind: options.length ? "question" : "text", content, textPlain: text,
    });
    let telegramId: number | null = null;
    const dismiss = async () => {
      if (!options.length) return;
      // A stopped or auto-resolved prompt may still be the newest message.
      // Retain its readable transcript and withdraw its reply actions.
      await input.repos.messages.setDeliveryContent({
        messageId: message.id, textPlain: text, content: { text }, tgMessageId: telegramId,
      });
      if (telegramId) {
        await input.api.editMessageReplyMarkup(input.chatId, telegramId, {},
          AbortSignal.timeout(2_000) as Parameters<typeof input.api.editMessageReplyMarkup>[3]).catch(() => undefined);
      }
    };
    // Persist first so the web client can answer even if its Telegram mirror is offline.
    try {
      const sent = await sendPlainWithThreadFallback(input, text.slice(0, 4000), options.length ? {
        reply_markup: { inline_keyboard: options.map((label, i) => [
          { text: Array.from(label).slice(0, 64).join(""), callback_data: `cq:${message.id}:${i}` },
        ]) },
      } : {});
      if (sent.message_id > 0) {
        telegramId = sent.message_id;
        await input.repos.messages.setDeliveryContent({
          messageId: message.id, textPlain: text, content, tgMessageId: telegramId,
        });
      }
    } catch (error) {
      if (input.origin !== "web") {
        if (!asynchronous) await dismiss();
        throw error;
      }
      input.logger.warn("Telegram mirror of Codex question unavailable", { messageId: message.id });
    }
    return { id: message.id, dismiss, choices };
  }

  // Async questions and notices do not block model execution. A later reply
  // goes to turn/steer while active or starts the next ordinary turn.
  async announce(item: Params) {
    const parsed = asyncQuestions.safeParse(item.questions);
    if (parsed.success && parsed.data.length) {
      const list = parsed.data;
      if (list.length === 1) {
        await this.publish(list[0].title, list[0].options?.map(label => ({ label })), true);
      } else {
        const titles = list.map((question, index) => `${index + 1}. ${question.title}`);
        const choices = list.flatMap((question, index) => (question.options ?? []).map(label =>
          ({ label: `${index + 1}. ${label}` })));
        await this.publish(titles.join("\n"), choices, true);
      }
    } else if (typeof item.text === "string" && item.text.trim()) {
      await this.publish(item.text);
    }
  }

  request(params: Params, cancelled: AbortSignal) {
    const result = this.prompts.then(async () => {
      const list = questions.parse(params.questions);
      // Plain chat messages are durable. Never ask a user to enter a secret here.
      if (list.some(q => q.isSecret)) return { answers: {} };
      const answers: Record<string, { answers: string[] }> = Object.create(null);
      const timeout = typeof params.autoResolutionMs === "number" && params.autoResolutionMs > 0
        ? params.autoResolutionMs : 15 * 60_000;
      const signal = AbortSignal.any([this.signal, cancelled, AbortSignal.timeout(timeout)]);
      for (const question of list) {
        if (signal.aborted || !this.input.steering || this.input.steering.available?.() === false) break;
        let resolve!: Pending["resolve"];
        const waiting = new Promise<TurnRunMessage | undefined>(done => { resolve = done; });
        const prompt = this.pending = { after: Infinity, resolve };
        try {
          const published = await this.publish(question.question, question.options ?? []);
          if (!published) break;
          prompt.after = published.id;
          const reply = this.input.steering.available?.() !== false
            ? await raceWithAbort(waiting, signal).catch(() => undefined) : undefined;
          // Pause intake during delivery or dismissal. Only the winner of the
          // timeout race may mark a reply as consumed in the durable queue.
          prompt.after = Infinity;
          if (!reply) {
            await published.dismiss();
            break;
          }
          await this.applied(reply, false);
          answers[question.id] = { answers: [answer(reply.message.text_plain.trim(), published.choices)] };
        } finally {
          if (this.pending === prompt) this.pending = undefined;
        }
      }
      return { answers };
    });
    this.prompts = result.then(() => undefined, () => undefined);
    return result;
  }

  private async poll() {
    while (this.active && !this.signal.aborted) {
      const pending = await this.input.steering!.pending(false);
      // A compaction barrier can close intake after the question was displayed.
      // Later answers have to stay queued behind it, so stop waiting for them.
      if (!pending.length && this.pending && this.input.steering!.available?.() === false) this.pending.resolve();
      for (const child of pending) {
        if (!this.active || this.signal.aborted) return;
        if (!await this.consume(child)) break;
      }
      await delay(400, undefined, { signal: this.signal });
    }
  }

  private async consume(child: TurnRunMessage) {
    const { bridge } = this;
    const { message, run } = child;
    const prompt = this.pending;
    if (prompt?.after === Infinity) return false;
    if (prompt && message.id > prompt.after && message.kind === "text" && message.text_plain.trim()) {
      prompt.resolve(child);
      return false;
    }
    const update = await userInput(bridge, message, this.signal);
    try {
      const result = await this.rpc.request("turn/steer", {
        threadId: this.threadId, expectedTurnId: this.turnId, ...update,
        additionalContext: await additionalContext(bridge, this.imageGeneration, this.nativeVideo, { messageId: message.id, origin: run.origin }),
      }, this.signal);
      if (result.turnId !== this.turnId) throw new Error("Codex steered a different turn.");
    } catch (error) {
      // Completion can race the RPC. Unaccepted messages remain queued.
      if (error instanceof RpcError) { prompt?.resolve(); return false; }
      throw error;
    }
    this.onCorrection();
    await this.applied(child, true);
    if (prompt && message.id > prompt.after) prompt.resolve();
    return !prompt;
  }

  private async applied({ message, run }: TurnRunMessage, reset: boolean) {
    const { input, bridge } = this;
    await input.steering!.applied(run.id, this.turnId);
    input.replyOrigin = run.origin;
    input.userMessageId = message.id;
    await bridge.applySteering(message.id, run.origin, reset);
    input.outgoingBuffers = bridge.outgoingBuffers;
  }
}

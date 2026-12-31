import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { questionsEnabled, interactiveQuestion, questionText, type QuestionItem } from "../application/question.js";
import { telegramQuestion } from "../telegram/question.js";
import { sendPlainWithThreadFallback } from "../ai/responseDelivery.js";
import type { TurnInput } from "../ai/types.js";
import { raceWithAbort } from "../files/cancel.js";
import { withoutChatFileMarkers } from "../files/contextMarker.js";
import { asRecord } from "../util/records.js";
import { turnMessageContent, type TurnRunMessage } from "../db/repos/turnRuns.js";
import { additionalContext, MediaPreparationError, type TurnCapabilities, userInput } from "./inputs.js";
import { CodexRpc, RpcError, type Params } from "./rpc.js";
import type { ThreadBridge } from "./threadBridge.js";

const questions = z.array(z.object({
  id: z.string().min(1), question: z.string().min(1), isSecret: z.boolean(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).nullish(),
})).min(1);
const asyncQuestions = z.array(z.object({ title: z.string(), options: z.array(z.string()).nullish() }));
type Reply = { child: TurnRunMessage; text: string; steered: boolean };
type Pending = { after: number; resolve(reply?: Reply): void };

function answersFor(text: string, { choices, multiple }: QuestionItem) {
  // A label can itself be a number or include a comma. Split a multi-select
  // only when every part is an unambiguous choice. Preserve free text intact.
  const labels = new Set(choices.map(choice => choice.label));
  if (labels.has(text)) return [text];
  if (multiple && !choices.some(choice => choice.label.includes(","))) {
    const parts = text.split(/,\s*/);
    if (parts.every(part => labels.has(part))) return parts;
  }
  const index = /^[1-9]\d*$/.test(text) ? Number(text) - 1 : -1;
  return [choices[index]?.label ?? text];
}

export async function steerTurn(rpc: CodexRpc, threadId: string, turnId: string, update: Params, signal: AbortSignal) {
  const result = await rpc.request("turn/steer", { threadId, expectedTurnId: turnId, ...update }, signal);
  if (result.turnId !== turnId) throw new Error("Codex steered a different turn.");
}

/** The normal durable intake queue owns both corrections and question replies.
 * Do not consume messages from a different run, user, thread or fork barrier. */
export class Interactions {
  private pending?: Pending;
  private prompts = Promise.resolve();
  private mutations = Promise.resolve();
  private deferred = false;

  // A tool dispatched as soon as turn/steer succeeds must see the new
  // outgoing queue. Also finish any previous mutation before disposing it.
  ordered<T>(run: () => Promise<T>) {
    const task = this.mutations.then(run);
    this.mutations = task.then(() => undefined, () => undefined);
    return task;
  }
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
    private readonly capabilities: TurnCapabilities,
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

  private async publish(items: QuestionItem[], asynchronous = false, notice = false, signal = this.signal) {
    signal.throwIfAborted();
    // Native questions and notices bypass the final answer presenter.
    const cleaned: QuestionItem[] = items.map(item => ({
      title: withoutChatFileMarkers(item.title).trim(),
      choices: item.choices.map(({ label, description }) => ({
        label: withoutChatFileMarkers(label).trim(),
        description: description && withoutChatFileMarkers(description),
      })).filter(option => option.label),
    })).filter(item => item.title);
    if (!cleaned.length) return;
    const question = !notice && interactiveQuestion(cleaned, asynchronous);
    const text = questionText(question ? question.items : cleaned);
    if (this.bridge.withholdFileRequest(text)) return;
    const { input } = this;
    const content = { text, ...(question && { question }), ...(notice && { notice }) };
    const message = await input.repos.messages.insert({
      threadId: input.thread.id, role: "assistant", kind: question ? "question" : "text", content, textPlain: text,
    });
    if (notice) input.asyncNoticeId = message.id;
    if (question && asynchronous) {
      input.asyncQuestionId = message.id;
      input.onDraft?.({ text: "", thinking: "" });
    }
    let telegramId: number | null = null;
    const withdraw = (id: number) => input.api.editMessageReplyMarkup(input.chatId, id, {},
      AbortSignal.timeout(2_000) as Parameters<typeof input.api.editMessageReplyMarkup>[3]).catch(() => undefined);
    const dismiss = async () => {
      if (!question) return;
      // A stopped or auto-resolved prompt may still be the newest message.
      // Retain its readable transcript and withdraw its reply actions.
      await input.repos.messages.setDeliveryContent({
        messageId: message.id, textPlain: text, content: { text }, tgMessageId: telegramId,
      });
      if (telegramId) await withdraw(telegramId);
    };
    if (input.thread.device_workspace) return { id: message.id, dismiss, item: question ? question.items[0] : cleaned[0] };
    // Persist first so the web client can answer even if its Telegram mirror is offline.
    try {
      signal.throwIfAborted();
      const card = question ? telegramQuestion(message.id, question, input.t) : undefined;
      const delivery = sendPlainWithThreadFallback({ ...input, signal }, card?.text ?? text,
        card?.keyboard.inline_keyboard.length ? { reply_markup: card.keyboard } : {}, !!question);
      // Async questions stay open after /stop. Finish binding a successful
      // Telegram delivery even if cancellation releases the turn first.
      if (question && asynchronous) {
        const bind = delivery.then(async sent => {
          if (sent.questionUnavailable) return dismiss();
          if (sent.message_id > 0 && !await input.repos.messages.bindAsyncQuestion(message, sent.message_id)) {
            await withdraw(sent.message_id);
          }
        });
        await raceWithAbort(bind, signal);
      } else {
        const sent = await raceWithAbort(delivery, signal).catch(error => {
          if (signal.aborted && question) void delivery.then(sent => withdraw(sent.message_id)).catch(() => undefined);
          throw error;
        });
        if (sent.questionUnavailable) {
          await dismiss();
          return;
        }
        if (sent.message_id > 0) {
          telegramId = sent.message_id;
          await input.repos.messages.setDeliveryContent({
            messageId: message.id, textPlain: text, content, tgMessageId: telegramId,
          });
        }
      }
    } catch (error) {
      if (signal.aborted || input.origin !== "web") {
        if (!asynchronous) await dismiss();
        throw error;
      }
      input.logger.warn("Telegram mirror of Codex question unavailable", { messageId: message.id });
    }
    return { id: message.id, dismiss, item: question ? question.items[0] : cleaned[0] };
  }

  // Async questions and notices do not block model execution. A later reply
  // goes to turn/steer while active or starts the next ordinary turn.
  async announce(item: Params) {
    const parsed = asyncQuestions.safeParse(item.questions);
    if (parsed.success && parsed.data.length) {
      if (!questionsEnabled(this.input.config.CODEX_QUESTIONS_ENABLED, !!this.input.thread.device_workspace)) return;
      await this.publish(parsed.data.map(({ title, options }) => ({
        title, choices: (options ?? []).map(label => ({ label })),
      })), true);
    } else if (typeof item.text === "string" && item.text.trim()) {
      await this.publish([{ title: item.text, choices: [] }], true, true);
    }
  }

  request(params: Params, cancelled: AbortSignal) {
    if (!questionsEnabled(this.input.config.CODEX_QUESTIONS_ENABLED, !!this.input.thread.device_workspace)) return Promise.resolve({ answers: {} });
    const timeout = typeof params.autoResolutionMs === "number" && params.autoResolutionMs > 0
      ? params.autoResolutionMs : 15 * 60_000;
    const signal = AbortSignal.any([this.signal, cancelled, AbortSignal.timeout(timeout)]);
    let started = false;
    const result = this.prompts.then(async () => {
      started = true;
      const list = questions.parse(params.questions);
      // Plain chat messages are durable. Never ask a user to enter a secret here.
      if (list.some(q => q.isSecret)) return { answers: {} };
      const answers: Record<string, { answers: string[] }> = Object.create(null);
      for (const question of list) {
        if (signal.aborted || this.deferred || !this.input.steering || this.input.steering.available?.() === false) break;
        let resolve!: Pending["resolve"];
        const waiting = new Promise<Reply | undefined>(done => { resolve = done; });
        const prompt = this.pending = { after: Infinity, resolve };
        try {
          const published = await this.publish([{ title: question.question, choices: question.options ?? [] }], false, false, signal)
            .catch(error => { if (!signal.aborted) throw error; });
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
          const { child, text, steered } = reply;
          if (!steered) await this.applied(child, false);
          const content = asRecord(turnMessageContent(child.message));
          const values = content?.questionAnswers;
          const structured = published.item.multiple && content?.questionId === published.id && Array.isArray(values)
            && values.every(value => typeof value === "string" && value.trim()) && values.join(", ") === text;
          answers[question.id] = { answers: structured ? values : answersFor(text, published.item) };
        } finally {
          if (this.pending === prompt) this.pending = undefined;
        }
      }
      return { answers };
    });
    this.prompts = result.then(() => undefined, () => undefined);
    // Queued requests also expire while an earlier question is open.
    return raceWithAbort(result, signal).catch(error => {
      if (!signal.aborted) throw error;
      if (started) return result; // Finish withdrawal or commit the accepted reply.
      return { answers: {} };
    });
  }

  private async poll() {
    while (this.active && !this.deferred && !this.signal.aborted) {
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
    const { message } = child;
    const prompt = this.pending;
    if (prompt?.after === Infinity) return false;
    const questionId = asRecord(turnMessageContent(message))?.questionId;
    if (prompt && questionId !== undefined && questionId !== prompt.after) {
      // Preserve FIFO for an older reply. It cannot answer this request.
      this.deferred = true;
      prompt.resolve();
      return false;
    }
    if (prompt && message.id > prompt.after && message.kind === "text" && message.text_plain.trim()) {
      prompt.resolve({ child, text: message.text_plain.trim(), steered: false });
      return false;
    }
    const update = await userInput(bridge, message, this.signal, true).catch(error => {
      if (!(error instanceof MediaPreparationError)) throw error;
      this.input.logger.warn("Deferring media correction to the next turn", { messageId: message.id });
      this.deferred = true;
      prompt?.resolve();
    });
    if (!update) return false;
    return this.ordered(() => this.steer(child, update, prompt));
  }

  private async steer(child: TurnRunMessage, update: Awaited<ReturnType<typeof userInput>>, prompt?: Pending) {
    const { bridge } = this;
    const { message, run } = child;
    if (!this.active || this.signal.aborted || prompt !== this.pending || bridge.responseDraft.browserHandoff) return false;
    try {
      await steerTurn(this.rpc, this.threadId, this.turnId, {
        ...update,
        additionalContext: await additionalContext(bridge, this.capabilities, { messageId: message.id, origin: run.origin }),
      }, this.signal);
    } catch (error) {
      // Completion can race the RPC. Unaccepted messages remain queued.
      if (error instanceof RpcError) { prompt?.resolve(); return false; }
      throw error;
    }
    this.onCorrection();
    await this.applied(child, true);
    if (prompt && message.id > prompt.after) {
      // Steering delivers the file cards and marks the message applied. Also
      // answer the blocking request with just its submitted caption/choices.
      const content = asRecord(turnMessageContent(message));
      const text = content?.questionId === prompt.after && typeof content.webText === "string" && content.webText.trim();
      prompt.resolve(text ? { child, text, steered: true } : undefined);
    }
    return !prompt;
  }

  private async applied({ message, run }: TurnRunMessage, reset: boolean) {
    const { input, bridge } = this;
    await input.steering!.applied(run.id, this.turnId);
    // A real answer or correction starts a new response within the same turn.
    input.asyncQuestionId = undefined;
    input.asyncNoticeId = undefined;
    input.replyOrigin = run.origin;
    input.userMessageId = message.id;
    await bridge.applySteering(message.id, run.origin, reset);
    input.outgoingBuffers = bridge.outgoingBuffers;
  }
}

import { resolveOpenUiLanguage } from "../openui/language.js";
import { savedQuestion } from "../application/question.js";
import type { Api } from "grammy";
import type { TurnFrontend } from "../application/turnFrontend.js";
import type { TurnRunner } from "../ai/types.js";
import { TurnActivityCoordinator } from "../ai/turnActivity.js";
import type { Repos } from "../db/repos/index.js";
import { turnMessageContent, type TurnRunMessage } from "../db/repos/turnRuns.js";
import type { FileResolver } from "../files/resolver.js";
import type { Logger } from "../logger.js";
import { quietTelegramApi, mirrorWebMessage, replyToWebMessage } from "../web/telegram-mirror.js";
import { asRecord } from "../util/records.js";

export function telegramTurnFrontend(options: {
  api: Api; repos: Repos; logger: Logger; fileResolver: FileResolver; turnRunner: TurnRunner;
  syncThreadActivity?: ConstructorParameters<typeof TurnActivityCoordinator>[0]["syncThreadActivity"];
}): TurnFrontend {
  return {
    activity: new TurnActivityCoordinator(options),
    async run(input, { run, message }) {
      const { thread } = input;
      const api = run.origin === "web" ? quietTelegramApi(options.api) : options.api;
      // A reply can arrive from either surface, including while steering.
      // Telegram button replies have no separate user bubble, so retain the
      // selection on the card. Ordinary messages need no duplicate echo.
      const handled = new Set<number>();
      const answeredOnCard = new Set<number>();
      const closeQuestion = async ({ run, message }: TurnRunMessage) => {
        if (!input.config.CODEX_QUESTIONS_ENABLED || handled.has(message.id)) return;
        handled.add(message.id);
        const questionId = asRecord(turnMessageContent(message))?.questionId;
        const prompt = typeof questionId === "number"
          ? await options.repos.messages.get(questionId)
          : await options.repos.messages.latestQuestion(thread.id, message.id);
        if (!prompt?.tg_message_id || prompt.thread_id !== thread.id || prompt.id >= message.id || prompt.kind !== "question") return;
        const question = savedQuestion(prompt.content_json);
        if (!question) return;
        if (asRecord(turnMessageContent(prompt))?.telegramDraft) await options.repos.messages.setQuestionDraft(prompt, undefined);
        const signal = AbortSignal.timeout(2000) as Parameters<Api["editMessageReplyMarkup"]>[3];
        if (questionId === prompt.id) {
          const title = question.items[0].title;
          const answer = title + "\n✓ " + message.text_plain;
          const fullAnswer = question.items.length === 1 && answer.length <= 3900;
          const receipt = fullAnswer ? answer : input.t("question-done", undefined, resolveOpenUiLanguage(title));
          const edited = await api.editMessageText(run.chat_id, prompt.tg_message_id, receipt, {}, signal).catch(() => false);
          if (edited) {
            // Compact receipts still need a separate mirror of the web answer.
            if (fullAnswer && message.kind === "text") answeredOnCard.add(message.id);
            return;
          }
        }
        await api.editMessageReplyMarkup(run.chat_id, prompt.tg_message_id, {}, signal).catch(() => undefined);
      };
      await closeQuestion({ run, message });
      const mirror = async (api: Api, { run, message }: TurnRunMessage) => {
        // Recovery can pick up a steering input after its echo but before Codex recorded it.
        if (message.tg_message_id || answeredOnCard.has(message.id)) return;
        try {
          await mirrorWebMessage({ api, run, message, title: thread.title, repos: options.repos, resolver: options.fileResolver, signal: input.signal ?? new AbortController().signal });
        } catch (error) {
          input.signal?.throwIfAborted();
          options.logger.warn("Telegram mirror failed; continuing assistant turn", {
            turnRunId: run.id, threadId: run.thread_id, error: String(error),
          });
          const current = await options.repos.messages.get(message.id);
          await options.repos.messages.setDeliveryContent({ messageId: message.id,
            content: { ...asRecord(turnMessageContent(message)), telegramSyncFailed: true }, textPlain: message.text_plain,
            tgMessageId: current?.tg_message_id ?? null });
        }
      };
      if (!thread.device_workspace && (run.origin === "web" || run.schedule_id)) {
        await mirror(api, { run, message });
      }
      // Only web turns have a private API client. Telegram drafts must keep the
      // bot's client for Stop, without adding reply parameters to other turns.
      if (run.origin === "web" && !thread.device_workspace) {
        const mirrored = await options.repos.messages.get(message.id);
        if (mirrored?.tg_message_id) replyToWebMessage(api, run.chat_id, mirrored.tg_message_id);
      }
      const steering = input.steering;
      const candidates = new Map<number, TurnRunMessage>();
      let delivery = Promise.resolve();
      try {
        await options.turnRunner({
          ...input, api, chatId: run.chat_id, messageThreadId: run.message_thread_id ?? undefined,
          steering: steering && {
            ...steering,
            async pending(final) {
              const pending = await steering.pending(final);
              if (!final) for (const item of pending) candidates.set(item.run.id, item);
              return pending;
            },
            async applied(id, turnId) {
              await steering.applied(id, turnId);
              const item = candidates.get(id);
              if (!item) return;
              candidates.delete(id);
              // Telegram edits and mirrors must not delay the native RPC reply.
              delivery = delivery.then(async () => {
                await closeQuestion(item);
                if (item.run.origin === "web" && !thread.device_workspace) await mirror(quietTelegramApi(options.api), item);
              }).catch(error => options.logger.warn("Could not sync accepted reply to Telegram", { turnRunId: id, error: String(error) }));
            },
          },
        });
      } finally {
        await delivery;
      }
    },
  };
}

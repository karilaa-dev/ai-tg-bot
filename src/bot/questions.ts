import { GrammyError } from "grammy";
import { QuestionUpdateReplay, type TelegramTurnSource } from "../db/telegramSources.js";
import { answerValues, formatAnswers } from "../application/answers.js";
import { savedQuestion, type Question } from "../application/question.js";
import type { MessageRow } from "../db/types.js";
import { questionDraft, telegramQuestion, type QuestionDraft } from "../telegram/question.js";
import type { BotContext } from "./context.js";
import { handleUserText, telegramTurnSource } from "./turns.js";

async function activeQuestion(ctx: BotContext) {
  if (!ctx.services.config.CODEX_QUESTIONS_ENABLED) return;
  const thread = ctx.thread;
  if (!thread || thread.user_id !== ctx.from?.id || ctx.chat?.id !== thread.user_id) return;
  const messages = ctx.services.repos.messages;
  const prompt = await messages.latestQuestion(thread.id);
  if (prompt?.role !== "assistant" || !prompt.tg_message_id) return;
  const question = savedQuestion(prompt.content_json);
  if (!question || (!question.async && (await messages.latest(thread.id))?.id !== prompt.id)) return;
  return { prompt, question, state: questionDraft(question, prompt.content_json) };
}

function move(state: QuestionDraft, step: number) {
  state.step = step;
  state.page = 0;
  state.writing = false;
  state.details = false;
}

async function update(ctx: BotContext, prompt: MessageRow, question: Question, state: QuestionDraft, sources = [telegramTurnSource(ctx)]) {
  const messages = ctx.services.repos.messages;
  const next = await messages.editTelegramQuestion(prompt, state, sources);
  if (next instanceof QuestionUpdateReplay) return next;
  if (!next) return false;
  const card = telegramQuestion(prompt.id, question, ctx.t, state);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ctx.api.editMessageText(ctx.chat!.id, prompt.tg_message_id!, card.text, { reply_markup: card.keyboard });
      return true;
    } catch (error) {
      if (error instanceof GrammyError && /message is not modified/i.test(error.description)) return true;
      if (error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500) {
        if (!attempt) await messages.editTelegramQuestion(next, JSON.parse(prompt.content_json).telegramDraft, sources, true);
        break;
      }
      // Retry an ambiguous edit once. The first edit may already be visible.
      if ((await messages.get(prompt.id))?.content_json !== next.content_json) break;
    }
  }
  ctx.services.logger.warn("Could not update Telegram question", { messageId: prompt.id });
  return false;
}

export async function questionButton(ctx: BotContext, match: string | RegExpMatchArray) {
  if (typeof match === "string") return;
  const current = await activeQuestion(ctx);
  const source = ctx.callbackQuery?.message;
  const [, id, action, step, page] = match;
  if (!current || !source || current.prompt.id !== Number(id) || current.prompt.tg_message_id !== source.message_id
      || current.state.step !== Number(step ?? 0) || current.state.page !== Number(page ?? 0)) {
    await ctx.answerCallbackQuery({ text: ctx.t("question-closed") });
    return;
  }
  const { prompt, question, state } = current;
  const { items } = question;
  const i = state.step;
  const item = items[i];
  const card = telegramQuestion(prompt.id, question, ctx.t, state);
  // Never accept a callback for a hidden option or from a previous page.
  if (!card.keyboard.inline_keyboard.flat().some(button => "callback_data" in button && button.callback_data === match[0])) {
    await ctx.answerCallbackQuery({ text: ctx.t("question-closed") });
    return;
  }
  let answer: string | undefined;
  switch (action) {
    case "details": state.details = !state.details; break;
    case "write": state.writing = true; break;
    case "cancel": state.writing = false; break;
    case "back": move(state, i - 1); break;
    case "next": move(state, i + 1); break;
    case "prevPage": state.page--; break;
    case "nextPage": state.page++; break;
    case "send": answer = formatAnswers(items, state.selected, state.custom); break;
    default: {
      const n = Number(action);
      if (item.multiple) {
        const selected = state.selected[i];
        state.selected[i] = selected.includes(n) ? selected.filter(value => value !== n) : [...selected, n];
      } else if (items.length === 1) {
        answer = item.choices[n].label;
      } else {
        state.selected[i] = [n];
        state.custom[i] = "";
        if (i + 1 < items.length) move(state, i + 1);
      }
    }
  }
  if (answer === undefined) {
    const ok = await update(ctx, prompt, question, state);
    await ctx.answerCallbackQuery(ok ? {} : { text: ctx.t("question-failed") });
    return;
  }
  if (!answer) {
    await ctx.answerCallbackQuery({ text: ctx.t("question-empty") });
    return;
  }
  await ctx.answerCallbackQuery();
  const questionAnswers = items.length === 1 && item.multiple ? answerValues(item, state.selected[i], state.custom[i]) : undefined;
  await handleUserText(ctx, answer, { userMessageContent: { text: answer, questionId: prompt.id, questionAnswers } });
}

// A grouped free-text field is ready for typing immediately. Do not turn a
// number typed for a rating into a separate model turn.
export async function writeQuestionAnswer(ctx: BotContext, text: string, sources?: TelegramTurnSource[]) {
  let current = await activeQuestion(ctx);
  let value = text.trim();
  if (!current || !value) return false;
  const id = current.prompt.id;

  // A timer can commit some chunks after the early duplicate check. Every
  // retry drops at least one ID and uses the latest step of this prompt only.
  while (current?.prompt.id === id) {
    const { prompt, question, state } = current;
    const i = state.step;
    const item = question.items[i];
    const batch = question.items.length > 1;
    const rating = item.choices.length && item.choices.every(choice => /^\d+$/.test(choice.label));
    const numeric = rating ? item.choices.findIndex(choice => choice.label === value) : -1;
    if (!state.writing && !(batch && (!item.choices.length || numeric >= 0))) return false;
    if (!item.multiple) state.selected[i] = [];
    if (numeric >= 0) {
      state.selected[i] = [numeric];
      state.custom[i] = "";
    } else {
      state.custom[i] = value;
    }

    let result: boolean | void | QuestionUpdateReplay;
    if (batch && i === question.items.length - 1 && !item.multiple) {
      const answer = formatAnswers(question.items, state.selected, state.custom);
      result = await handleUserText(ctx, answer, { sources, userMessageContent: { text: answer, questionId: prompt.id } });
    } else {
      move(state, Math.min(i + 1, question.items.length - 1));
      result = await update(ctx, prompt, question, state, sources);
    }
    if (result === false) break;
    if (!(result instanceof QuestionUpdateReplay) || !result.remaining.length) return true;
    sources = result.remaining;
    value = sources.map(source => source.payload?.textPlain).join("\n\n").trim();
    if (!value) return true;
    current = await activeQuestion(ctx);
  }
  await ctx.reply(ctx.t("question-failed"), { message_thread_id: ctx.message?.message_thread_id });
  return true;
}

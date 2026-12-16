import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";
import type { TurnInput } from "../ai/types.js";
import { resolveOpenUiLanguage } from "../openui/language.js";
import { questionDraft, type Question } from "../application/question.js";
export { questionDraft, type QuestionDraft } from "../application/question.js";

type Translate = TurnInput["t"];
function clipped(text: string, limit: number) {
  return text.length > limit ? text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "") + "…" : text;
}
// Telegram has no wrapping inside a button. Pack scales and short labels,
// and page longer lists so the current question stays above the keyboard.
function optionRows(labels: string[]) {
  const rows: number[][] = [];
  const scale = labels.every(label => /^\d{1,3}$/.test(label));
  for (const [i, label] of labels.entries()) {
    const row = rows.at(-1);
    if (row && (scale ? row.length < 5 : row.length < 2 && Math.max(labels[row[0]].length, label.length) <= 11)) row.push(i);
    else rows.push([i]);
  }
  return rows;
}

export function telegramQuestion(id: number, question: Question, translate: Translate, state = questionDraft(question)) {
  const { items } = question;
  const { step, selected, custom, writing } = state;
  const { title, choices, multiple } = items[step];
  const locale = resolveOpenUiLanguage(items.map(item => item.title).join(" "));
  const t = (key: string) => translate(key, undefined, locale);
  const batch = items.length > 1;
  const rows = optionRows(choices.map(choice => choice.label));
  const pages = Math.max(1, Math.ceil(rows.length / 3));
  const page = Math.min(state.page, pages - 1);
  const visible = rows.slice(page * 3, page * 3 + 3);
  const hasDetails = visible.flat().some(n => choices[n].description);
  const keyboard: InlineKeyboardMarkup = { inline_keyboard: [] };
  const button = (text: string, action: string): InlineKeyboardButton => ({
    text, callback_data: `cq:${id}:${action}${batch || pages > 1 ? ":" + step + ":" + page : ""}`,
  });
  const lines = [clipped(batch ? `${step + 1}/${items.length} · ${title}` : title, 1600)];
  const budget = Math.floor((3600 - lines[0].length) / Math.max(1, visible.flat().length));
  if (writing && choices.length) {
    lines.push(t("question-write"));
    keyboard.inline_keyboard.push([button(t("question-cancel"), "cancel")]);
  } else {
    for (const row of visible) {
      keyboard.inline_keyboard.push(row.map(n => {
        const { label, description } = choices[n];
        const long = Array.from(label).length > 30;
        if (state.details && description) {
          const name = clipped(label, Math.floor(budget / 2));
          lines.push("• " + name + " — " + clipped(description, budget - name.length - 6));
        } else if (long) lines.push("• " + clipped(label, budget - 3));
        const mark = selected[step].includes(n) ? "✓ " : multiple ? "☐ " : "";
        return button(mark + (long ? Array.from(label).slice(0, 27).join("") + "…" : label), String(n));
      }));
    }
    if (pages > 1 || hasDetails) {
      const pager = [];
      if (page > 0) pager.push(button(`‹ ${page}/${pages}`, "prevPage"));
      if (hasDetails) pager.push(button(t(state.details ? "question-less" : "question-details"), "details"));
      if (page + 1 < pages) pager.push(button(`${page + 2}/${pages} ›`, "nextPage"));
      keyboard.inline_keyboard.push(pager);
    }
    if (custom[step]) lines.push("✓ " + clipped(custom[step], 120));
    const actions = [];
    if (step) actions.push(button("‹ " + t("question-back"), "back"));
    const answered = selected[step].length || custom[step];
    if (choices.length && (batch || (multiple && answered))) actions.push(button(t("question-custom"), "write"));
    if (step + 1 < items.length) {
      if (answered) actions.push(button(t("question-next") + " ›", "next"));
    } else if ((batch || multiple) && answered) actions.push(button(t("question-send"), "send"));
    if (actions.length) keyboard.inline_keyboard.push(actions);
    if (!choices.length) lines.push(t("question-write"));
    else if (!batch && !custom[step]) lines.push(t(multiple ? "question-multiple" : "question-single"));
  }
  return { text: clipped(lines.join("\n"), 3950), keyboard };
}

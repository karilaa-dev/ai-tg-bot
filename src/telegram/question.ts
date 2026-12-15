import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";
import { z } from "zod";
import type { TurnInput } from "../ai/types.js";
import type { Question } from "../application/question.js";
import { asRecord } from "../util/records.js";

type Translate = TurnInput["t"];
const draft = z.object({
  step: z.number().int().nonnegative(),
  page: z.number().int().nonnegative(),
  selected: z.array(z.array(z.number().int().nonnegative())),
  custom: z.array(z.string()),
  writing: z.boolean(),
  details: z.boolean(),
});
export type QuestionDraft = z.infer<typeof draft>;

export function questionDraft(question: Question, content?: string): QuestionDraft {
  const { items } = question;
  const saved = content && draft.safeParse(asRecord(JSON.parse(content))?.telegramDraft).data;
  if (saved && saved.step < items.length && saved.selected.length === items.length && saved.custom.length === items.length
    && saved.selected.every((indices, i) => indices.every(n => n < items[i].choices.length))) return saved;
  return { step: 0, page: 0, selected: items.map(() => []), custom: items.map(() => ""), writing: false, details: false };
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

export function telegramQuestion(id: number, question: Question, t: Translate, state = questionDraft(question)) {
  const { items } = question;
  const { step, selected, custom, writing } = state;
  const { title, choices, multiple } = items[step];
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
  const lines = [batch ? `${step + 1}/${items.length} · ${title}` : title];
  if (writing) {
    lines.push(t("question-write"));
    keyboard.inline_keyboard.push([button(t("question-cancel"), "cancel")]);
  } else {
    for (const row of visible) {
      keyboard.inline_keyboard.push(row.map(n => {
        const { label, description } = choices[n];
        const long = Array.from(label).length > 30;
        if (long || (state.details && description)) lines.push(`• ${label}${state.details && description ? " — " + description : ""}`);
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
    if (custom[step]) lines.push("✓ " + custom[step].slice(0, 120));
    const actions = [];
    if (step) actions.push(button("‹ " + t("question-back"), "back"));
    if (batch || (multiple && selected[step].length)) actions.push(button(t("question-custom"), "write"));
    if (step + 1 < items.length) actions.push(button(t("question-next") + " ›", "next"));
    else if (batch || multiple) actions.push(button(t("question-send"), "send"));
    if (actions.length) keyboard.inline_keyboard.push(actions);
    if (!batch && !custom[step]) lines.push(t(!choices.length ? "question-write" : multiple ? "question-multiple" : "question-single"));
  }
  return { text: lines.join("\n").slice(0, 3950), keyboard };
}

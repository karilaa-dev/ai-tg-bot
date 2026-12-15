import { z } from "zod";
import { asRecord } from "../util/records.js";

const label = z.string().trim().min(1).max(512);
const questionItem = z.object({
  title: z.string().trim().min(1),
  choices: z.array(z.object({ label, description: z.string().optional() })),
  multiple: z.boolean().optional(),
});
const sheet = z.object({
  async: z.boolean(),
  items: z.array(questionItem).min(1),
});

export type QuestionItem = z.infer<typeof questionItem>;
export type Question = z.infer<typeof sheet>;

// Older messages stored only button labels, with the prompt in the transcript.
export function savedQuestion(content: string): Question | undefined {
  try {
    const data = asRecord(JSON.parse(content));
    const question = asRecord(data?.question);
    if (!question) return;
    if (Array.isArray(question.options) && question.options.length && typeof data?.text === "string") {
      const title = data.text.split("\n1. ")[0];
      return sheet.parse({ async: question.async === true, items: [{ title, choices: question.options.map(label => ({ label })) }] });
    }
    return sheet.parse(question);
  } catch { /* A malformed message is still readable as plain text. */ }
}

export function questionText(items: QuestionItem[]) {
  return items.map(({ title, choices }) => [title, ...choices.map(({ label, description }, i) =>
    `${i + 1}. ${label}${description ? " — " + description : ""}`)].join("\n")).join("\n\n");
}

// App Server supplies labels and a title, but no multi-select flag.
const multiple = /(?:\b(?:choose|select|pick|check) (?:multiple|several|more than one|all that apply|one or more)\b|(?:выбрать|выбери(?:те)?|отметь(?:те)?|обрати|вибрати|обери|оберіть|вибери|виберіть|позначте) (?:несколько|один или несколько|все подходящие|декілька|кілька|усі відповідні))/iu;
const custom = /^(?:свой вариант|свой ответ|власний варіант|свій варіант|other|your own answer)[.…]*$/iu;

export function interactiveQuestion(items: QuestionItem[], asynchronous: boolean): Question | undefined {
  return sheet.safeParse({ async: asynchronous, items: items.map(({ title, choices, multiple: multi }) => ({
    title, choices: choices.filter(choice => !custom.test(choice.label.trim())),
    ...(multi || multiple.test(title) ? { multiple: true } : {}),
  })) }).data;
}

// Some follow-ups arrive as a final message. Only promote a standalone
// question followed by a short, consecutively numbered list of replies.
export function numberedQuestion(text: string): Question | undefined {
  if (text.length > 2000 || /[`[\]<>]|https?:/iu.test(text)) return;
  const lines = text.trim().split(/\n+/).map(line => line.trim());
  const title = lines.shift();
  if (!title || !/\?[\s\p{Emoji_Presentation}\uFE0F]*$/u.test(title)) return;
  const hint = lines.at(-1);
  const hasHint = !!hint && !/^\d/.test(hint) && multiple.test(hint);
  if (hasHint) lines.pop();
  if (lines.length < 2 || lines.length > 20) return;
  const choices = [];
  for (const line of lines) {
    const match = /^(\d+)[.)]\s+(.{1,100})$/u.exec(line);
    if (!match || Number(match[1]) !== choices.length + 1) return;
    choices.push({ label: match[2] });
  }
  const question = interactiveQuestion([{ title, choices }], true);
  if (!question || question.items[0].choices.length < 2) return;
  if (hasHint) question.items[0].multiple = true;
  return question;
}

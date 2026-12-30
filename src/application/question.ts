import { z } from "zod";
import { asRecord } from "../util/records.js";

// Paired chats are web-only and always have the interactive form. Cloud
// and Telegram chats keep the worker's existing opt-in.
export function questionsEnabled(cloudEnabled: boolean | undefined, paired: boolean) {
  return paired || cloudEnabled === true;
}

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

const draft = z.object({
  step: z.number().int().nonnegative(),
  page: z.number().int().nonnegative(),
  selected: z.array(z.array(z.number().int().nonnegative())),
  custom: z.array(z.string()),
  writing: z.boolean(),
  details: z.boolean(),
});
export type QuestionDraft = z.infer<typeof draft>;

export function savedQuestionDraft(question: Question, content: string): QuestionDraft | undefined {
  const { items } = question;
  const saved = draft.safeParse(asRecord(JSON.parse(content))?.telegramDraft).data;
  if (saved && saved.step < items.length && saved.selected.length === items.length && saved.custom.length === items.length
    && saved.selected.every((indices, i) => indices.every(n => n < items[i].choices.length))) return saved;
}

export function questionDraft(question: Question, content?: string): QuestionDraft {
  const { items } = question;
  return (content && savedQuestionDraft(question, content)) || { step: 0, page: 0, selected: items.map(() => []), custom: items.map(() => ""), writing: false, details: false };
}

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
    return withScales(sheet.parse(question));
  } catch { /* A malformed message is still readable as plain text. */ }
}

export function questionText(items: QuestionItem[]) {
  return items.map(({ title, choices }) => [title, ...choices.map(({ label, description }, i) =>
    `${i + 1}. ${label}${description ? " — " + description : ""}`)].join("\n")).join("\n\n");
}

// The model sometimes gives a bounded rating as an open question. Keep
// unrelated counts (e.g. "Which of 10 tracks?") as free-form input.
function withScales(question: Question) {
  for (const item of question.items) {
    if (item.choices.length) continue;
    const title = item.title.toLowerCase();
    const range = /(?:^|\s)([01])\s*(?:до|to|[-–—])\s*(5|10)(?!\d)/u.exec(title);
    const outOf = /(?:^|\s)(?:из|із|з|out of)\s*(5|10)(?!\d)/u.exec(title);
    const rating = /балл|балів|оц[еі]н|шкал|на ?сколько|наскільки|\brate\b|\brating\b|\bscale\b|\bscore\b/u.test(title);
    if (!rating || item.multiple || (!range && !outOf)) continue;
    const from = Number(range?.[1] ?? 1), to = Number(range?.[2] ?? outOf?.[1]);
    item.choices = Array.from({ length: to - from + 1 }, (_, n) => ({ label: String(n + from) }));
  }
  return question;
}

// App Server supplies labels and a title, but no multi-select flag.
const multiple = /(?:\b(?:choose|select|pick|check) (?:multiple|several|more than one|all that apply|one or more)\b|(?:выбрать|выбери(?:те)?|отметь(?:те)?|обрати|вибрати|обери|оберіть|вибери|виберіть|позначте) (?:несколько|один или несколько|все подходящие|декілька|кілька|усі відповідні))/iu;
function allowsMultiple(text: string) {
  // An instruction like "Do not select multiple colors" is not opt-in.
  const instruction = multiple.exec(text);
  if (!instruction) return false;
  const before = text.slice(0, instruction.index);
  return !/(?:\b(?:not|never|cannot|don['’]t|can['’]t)|(?:^|\s)(?:не|нельзя|неможна|не можна))\s*$/iu.test(before);
}
const custom = /^(?:свой вариант|свой ответ|власний варіант|свій варіант|other|your own answer)[.…]*$/iu;

export function interactiveQuestion(items: QuestionItem[], asynchronous: boolean): Question | undefined {
  const question = sheet.safeParse({ async: asynchronous, items: items.map(({ title, choices, multiple: multi }) => ({
    title, choices: choices.filter(choice => !custom.test(choice.label.trim())),
    ...(multi || allowsMultiple(title) ? { multiple: true } : {}),
  })) }).data;
  return question && withScales(question);
}

// Some follow-ups arrive as a final message. Only promote a standalone
// question followed by a short, consecutively numbered list of replies.
export function numberedQuestion(text: string): Question | undefined {
  if (text.length > 2000 || /[`[\]<>]|https?:/iu.test(text)) return;
  const lines = text.trim().split(/\n+/).map(line => line.trim());
  const title = lines.shift();
  if (!title || !/\?[\s\p{Emoji_Presentation}\uFE0F]*$/u.test(title)) return;
  const hint = lines.at(-1);
  const hasHint = !!hint && !/^\d/.test(hint) && allowsMultiple(hint);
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

// Async Codex prompts already have their own visible message. A short receipt
// for sending the questions must not bury it. Keep substantive answers.
export function isQuestionReceipt(answer: string): boolean {
  if (!answer.trim()) return true;
  if (answer.length > 160 || /[\n\x60?]/u.test(answer)) return false;
  const text = answer.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  if (!text) return false;
  const sent = text.replace(/(?:^| )(?:жду (?:твоих |ваших )?ответ(?:а|ов|ы)?|чекаю (?:на )?відповіді|waiting for (?:your |a )?(?:answers?|reply|choice))$/u, "");
  if (!sent) return true;
  if (/^(?:i ve |i )?(?:sent|asked) (?:you )?(?:the )?(?:\d+ )?(?:more |new )?questions?$/u.test(sent)) return true;
  const delivery = sent.replace(/^(?:отправил[аи]?|задал[аи]?|надіслав|надіслала|поставив|поставила) (?:ещё |еще |ще )?(?:\d+ )?(?:новых |нових )?(?:вопрос(?:а|ов|ы)?|питань|питання)/u, "");
  return delivery !== sent && /^(?: для (?:теста|тесту))?(?: с разными форматами ответов)?$/u.test(delivery);
}

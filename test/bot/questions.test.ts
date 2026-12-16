import { expect, it } from "vitest";
import { interactiveQuestion, isQuestionReceipt, numberedQuestion, savedQuestion } from "../../src/application/question.js";
import { questionDraft, telegramQuestion } from "../../src/telegram/question.js";
import { Localizer } from "../../src/bot/i18n.js";

const locale = new Localizer();
const t = (key: string) => locale.t("ru", key);
const options = (labels: string[]) => labels.map(label => ({ label }));

it("keeps a ten-point rating in two rows and preserves the literal numbers", () => {
  const question = interactiveQuestion([{ title: "Оценка?", choices: options(Array.from({ length: 10 }, (_, i) => String(i + 1))) }], true)!;
  const card = telegramQuestion(71, question, t);
  expect(card.keyboard.inline_keyboard.map(row => row.length)).toEqual([5, 5]);
  expect(card.keyboard.inline_keyboard[1][4]).toEqual({ text: "10", callback_data: "cq:71:9" });
  expect(card.text).not.toContain("10");
});

it("budgets space for every visible description", () => {
  const question = interactiveQuestion([{ title: "Color?", choices: [
    { label: "Blue", description: "Sky ".repeat(1200) }, { label: "Red", description: "Cherry" },
  ] }], false)!;
  const card = telegramQuestion(71, question, t, { ...questionDraft(question), details: true });
  expect(card.text).toContain("Blue — Sky");
  expect(card.text).toContain("Red — Cherry");
  expect(card.text.length).toBeLessThan(4096);
});

it.each(["Which foods do you not eat? Select all that apply", "Что ты не ешь? Выбери несколько", "Чого ти не їси? Оберіть кілька"])(
  "allows multiple answers when the question contains a negation (%s)", title => {
    expect(interactiveQuestion([{ title, choices: options(["A", "B"]) }], true)?.items[0].multiple).toBe(true);
  });

it("does not promote negated multi-select instructions", () => {
  expect(numberedQuestion("Color?\n1. Red\n2. Blue\nDo not select multiple colors.")).toBeUndefined();
  expect(interactiveQuestion([{ title: "Do not select multiple colors", choices: options(["Red", "Blue"]) }], true)?.items[0].multiple).toBeFalsy();
});

it("pages long lists without repeating the labels and expands descriptions on demand", () => {
  const choices = Array.from({ length: 20 }, (_, i) => ({ label: "Длинный вариант " + i, description: "Подсказка " + i }));
  const question = interactiveQuestion([{ title: "Выбери несколько", choices }], true)!;
  const state = questionDraft(question);
  state.selected[0] = [1, 3];
  state.page = 1;
  const { text, keyboard } = telegramQuestion(185, question, t, state);
  expect(text).not.toContain("Длинный вариант");
  expect(text).not.toContain("Подсказка");
  expect(keyboard.inline_keyboard).toHaveLength(5);
  expect(keyboard.inline_keyboard[0][0]).toEqual({ text: "✓ Длинный вариант 3", callback_data: "cq:185:3:0:1" });
  expect(keyboard.inline_keyboard[3].map(button => button.text)).toEqual(["‹ 1/7", "Подробнее", "3/7 ›"]);
  const expanded = telegramQuestion(185, question, t, { ...state, details: true });
  expect(expanded.text).toContain("Подсказка 3");
  expect(expanded.text).not.toContain("Подсказка 2");
});

it("supports a plain reply, old single-choice records, and a localized custom answer", () => {
  const plain = interactiveQuestion([{ title: "Как вас зовут?", choices: [] }], false)!;
  expect(telegramQuestion(1, plain, t).keyboard.inline_keyboard).toEqual([]);
  const old = savedQuestion(JSON.stringify({ text: "Готовы?\n1. Да\n2. Нет", question: { options: ["Да", "Нет"] } }))!;
  expect(telegramQuestion(2, old, t).keyboard.inline_keyboard[0].map(item => item.text)).toEqual(["Да", "Нет"]);
  const uk = interactiveQuestion([{ title: "Оберіть кілька", choices: options(["Так", "Ні", "Свій варіант"]) }], true)!;
  expect(uk.items[0]).toMatchObject({ multiple: true, choices: options(["Так", "Ні"]) });
});

it("recognizes the surprise follow-up, leaving explanations, links and code alone", () => {
  const message = "А какие сюрпризы тебе нравятся больше всего? 😊\n\n1. 🎁 Неожиданные подарки\n2. ✈️ Спонтанные путешествия\n3. 💌 Приятные сообщения\n4. 🎉 Вечеринки-сюрпризы\n5. 💰 Неожиданные деньги\n6. Свой вариант\n\nМожно выбрать несколько.";
  const question = numberedQuestion(message)!;
  expect(question.items[0].multiple).toBe(true);
  expect(question.items[0].choices).toHaveLength(5);
  for (const text of ["Steps:\n1. Open\n2. Save", "Why?\n1. A\n2. B\nExplanation", "Which?\n1. A\n3. B",
    "Which?\n1. https://example.com\n2. B", "What?\n1. `cmd`\n2. B"]) expect(numberedQuestion(text)).toBeUndefined();
});

it("offers buttons for explicit ratings without converting unrelated counts or custom scales", () => {
  const items = ["На сколько баллов от 1 до 10 ты любишь спонтанные планы?",
    "На сколько из 10 ты оцениваешь свой талант?", "Оцініть від 0 до 5", "Rate the concert from 1–10",
    "Which of 10 tracks?", "How many from 1 to 10?", "Rate it out of 100"].map(title => ({ title, choices: [] }));
  const sheet = interactiveQuestion(items, true)!;
  expect(sheet.items.map(item => item.choices.length)).toEqual([10, 10, 6, 10, 0, 0, 0]);
  expect(sheet.items[2].choices[0].label).toBe("0");
  expect(savedQuestion(JSON.stringify({ question: { items, async: true } }))).toEqual(sheet);
  const choices = options(["0", "5", "10"]);
  expect(interactiveQuestion([{ ...items[0], choices }], true)?.items[0].choices).toEqual(choices);
});

it("only folds a standalone question receipt into the card", () => {
  for (const text of ["", "Жду ответа.", "Отправил ещё 4 вопроса 🎵 Жду ответы!",
    "Отправил 4 новых вопроса для теста с разными форматами ответов. 😊", "Waiting for a choice",
    "Надіслав 4 питання. Чекаю на відповіді."]) expect(isQuestionReceipt(text), text).toBe(true);
  for (const text of ["Да", "Отправил документ. Жду ответа.", "Which file?", "I sent the questions to Sam.",
    "Отправил вопросы. Также подготовил слайды.", "Жду ответов\nhttps://example.org", "🤔"]) {
    expect(isQuestionReceipt(text), text).toBe(false);
  }
});

it("shows Send only when a Telegram multiple choice has a reply", () => {
  const question = interactiveQuestion([{ title: "Выберите несколько", choices: options(["A", "B"]) }], true)!;
  const state = questionDraft(question);
  const keyboard = () => telegramQuestion(3, question, t, state).keyboard.inline_keyboard;
  expect(keyboard()).toHaveLength(1);
  state.selected[0] = [0, 1];
  expect(keyboard().at(-1)?.at(-1)).toMatchObject({ text: "Отправить", callback_data: "cq:3:send" });
});

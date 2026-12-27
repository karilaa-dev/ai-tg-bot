import { expect, it } from "vitest";
import { requestsExistingFile } from "../../src/codex/fileReuse.js";

const files = [
  { name: "talk.avi", type: "video" },
  { name: "notes.pdf", type: "pdf" },
  { name: "photo.png", type: "image" },
];

it.each([
  "Отправь мне этот MP3 обратно, чтобы я записал текст.",
  "Пришли, пожалуйста, видео в формате **MP4** или отдельно аудиодорожку в **MP3**.",
  "Я могу прислать тебе MP3, чтобы ты отправила его обратно для распознавания.",
  "Готово!\n\nПерешли мне файл ещё раз.",
  "Please resend the file.",
  "Could you re-upload it?",
  "Can you send the MP3 back to me?",
  "Attach notes.pdf here.",
  'Please attach "notes.pdf".',
  "Пожалуйста, отправь «talk.avi».",
  "Можете ещё раз прислать видео?",
  "Could you re‑upload it?",
  "Please upload the photo.",
  "Пришлите файл, пожалуйста.",
  "Приложите документ notes.pdf ещё раз.",
  "Будь ласка, надішли файл ще раз.",
  "Завантаж це відео знову.",
])("recognizes a request for a held file: %s", text => {
  expect(requestsExistingFile(text, files)).toBe(true);
  expect(requestsExistingFile(text, [])).toBe(false);
});

it.each([
  "No need to resend the file.",
  "You don't have to upload the file again.",
  "Я отправлю файл обратно.",
  "Отправил файл. Проверьте, всё ли открывается.",
  "Attached is the PDF.",
  "Sending the file now.",
  "Отправлять его обратно не нужно.",
  "Please attach the revised PDF.",
  "Пришли обновленный файл.",
  "Please send the missing spreadsheet.",
  "Please upload the file budget.pdf.",
  "Please send budget.pdf again.",
  "Please send the file to the client.",
  "Please resend the verification code.",
  "Which file did you mean?",
  "The message was “Please resend the file.”",
  "> Please resend the file.",
])("allows unrelated replies and genuinely missing inputs: %s", text => {
  expect(requestsExistingFile(text, files)).toBe(false);
});

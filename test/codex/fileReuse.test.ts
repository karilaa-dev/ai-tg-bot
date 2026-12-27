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

it.each([
  "Please upload the video so I can inspect the frames.",
  "Please resend the video file.",
  "Please upload the video so I can sync it with interview.mp3.",
  "Upload the MP4 so I can extract the audio.",
  "Пришли видео ещё раз.",
  "Завантаж відео знову.",
])("allows a missing video even when audio is available: %s", text => {
  expect(requestsExistingFile(text, [{ name: "interview.mp3", type: "audio" }])).toBe(false);
  expect(requestsExistingFile(text, [{ name: "interview.webm", type: "audio" }])).toBe(false);
  expect(requestsExistingFile(text, [{ name: "audio.webm", type: "other", mime_type: "audio/webm" }])).toBe(false);
  expect(requestsExistingFile(text, [{ name: "interview.avi", type: "other" }])).toBe(true);
});

it.each(["PDF", "photo", "MP3", "video"])("does not treat a generic resend verb as proof of a missing %s", kind => {
  expect(requestsExistingFile("Please resend the " + kind + " file.", [{ name: "notes.txt", type: "text" }])).toBe(false);
});

it("requires a matching recording for an audio request", () => {
  const request = "Please send the MP3 back to me.";
  expect(requestsExistingFile(request, [{ name: "poster.png", type: "image" }])).toBe(false);
  expect(requestsExistingFile(request, [{ name: "interview.mp3", type: "audio" }])).toBe(true);
});

import { expect, it } from "vitest";
import { matchFileRequests, requestsExistingFile } from "../../src/codex/fileReuse.js";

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

it("identifies the requested recording independently of other usable audio sources", () => {
  const speech = { name: "speech.mp3", type: "audio" };
  const preview = { name: "preview.mp4", type: "video" };
  const mix = { name: "mix.wav", type: "audio" };
  const request = "Please send the MP3 back to me.";
  expect(matchFileRequests(request, [preview, mix, speech])).toEqual(new Set([speech]));
  expect(matchFileRequests("Пришли аудио в формате MP3 снова.", [speech, preview, mix])).toEqual(new Set([speech]));
  expect(matchFileRequests("Please resend the audio.", [preview, speech])).toEqual(new Set([speech]));
  expect(matchFileRequests("Please resend the video.", [speech, preview])).toEqual(new Set([preview]));
  expect(matchFileRequests(request, [preview])).toEqual(new Set());
});

it("withholds ambiguous requests without treating a specific attachment as input", () => {
  const source = { name: "speech.mp3", type: "audio" };
  const output = { name: "trimmed-speech.mp3", type: "audio" };
  const candidates = [source, output];
  expect(matchFileRequests("Please resend the file.", candidates)).toEqual(new Set());
  expect(matchFileRequests("Please resend the MP3.", candidates)).toEqual(new Set());
  expect(matchFileRequests("Please resend trimmed-speech.mp3.", candidates)).toEqual(new Set([output]));
  expect(matchFileRequests("Please resend missing-speech.mp3.", candidates)).toBeUndefined();
});

it("collects each unique target while leaving duplicate names ambiguous", () => {
  const one = { name: "part-one.mp3", type: "audio" };
  const two = { name: "part-two.mp3", type: "audio" };
  const files = [one, two];
  expect(matchFileRequests("Please resend part-one.mp3. Please resend part-two.mp3.", files)).toEqual(new Set(files));
  expect(matchFileRequests("Please resend part-one.mp3 and part-two.mp3.", files)).toEqual(new Set(files));
  expect(matchFileRequests("Please resend part-one.mp3 and part-two.mp3.", [...files, { ...one }])).toEqual(new Set([two]));
  expect(matchFileRequests("Please resend the file. Please resend part-two.mp3.", files)).toEqual(new Set([two]));
});

it("distinguishes the source format from a later conversion", () => {
  const wav = { name: "speech.wav", type: "audio" };
  const mp3 = { name: "clip.mp3", type: "audio" };
  for (const request of [
    "Please send the audio back for MP3 conversion.",
    "Please send the audio back before I start the MP3 conversion.",
    "Please resend the audio track while I prepare the MP3 export.",
    "Please send the audio back (for MP3 conversion).",
    "Please send the audio back: MP3 conversion is the next step.",
    "Please send the audio back (MP3 conversion is the next step).",
    "Please send the audio back (as MP3 conversion is the next step).",
    "Please send the audio back (as MP3 encoding is the next step).",
    "Please send the audio as a file: MP3 conversion is the next step.",
  ]) {
    expect(matchFileRequests(request, [wav])).toEqual(new Set([wav]));
    expect(matchFileRequests(request, [wav, mp3])).toEqual(new Set());
  }
  for (const request of [
    "Please send the audio in WAV format for MP3 conversion.",
    "Please resend the audio in WAV encoding for transcription.",
    "Please resend the audio track in WAV format.",
    "Please resend the audio track: WAV.",
    "Please send the audio track back (as a WAV) for MP3 conversion.",
    "Please send the audio back (as WAV if possible).",
    "Please send the audio (in WAV if possible).",
    "Пришли аудио (в WAV формате).",
    "Надішли аудіо (у WAV форматі).",
    "Надішли аудіо у форматі WAV для конвертації в MP3.",
  ]) {
    expect(matchFileRequests(request, [wav, mp3]), request).toEqual(new Set([wav]));
  }
  expect(matchFileRequests("Please send the audio track back for MP3 conversion.", [wav, mp3])).toEqual(new Set());
  expect(matchFileRequests("Пришли аудио для конвертации в MP3.", [wav])).toEqual(new Set([wav]));
});

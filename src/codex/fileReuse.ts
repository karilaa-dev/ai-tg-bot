import { isVideoFile } from "../files/mediaType.js";

type AvailableFile = { name: string; type: string; mime_type?: string | null; mimeType?: string | null };

// Hold possible requests out of streaming previews until the complete item
// is available. Ordinary prose can continue streaming token by token.
const english = /re[- ‐‑]?(?:send|upload|attach|submit)|send|upload|attach|share|forward|provide|drop/;
const russian = /(?:пришли|отправь|скинь|загрузи|прикрепи|приложи|перешли|переотправь|перезагрузи|присылай)(?:те)?|прислать|отправить|загрузить|прикрепить|переслать|чтобы ты отправила?/;
const ukrainian = /надішли|надішліть|відправ(?:те)?|завантаж(?:те|ити)?|прикріпи|прикріпіть|перешліть|надіслати|щоб ти надісла(?:в|ла)/;
const requestVerb = new RegExp(String.raw`(?<!\p{L})(?:${english.source}|${russian.source}|${ukrainian.source})(?!\p{L})`, "iu");

export function possibleFileRequest(text: string) {
  return requestVerb.test(text);
}

const repeat = /\b(?:re[- ‐‑]?(?:send|upload|attach|submit)|back|again|once more|same)\b|обратно|назад|снова|заново|ещ[её] раз|повторно|знову|ще раз|повторіть|переотправ|перезагруз/iu;
const different = /\b(?:new|different|another|updated|revised|other|second|replacement|edited)\b|(?<!\p{L})(?:нов[уыіа]|друг[уои]|інш|обновл|оновл|исправл|виправл|измен[её]н|змінен|отредактир|відредагов)/iu;
// Use the first requested kind. In "upload the video to extract the audio",
// a later mention of audio doesn't make an audio-only upload a match.
const media = /(?<video>\b(?:videos?|mp4|avi|mov|mkv|webm)\b|видео|відео)|(?<audio>\b(?:audio|soundtrack|mp3|wav|m4a|ogg|flac|opus|aac)\b|аудио|аудіо|звуковую дорожку)|(?<recording>\brecordings?\b|запис)|(?<image>\b(?:photos?|pictures?|images?|screenshots?)\b|фото|изображен|зображен|скриншот|скріншот)|(?<format>\b(?:pdf|docx?|pptx?|xlsx?|csv|zip|png|jpe?g|webp)\b)/iu;
const fileNoun = /\b(?:files?|attachments?|documents?)\b|файл|вложен|вкладен|документ/iu;

function matchesMedia(kind: Record<string, string>, file: AvailableFile) {
  if (kind.format) return file.name.toLowerCase().endsWith("." + kind.format.toLowerCase());
  if (kind.image) return file.type === "image";
  const mime = file.mime_type ?? file.mimeType;
  const video = file.type === "video" || (file.type !== "audio" && isVideoFile(file.name, mime));
  if (kind.video) return video;
  // An existing video can supply its audio track. The reverse isn't true.
  return video || file.type === "audio" || mime?.startsWith("audio/") || /\.(mp3|wav|m4a|ogg|oga|flac|opus|aac)$/i.test(file.name);
}

// A request for a new revision, a quoted example and instructions about
// uploading elsewhere are all legitimate even in a chat with attachments.
export function requestsExistingFile(text: string, files: readonly AvailableFile[]) {
  if (!files.length || !possibleFileRequest(text)) return false;
  const plain = text.replace(/```[^]*?(?:```|$)/g, "").replace(/^[ \t]*>.*$/gm, "")
    .replace(/“[^”]*”|«[^»]*»|"[^"\n]*"/gu, quote => possibleFileRequest(quote) ? "" : quote.slice(1, -1)).trim()
    .replace(/[*\x60]/g, "").replace(/[ \t]+/g, " ");
  for (const match of plain.matchAll(new RegExp(requestVerb, "giu"))) {
    const before = plain.slice(Math.max(0, match.index - 55), match.index);
    if (!/(?:^|[.!?;:–—,\n-]\s*|\b(?:please|can you|could you|would you|you (?:can|to)|need you to|just|then)\s+|(?:пожалуйста|можешь|можете|можно|ещ[её] раз|заново|снова|чтобы ты|чтобы вы|будь ласка|можеш|можете ще раз|знову|щоб ти|щоб ви)\s+)$/iu.test(before)) continue;
    const request = plain.slice(match.index, match.index + 180).split(/[!?;]|\.\s/u, 1)[0]!;
    if (/(?:не нужно|не надо|не требуется|не потрібно|не треба)/iu.test(request)) continue;
    if (different.test(request) || /\bto (?:the |your )?(?:site|website|portal|server|client|team)\b|на сайт|на сервер/iu.test(request)) continue;
    const subject = request.split(/\bso (?:I|we|that)\b|,?\s+(?:чтобы|щоб)\s/iu, 1)[0]!;
    const lower = subject.toLowerCase();
    const named = files.some(file => file.name.length > 2 && lower.includes(file.name.toLowerCase()));
    if (named) return true;
    // A specific filename is stronger evidence than a matching extension.
    // Another PDF in the same thread does not mean we have the requested PDF.
    if (/[\p{L}\d_-]+\.[a-z0-9]{2,8}\b/iu.test(subject)) continue;
    const kind = media.exec(subject)?.groups;
    if (kind) {
      if (files.some(file => matchesMedia(kind, file))) return true;
      continue;
    }
    if (repeat.test(request) && (fileNoun.test(request)
      || /\b(?:it|them|this|that)\b|(?<!\p{L})(?:его|е[её]|их|это|його|її|їх)(?!\p{L})/iu.test(request))) return true;
    if (/\b(?:the|this|that|original) (?:files?|attachments?|documents?)\b|(?<!\p{L})файл(?:ы|и)?(?!\p{L})/iu.test(request)) return true;
  }
  return false;
}

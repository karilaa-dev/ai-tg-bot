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
const videoFormat = /\b(?:mp4|avi|mov|mkv|webm)\b/i;
const audioFormat = /\b(?:mp3|wav|m4a|ogg|flac|opus|aac)\b/i;
const media = new RegExp([
  String.raw`(?<video>\bvideos?\b|${videoFormat.source}|видео|відео)`,
  String.raw`(?<audio>\b(?:audio|soundtrack)\b|${audioFormat.source}|аудио|аудіо|звуковую дорожку)`,
  String.raw`(?<recording>\brecordings?\b|запис)`,
  String.raw`(?<image>\b(?:photos?|pictures?|images?|screenshots?)\b|фото|изображен|зображен|скриншот|скріншот)`,
  String.raw`(?<format>\b(?:pdf|docx?|pptx?|xlsx?|csv|zip|png|jpe?g|webp)\b)`,
].join("|"), "iu");
const fileNoun = /\b(?:files?|attachments?|documents?)\b|файл|вложен|вкладен|документ/iu;

function isAudio(file: AvailableFile) {
  return file.type === "audio" || (file.mime_type ?? file.mimeType)?.startsWith("audio/")
    || /\.(mp3|wav|m4a|ogg|oga|flac|opus|aac)$/i.test(file.name);
}

function matchesMedia(kind: Record<string, string>, file: AvailableFile) {
  if (kind.format) return file.name.toLowerCase().endsWith("." + kind.format.toLowerCase());
  if (kind.image) return file.type === "image";
  const video = file.type === "video" || (file.type !== "audio" && isVideoFile(file.name, file.mime_type ?? file.mimeType));
  if (kind.video) return video;
  // A video can supply audio without being the recording the assistant named.
  return video || isAudio(file);
}

// Only skip words that can connect the media noun to its format. In
// "audio track back (in WAV) for MP3 conversion", "for" ends the description.
const mediaModifier = /^(?:file|track|clip|recording|stream|back|again|файл|дорожк[ау]|доріжк[ау]|обратно|назад)$/iu;
const formatPreposition = /^(?:in|as|[ву])$/iu;

function requestedFormat(noun: RegExpExecArray) {
  const formats = noun.groups?.audio ? audioFormat : noun.groups?.video ? videoFormat : undefined;
  if (!formats) return;
  if (formats.test(noun[0])) return noun[0].toLowerCase();
  const after = noun.input.slice(noun.index + noun[0].length);
  let qualifier: string | undefined;
  for (const word of after.matchAll(/[^\s:(]+/gu)) {
    if (/^(?:a|an|the|format|формат[еі])$/iu.test(word[0])) continue;
    const preposition = formatPreposition.test(word[0]);
    if (preposition || mediaModifier.test(word[0])) {
      qualifier = preposition ? word[0].toLowerCase() : undefined;
      continue;
    }
    const token = /^\.?([a-z0-9]+)\b/i.exec(word[0]);
    if (!token || !formats.test(token[1]!)) return;
    // "In WAV encoding" describes the source. Only "as" can also introduce
    // a reason, as in "as MP3 encoding is next".
    if (qualifier && qualifier !== "as") return token[1]!.toLowerCase();
    const rest = after.slice(word.index + token[0].length).trimStart();
    if (/^(?:conversion|encoding|transcoding|export)\b/iu.test(rest)) return;
    if (!qualifier && /[:(\n]/u.test(after.slice(0, word.index))) {
      if (rest && !/^(?:[.,!?)]|(?:format|file|for|to|please)\b)/iu.test(rest)) return;
    }
    return token[1]!.toLowerCase();
  }
}

function mentionsFile(subject: string, file: AvailableFile) {
  if (file.name.length <= 2) return false;
  const name = file.name.toLowerCase();
  // A suffix such as speech.mp3 in trimmed-speech.mp3 is a different file.
  for (let at = subject.indexOf(name); at >= 0; at = subject.indexOf(name, at + 1)) {
    if (/[\p{L}\p{N}_.-]$/u.test(subject.slice(0, at))) continue;
    if (!/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}])/u.test(subject.slice(at + name.length))) return true;
  }
  return false;
}

export function requestsExistingFile(text: string, files: readonly AvailableFile[]) {
  return !!matchFileRequests(text, files);
}

// A request for a new revision, a quoted example and instructions about
// uploading elsewhere are all legitimate even in a chat with attachments.
export function matchFileRequests<T extends AvailableFile>(text: string, files: readonly T[]) {
  if (!files.length || !possibleFileRequest(text)) return;
  // An empty set still suppresses a redundant request. Only unambiguous
  // targets can disqualify queued files from being the answer.
  let targets: Set<T> | undefined;
  function record(candidates: readonly T[]) {
    targets ??= new Set<T>();
    if (candidates.length === 1) targets.add(candidates[0]!);
  }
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
    const named = new Map<string, T[]>();
    for (const file of files) {
      if (!mentionsFile(lower, file)) continue;
      const key = file.name.toLowerCase();
      const group = named.get(key);
      if (group) group.push(file);
      else named.set(key, [file]);
    }
    if (named.size) {
      for (const group of named.values()) record(group);
      continue;
    }
    // A specific filename is stronger evidence than a matching extension.
    // Another PDF in the same thread does not mean we have the requested PDF.
    if (/[\p{L}\d_-]+\.[a-z0-9]{2,8}\b/iu.test(subject)) continue;
    const noun = media.exec(subject);
    if (noun?.groups) {
      const kind = noun.groups;
      const compatible = files.filter(file => matchesMedia(kind, file));
      if (!compatible.length) continue;
      const format = requestedFormat(noun);
      if (format) record(compatible.filter(file => file.name.toLowerCase().endsWith("." + format)));
      else record(kind.audio ? compatible.filter(isAudio) : compatible);
      continue;
    }
    if (repeat.test(request) && (fileNoun.test(request)
      || /\b(?:it|them|this|that)\b|(?<!\p{L})(?:его|е[её]|их|это|його|її|їх)(?!\p{L})/iu.test(request))) record(files);
    else if (/\b(?:the|this|that|original) (?:files?|attachments?|documents?)\b|(?<!\p{L})файл(?:ы|и)?(?!\p{L})/iu.test(request)) record(files);
  }
  return targets;
}

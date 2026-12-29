import type { FileIngestResult } from "./ingest.js";

export interface UploadItem extends FileIngestResult {
  name: string;
  caption?: string;
  telegramVoice?: boolean;
}

/** A single user message for Codex, independent of how the uploads arrived. */
export function uploadMessage(items: UploadItem[], inputText?: string) {
  const captions = [...new Set([inputText, ...items.map(item => item.caption)]
    .map(text => text?.trim()).filter((text): text is string => Boolean(text)))];
  const text = [...captions, ...items.map(item => item.card)].join("\n\n");
  const kind = !items.length ? "text" : items.every(item => item.type === "image") ? "image" : "file";
  const content = {
    text,
    ...(captions.length > 1 ? { captions } : { caption: captions[0] ?? null }),
    files: items.map(({ fileId: id, type, name, inline, telegramVoice }) => ({
      id, type, name, inline, ...(type === "audio" ? { telegramVoice: telegramVoice === true } : {}),
    })),
  };
  return { kind, text, content } as const;
}

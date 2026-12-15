import { isUuid } from "../utils/uuid.js";

const FILE_MARKER_RE = /\[\[chat-file:([^\[\]\r\n]+)\]\]/g;
const PREFIX = "[[chat-file:";

export function chatFileMarker(fileId: string): string {
  return `[[chat-file:${fileId}]]`;
}

export function chatFileIdsFromText(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(FILE_MARKER_RE)) {
    const id = match[1];
    if (isUuid(id)) ids.push(id);
  }
  return [...new Set(ids)];
}

/** File references belong to model context. Delivery uses the attachment queue. */
export function withoutChatFileMarkers(text: string, streaming = false): string {
  if (!text.includes("[")) return text;
  let visible = text;
  if (streaming) {
    // Hold a possible token across deltas, including its first closing bracket.
    const start = text.lastIndexOf("[[");
    const tail = start === -1 ? "" : text.slice(start);
    if (tail && (PREFIX.startsWith(tail) ||
      (tail.startsWith(PREFIX) && /^[\da-f-]{0,36}\]?$/i.test(tail.slice(PREFIX.length))))) {
      visible = text.slice(0, start);
    } else if (text.endsWith("[")) {
      visible = text.slice(0, -1);
    }
  }
  if (!visible.includes(PREFIX)) return visible;
  const cleaned = visible.replace(FILE_MARKER_RE, (match, id) => isUuid(id) ? "" : match);
  return cleaned === visible ? visible : cleaned.trimEnd();
}

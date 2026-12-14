/** Retain both ends when room permits. Never split a UTF-8 code point. */
export function excerptUtf8(text: string, budget: number, marker: string) {
  if (budget <= 0) return "";
  if (Buffer.byteLength(text) <= budget) return text;
  const bytes = Buffer.from(text);
  const available = budget - Buffer.byteLength(marker);
  // A tiny remaining budget can hold only a prefix. Allow at least one
  // full four-byte character on either side before adding the marker.
  let head = available < 8 ? budget : Math.floor(available / 2);
  let tail = bytes.length - head;
  while ((bytes[head]! & 0xc0) === 0x80) head--;
  if (available < 8) return bytes.toString("utf8", 0, head);
  while ((bytes[tail]! & 0xc0) === 0x80) tail++;
  return bytes.toString("utf8", 0, head) + marker + bytes.toString("utf8", tail);
}

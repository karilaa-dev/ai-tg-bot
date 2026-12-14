import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { excerptUtf8 } from "../util/excerpt.js";
import { asRecord } from "../util/records.js";

// UTF-8 bytes are cheap to measure across providers. Images have separate
// review/retention rules. Never cut a delivery receipt or memory protocol.
const RESULT_BYTES = 32_000;
const BATCH_BYTES = 96_000;
export const PROTECTED_TOOLS = new Set(["memo", "finish_response", "validate_office_file"]);
const OMITTED = "\n[Tool output truncated. Narrow the request or inspect a smaller range.]\n";

// Share unused space from small results before trimming the largest ones.
function fairLimit(sizes: number[], budget: number): number {
  sizes.sort((a, b) => a - b);
  for (const [i, size] of sizes.entries()) {
    const limit = Math.floor(budget / (sizes.length - i));
    if (size > limit) return Math.max(256, limit);
    budget -= size;
  }
  return Infinity;
}

// Share space among the large text fields in our JSON tool responses. Keep
// URLs, exit codes, pagination, error metadata and original lengths intact
// whenever the envelope fits. Never rewrite a script's arbitrary JSON.
function structuredExcerpt(text: string, budget: number): string | undefined {
  let data;
  try { data = asRecord(JSON.parse(text)); } catch { return; }
  if (!data) return;
  const fields: { record: Record<string, unknown>; key: string; value: string; bytes: number }[] = [];
  function collect(record: Record<string, unknown> | undefined, keys: string[]) {
    if (!record) return;
    for (const key of keys) {
      const value = record[key];
      if (typeof value !== "string" || !value) continue;
      fields.push({ record, key, value, bytes: Buffer.byteLength(JSON.stringify(value)) - 2 });
      record[key] = "";
    }
  }
  collect(data, ["answer", "stdout", "stderr", "text", "content"]);
  if (Array.isArray(data.results)) for (const item of data.results) collect(asRecord(item), ["content", "snippet"]);
  if (Array.isArray(data.images)) for (const image of data.images) collect(asRecord(image), ["description"]);
  if (!fields.length) return;
  const available = budget - Buffer.byteLength(JSON.stringify(data));
  if (available <= 0) return;
  const perField = fairLimit(fields.map(field => field.bytes), available);
  for (const { record, key, value, bytes } of fields) {
    record[key] = value;
    if (bytes <= perField) continue;
    const flag = key === "stdout" || key === "stderr" ? key + "_truncated" : "truncated";
    if (flag in record) record[flag] = true;
    // Escaped quotes, control characters and the marker also need space.
    let limit = perField;
    do {
      if (limit < 256) return;
      record[key] = excerptUtf8(value, limit, OMITTED);
      limit = Math.floor(limit * 0.9);
    } while (Buffer.byteLength(JSON.stringify(record[key])) - 2 > perField);
  }
  const shortened = JSON.stringify(data);
  return Buffer.byteLength(shortened) <= budget ? shortened : undefined;
}

/** Project large new results before the very next model request. Preserve raw
 * history, structured tool data, tool-call pairing, and every image block. */
export function limitToolOutput(results: { entryId: string; message: ToolResultMessage }[]) {
  const changes = new Map<string, ToolResultMessage["content"]>();
  const measured = results.filter(({ message }) => message.toolName !== "read" && !PROTECTED_TOOLS.has(message.toolName))
    .map(({ entryId, message }) => {
      const sizes = message.content.flatMap(part => part.type === "text" ? [Buffer.byteLength(part.text)] : []);
      return { entryId, message, sizes, bytes: sizes.reduce((a, b) => a + b, 0) };
    });
  const budget = Math.min(RESULT_BYTES, fairLimit(measured.map(item => item.bytes), BATCH_BYTES));
  for (const { entryId, message, sizes, bytes } of measured) {
    if (bytes <= budget) continue;
    const limit = fairLimit(sizes, budget);
    const content = message.content.map(part => {
      if (part.type !== "text" || Buffer.byteLength(part.text) <= limit) return part;
      const page = message.toolName !== "codemode" && part.text.startsWith("{") ? structuredExcerpt(part.text, limit) : undefined;
      return { ...part, text: page ?? excerptUtf8(part.text, limit, OMITTED) };
    });
    changes.set(entryId, content);
  }
  return changes;
}

import { asRecord } from "../util/records.js";

// Only options persisted on an assistant message may become interactive.
export function savedQuestion(content: string): { options: string[]; async: boolean } | undefined {
  try {
    const question = asRecord(asRecord(JSON.parse(content))?.question);
    const options = question?.options;
    if (Array.isArray(options) && options.length && options.length <= 12
      && options.every(option => typeof option === "string" && option.trim() && option.length <= 512)) {
      return { options, async: question?.async === true };
    }
  } catch { /* A legacy or malformed message is still readable as plain text. */ }
}

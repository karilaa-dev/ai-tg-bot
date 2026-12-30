import type { MessageRow } from "../db/types.js";
import { asRecord } from "../util/records.js";

export function scheduledMessage(message: MessageRow) {
  if (message.role !== "user" || !message.content_json.includes('"scheduledTaskId"')) return;
  try {
    const data = asRecord(JSON.parse(message.content_json));
    if (typeof data?.scheduledTaskId !== "string" || typeof data.scheduledFor !== "number") return;
    if (typeof data.scheduledTitle === "string") {
      return { title: data.scheduledTitle, prompt: message.text_plain, time: data.scheduledFor,
        followUpUntil: typeof data.followUpUntil === "number" ? data.followUpUntil : null };
    }
    // Older runs saved the model instructions in the transcript. Only unwrap
    // records with scheduler metadata, never a user's pasted text.
    const match = /^\[Scheduled check: (.+)\]\nRun this saved task now\.[^\n]*\n\n/.exec(message.text_plain);
    if (match) {
      const title = JSON.parse(match[1]!);
      if (typeof title === "string") return { title, prompt: message.text_plain.slice(match[0].length), time: data.scheduledFor, followUpUntil: null };
    }
  } catch { /* Leave malformed historical records unchanged. */ }
}

export function scheduledInput(message: MessageRow, computer: boolean) {
  const check = scheduledMessage(message);
  if (!check) return;
  return [
    `[Scheduled check: ${JSON.stringify(check.title)}]`,
    "Run this saved task now. Check time-sensitive facts for this run. Complete the parts you can verify and report any gaps.",
    !computer ? "Only change schedules if the saved task explicitly requests it."
      : check.followUpUntil
        ? `Only if the original job is still pending, re-arm this check with enabled:true and a future nextRunAt no later than ${check.followUpUntil} (Unix ms). Omit followUpUntil. If time runs out, report status and stop.`
        : "This check has no automatic follow-ups. Do not change schedules.",
    "",
    check.prompt,
  ].join("\n");
}

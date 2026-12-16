import { sql } from "drizzle-orm";
import { valueList, type SqlExecutor } from "./sql.js";
import type { MessageKind } from "./types.js";

export interface TelegramTurnSource {
  updateId: number;
  messageId: number | null;
  payload?: {
    kind: MessageKind;
    content: unknown;
    textPlain: string;
  };
}

/** Only the bot can reformat a grouped answer from the remaining text chunks. */
export class QuestionUpdateReplay extends Error {
  constructor(readonly remaining: TelegramTurnSource[]) {
    super("Telegram already processed part or all of this question reply.");
  }
}

export interface ExistingSourceMapping {
  telegram_update_id: number;
  turn_run_id: number | null;
}

// A timer can commit a draft after Telegram's early duplicate check. Read
// both kinds of ownership together under the same lock as draft edits.
export function existingSourceMappings(db: SqlExecutor, updateIds: number[]): Promise<ExistingSourceMapping[]> {
  if (!updateIds.length) return Promise.resolve([]);
  const ids = valueList(updateIds);
  return db.query<ExistingSourceMapping>(sql`
    select telegram_update_id, turn_run_id from turn_run_sources
    where telegram_update_id in (${ids})
    union all
    select telegram_update_id, null as turn_run_id from telegram_question_updates
    where telegram_update_id in (${ids})
    order by telegram_update_id asc
  `);
}

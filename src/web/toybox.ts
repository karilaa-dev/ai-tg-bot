import { sql } from "drizzle-orm";
import type { SqlExecutor } from "../db/sql.js";
import type { ToyThread } from "./chat-types.js";
import type { WebPage } from "./types.js";

const pageSize = 50;
export const toyThreadSummary = sql`id, toy, title, preview, updated_at as "lastActivity"`;

// Only summaries are shared across toys. Each toy owns its transcript and actions.
export async function listToyThreads(db: SqlExecutor, userId: number, offset: number, toy?: string): Promise<WebPage<ToyThread>> {
  const scope = toy === undefined ? sql`` : sql`and toy = ${toy}`;
  const rows = await db.query<ToyThread>(sql`select ${toyThreadSummary} from toybox_threads
    where user_id = ${userId} ${scope} order by updated_at desc, id desc limit ${pageSize + 1} offset ${offset}`);
  return { items: rows.slice(0, pageSize), nextOffset: rows.length > pageSize ? offset + pageSize : null };
}

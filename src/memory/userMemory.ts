import { sql } from "drizzle-orm";
import { queryOne, type SqlExecutor } from "../db/sql.js";
import { DatabaseMemoryStore } from "./optmem/databaseStore.js";

export async function initializeUserMemory(db: SqlExecutor, userId: number): Promise<void> {
  const store = new DatabaseMemoryStore(db, userId);
  if (!await store.exists()) await store.initialize();
}

export type MemoryState = "disabled" | "empty" | "ready";

/** Check permission and whether a wake can return anything in one read. */
export async function userMemoryState(db: SqlExecutor, userId: number): Promise<MemoryState> {
  const state = await queryOne<{ next_id: number | null }>(db, sql`
    select s.next_id from users u left join optmem_stores s on s.user_id = u.tg_id
    where u.tg_id = ${userId} and u.memory_enabled = 1
  `);
  if (!state) return "disabled";
  if (state.next_id !== null) return state.next_id > 0 ? "ready" : "empty";
  // A cached session can have been created while memory was disabled.
  const store = new DatabaseMemoryStore(db, userId);
  await store.initialize();
  return await store.length() ? "ready" : "empty";
}

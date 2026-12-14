import { sql } from "drizzle-orm";
import { queryOne, type SqlExecutor } from "../db/sql.js";
import { DatabaseMemoryStore } from "./optmem/databaseStore.js";

export async function initializeUserMemory(db: SqlExecutor, userId: number): Promise<void> {
  const store = new DatabaseMemoryStore(db, userId);
  if (!await store.exists()) await store.initialize();
}

export type MemoryState = "disabled" | { revision: number };

/** Recheck permission and deletions without loading private notes on every request. */
export async function userMemoryState(db: SqlExecutor, userId: number): Promise<MemoryState> {
  const state = await queryOne<{ revision: number | null }>(db, sql`
    select s.revision from users u left join optmem_stores s on s.user_id = u.tg_id
    where u.tg_id = ${userId} and u.memory_enabled = 1
  `);
  if (!state) return "disabled";
  if (state.revision !== null) return { revision: state.revision };
  // The user can re-enable memory while a session is cached.
  const store = new DatabaseMemoryStore(db, userId);
  await store.initialize();
  return { revision: await store.revision() };
}

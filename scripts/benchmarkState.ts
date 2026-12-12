import { sql } from "drizzle-orm";
import type { AppDatabase } from "../src/db/index.js";
import type { Repos } from "../src/db/repos/index.js";

/** Keep only the sandbox mapping and synthetic account between samples. */
export async function resetBenchmarkConversation(db: AppDatabase, repos: Repos, threadId: string, userId: number) {
  const databases = db.dialect === "sqlite" ? await db.db.query<{ name: string; file: string }>(sql`pragma database_list`) : [];
  if (!databases.some(row => row.name === "main" && row.file === "")) {
    throw new Error("Benchmark reset requires a disposable in-memory SQLite database.");
  }
  const thread = await repos.threads.get(threadId);
  if (thread?.user_id !== userId) throw new Error("Benchmark thread owner mismatch.");
  for (const file of await repos.files.listForThreads([threadId])) await repos.files.deleteFile(file.id);
  for (const message of await repos.messages.listThread(threadId)) await db.search.removeMessage(message.id);
  await db.db.transaction(async tx => {
    await tx.execute(sql`delete from messages where thread_id = ${threadId}`);
    await tx.execute(sql`update threads set pi_session_file = null, pi_session_id = null where id = ${threadId}`);
    await tx.execute(sql`delete from optmem_stores where user_id = ${userId}`);
  });
}

export async function assertEmptyBenchmarkMemory(db: AppDatabase, userId: number) {
  const dirty = await db.db.query(sql`
    select 1 where exists (select 1 from optmem_stores where user_id = ${userId} and next_id <> 0)
      or exists (select 1 from optmem_notes where user_id = ${userId})
      or exists (select 1 from optmem_summaries where user_id = ${userId})
  `);
  if (dirty.length) throw new Error("Benchmark memory was not empty at sample start.");
}

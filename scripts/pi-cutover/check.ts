import { sql } from "drizzle-orm";
import { ModalWorkspacesRepo } from "../../src/db/repos/modalWorkspaces.js";
import type { SqlExecutor } from "../../src/db/sql.js";

export async function inspect(db: SqlExecutor, deployment: string, app: string, phase: "before" | "after") {
  const problems: string[] = [];
  const count = async (query: ReturnType<typeof sql>) => {
    const [row] = await db.query<{ n: string | number }>(query);
    if (!row || !Number.isSafeInteger(Number(row.n))) throw new Error("Invalid count");
    return Number(row.n);
  };
  const tables = ["users", "threads", "messages", "files", "chat_schedules", "modal_user_volumes", "modal_workspaces", "optmem_notes"] as const;
  const totals: Record<string, number> = {};
  for (const table of tables) totals[table] = await count(sql`select count(*) n from ${sql.identifier(table)}`);
  const legacy = await count(sql`select count(*) n from threads where pi_session_file is not null`);
  const branches = await count(sql`select count(*) n from threads where parent_thread_id is not null`);
  const filesWithoutSource = await count(sql`select count(*) n from files f
    where not exists (select 1 from file_sources s where s.file_id=f.id)`);
  const boundVolumes = await count(sql`select count(volume_id) n from modal_user_volumes`);
  const unfinished = await count(sql`select count(*) n from turn_runs where status in ('queued','running','awaiting_delivery')`);
  const barriers = await count(sql`select count(*) n from thread_operation_barriers where lease_expires_at > ${Date.now()}`);
  const enabled = await count(sql`select count(*) n from chat_schedules where enabled=1`);
  const blocked = await count(sql`select count(*) n from chat_schedules s
    left join threads t on t.id=s.thread_id left join bot_allowed_users a on a.tg_id=s.user_id
    where s.enabled=1 and (t.id is null or t.archived<>0 or t.user_id<>s.user_id or a.tg_id is null)`);
  const [next] = await db.query<{ due: number | string | null }>(sql`select min(next_run_at) due from chat_schedules where enabled=1`);
  const nextDue = next?.due == null ? null : new Date(Number(next.due)).toISOString();
  const orphanBranches = await count(sql`select count(*) n from threads b left join threads p on p.id=b.parent_thread_id
    where b.parent_thread_id is not null and (p.id is null or p.user_id<>b.user_id)`);
  const index = db.dialect === "sqlite" ? "messages_fts" : "message_search";
  const indexed = await count(sql`select count(*) n from ${sql.identifier(index)}`);
  if (!await count(sql`select count(*) n from schema_migrations where name='thread-file-uuid-v1'`)) problems.push("Missing UUID migration");
  if (unfinished || barriers) problems.push("Drain active turns and operations");
  if (orphanBranches) problems.push("Invalid branch ownership");
  if (blocked) problems.push("Enabled schedules have archived chats or unavailable owners");
  if (totals.messages && !indexed) problems.push("Message search index is empty");
  await new ModalWorkspacesRepo(db).assertReady(deployment, app);
  let native;
  if (phase === "after") {
    const chats = await count(sql`select count(codex_thread_id) n from threads`);
    const checkpoints = await count(sql`select count(codex_turn_id) n from messages where role='assistant'`);
    const continued = await count(sql`select count(*) n from threads where pi_session_file is not null and codex_thread_id is not null`);
    native = { chats, checkpoints, continued };
  }
  return { totals, legacy, branches, indexed, filesWithoutSource, boundVolumes, unfinished, barriers,
    schedules: { enabled, blocked, nextDue }, native, problems };
}

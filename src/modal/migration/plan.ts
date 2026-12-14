import { sql } from "drizzle-orm";
import { hasModalSchema } from "../../db/repos/modalWorkspaces.js";
import type { SqlExecutor } from "../../db/sql.js";
import { unfinishedTurnStatuses } from "../../db/turnLifecycle.js";
import { sha256Hex } from "../../files/hash.js";
import { isUuid } from "../../utils/uuid.js";

export interface LegacySource {
  id: number;
  file_id: string;
  thread_id: string;
  user_id: number;
  locator_json: string;
  content_sha256: string;
  size: number;
  mime_type: string | null;
}

export interface LegacyChat {
  user_id: number;
  thread_id: string;
  legacy_id: string | null;
  sandbox_id: string | null;
  mapped_user: number | null;
  sources: LegacySource[];
}

export async function migrationPlan(db: SqlExecutor, deployment: string) {
  const conflicts = await db.query(sql`
    select 1 from thread_sandboxes where deployment_id <> ${deployment}
    union all select 1 from file_sources where transport = 'e2b' and connection_key <> ${deployment} limit 1
  `);
  if (conflicts.length) throw new Error("Unexpected E2B deployment. Verify SANDBOX_DEPLOYMENT_ID and DB_URL.");
  const threads = await db.query<Omit<LegacyChat, "sources">>(sql`
    select t.user_id, t.id as thread_id, l.legacy_id, s.sandbox_id, s.user_id as mapped_user
    from threads t
    left join legacy_uuid_ids l on l.kind = 'thread' and l.uuid = t.id
    left join thread_sandboxes s on s.thread_id = t.id and s.deployment_id = ${deployment}
    order by t.user_id, t.id
  `);
  const chats: LegacyChat[] = threads.map(row => ({ ...row, sources: [] }));
  const mapped = new Map<string, LegacyChat>();
  for (const chat of chats) {
    if (!isUuid(chat.thread_id) || !Number.isSafeInteger(chat.user_id) || chat.user_id <= 0) {
      throw new Error("Invalid thread or owner. Complete the UUID migration first.");
    }
    if (chat.sandbox_id !== null) {
      if (!chat.sandbox_id || chat.mapped_user !== chat.user_id || mapped.has(chat.sandbox_id)) {
        throw new Error("Ambiguous or mismatched E2B ownership.");
      }
      mapped.set(chat.sandbox_id, chat);
    }
  }
  const count = await db.query<{ total: number }>(sql`select count(*) as total from thread_sandboxes`);
  if (Number(count[0]!.total) !== mapped.size) throw new Error("Orphaned E2B mappings require reconciliation.");
  const sources = await db.query<LegacySource>(sql`
    select s.id, f.id as file_id, f.thread_id, f.user_id, s.locator_json, f.content_sha256, f.size, f.mime_type
    from file_sources s join files f on f.id = s.file_id
    where s.transport = 'e2b' and s.connection_key = ${deployment} order by s.id
  `);
  for (const source of sources) {
    const locator = JSON.parse(source.locator_json);
    const chat = mapped.get(locator.sandbox_id);
    if (!chat || chat.user_id !== source.user_id || chat.thread_id !== source.thread_id
        || locator.user_id !== chat.user_id || (locator.thread_id !== chat.thread_id
          && (!chat.legacy_id || String(locator.thread_id) !== chat.legacy_id))
        || !isUuid(source.file_id) || !/^[a-f0-9]{64}$/.test(source.content_sha256)
        || (locator.sha256 && source.content_sha256 !== locator.sha256)
        || (locator.size != null && source.size !== locator.size)) {
      throw new Error(`E2B source ${source.id} does not match its chat, owner or recorded file.`);
    }
    chat.sources.push(source);
  }
  const [files] = await db.query<{ total: number; missing: number }>(sql`
    select count(*) as total, count(*) filter (where not exists (
      select 1 from file_sources fs where fs.file_id = files.id
    )) as missing from files
  `);
  const [turns] = await db.query<{ total: number }>(sql`
    select count(*) as total from turn_runs where status in (${unfinishedTurnStatuses})
  `);
  const [messages] = await db.query<{ total: number; last_id: number | null }>(sql`
    select count(*) as total, max(id) as last_id from messages
  `);
  const [users] = await db.query<{ total: number }>(sql`select count(*) as total from users`);
  const summary = {
    deployment, registeredUsers: Number(users!.total), users: new Set(chats.map(chat => chat.user_id)).size, chats: chats.length,
    usersWithSandbox: new Set([...mapped.values()].map(chat => chat.user_id)).size,
    messages: Number(messages!.total), mapped: mapped.size, withoutSandbox: chats.length - mapped.size,
    files: Number(files!.total), filesWithoutSource: Number(files!.missing), sandboxSources: sources.length,
    unfinishedTurns: Number(turns!.total),
  };
  const fingerprint = sha256Hex(JSON.stringify({ deployment, chats, summary, lastMessage: messages!.last_id }));
  return { summary, fingerprint, chats };
}

// Receipts change as the copy proceeds and stay outside the source fingerprint.
export async function migrationProgress(db: SqlExecutor, deployment: string) {
  if (!await hasModalSchema(db)) return { copied: 0, verified: 0, bytes: 0 };
  const [row] = await db.query<{ copied: number; verified: number; bytes: number | string }>(sql`
    select count(manifest_sha256) as copied, count(verified_at) as verified,
      coalesce(sum(byte_count), 0) as bytes from modal_workspaces
    where deployment_id = ${deployment} and source_sandbox_id is not null
  `);
  return { copied: Number(row!.copied), verified: Number(row!.verified), bytes: Number(row!.bytes) };
}

export type MigrationPlan = Awaited<ReturnType<typeof migrationPlan>>;

export function checkLegacyOwner(
  deployment: string, chat: LegacyChat,
  info: { sandboxId: string; state: string; metadata?: Record<string, string> },
  requiredState: "paused" | "running" = "paused",
) {
  const meta = info.metadata;
  if (info.sandboxId !== chat.sandbox_id || info.state !== requiredState || meta?.app !== "ai-tg-bot"
      || meta.deployment !== deployment || meta.telegram_user_id !== String(chat.user_id)
      || (meta.thread_id !== chat.thread_id && (!chat.legacy_id || meta.thread_id !== chat.legacy_id))) {
    throw new Error(`E2B metadata or state mismatch for chat ${chat.thread_id}.`);
  }
}

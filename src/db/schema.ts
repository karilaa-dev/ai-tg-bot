import { activeTurnStatuses } from "./turnLifecycle.js";
import { sql } from "drizzle-orm";
import type { SqlExecutor } from "./sql.js";
import type { DialectName } from "./types.js";
import { refreshPostgresUserSearch } from "./userSearch.js";
import { migrateUuidIdentifiers } from "./uuidMigration.js";

export async function initializeSchema(db: SqlExecutor, dialect: DialectName): Promise<void> {
  if (dialect === "sqlite") {
    await db.execute(sql`pragma foreign_keys = on`);
    await db.execute(sql`pragma journal_mode = wal`);
  }
  await db.transaction(async (tx) => {
    if (dialect === "postgres") await tx.execute(sql`select pg_advisory_xact_lock(938472615)`);
    await migrateUuidIdentifiers(tx);
    if (dialect === "sqlite") await initializeSqlite(tx);
    else await initializePostgres(tx);
    if (dialect === "postgres") await tx.execute(sql`alter table users add column if not exists memory_enabled integer not null default 1 check(memory_enabled in (0, 1))`);
    else {
      const columns = await tx.query<{ name: string }>(sql`pragma table_info(users)`);
      if (!columns.some(column => column.name === "memory_enabled")) {
        await tx.execute(sql`alter table users add column memory_enabled integer not null default 1 check(memory_enabled in (0, 1))`);
      }
    }
    for (const table of ["threads", "turn_runs"]) {
      const definition = "origin text not null default 'telegram' check(origin in ('telegram', 'web'))";
      if (dialect === "postgres") await tx.execute(sql.raw(`alter table ${table} add column if not exists ${definition}`));
      else {
        const columns = await tx.query<{ name: string }>(sql.raw(`pragma table_info(${table})`));
        if (!columns.some(column => column.name === "origin")) await tx.execute(sql.raw(`alter table ${table} add column ${definition}`));
      }
    }
    if (dialect === "postgres") await tx.execute(sql`alter table turn_runs add column if not exists web_request_id text`);
    else {
      const columns = await tx.query<{ name: string }>(sql`pragma table_info(turn_runs)`);
      if (!columns.some(column => column.name === "web_request_id")) await tx.execute(sql`alter table turn_runs add column web_request_id text`);
    }
    if (dialect === "postgres") await tx.execute(sql`alter table turn_runs add column if not exists schedule_id text`);
    else {
      const columns = await tx.query<{ name: string }>(sql`pragma table_info(turn_runs)`);
      if (!columns.some(column => column.name === "schedule_id")) await tx.execute(sql`alter table turn_runs add column schedule_id text`);
    }
    await tx.execute(sql`create index if not exists turn_runs_schedule_thread_idx on turn_runs(thread_id, accepted_at) where schedule_id is not null`);
    const timeType = dialect === "postgres" ? sql`bigint` : sql`integer`;
    await tx.execute(sql`
      create table if not exists client_devices (
        id text primary key, user_id ${timeType} not null references users(tg_id) on delete cascade,
        token_hash text not null unique, name text not null,
        platform text not null check(platform in ('macos', 'windows', 'linux')),
        default_folder text not null, created_at ${timeType} not null
      )
    `);
    await tx.execute(sql`create index if not exists client_devices_user_idx on client_devices(user_id)`);
    // Toybox is website-only. Its histories never enter the main thread, search or turn tables.
    await tx.execute(sql`
      create table if not exists toybox_threads (
        id text primary key not null, user_id ${timeType} not null references users(tg_id) on delete cascade,
        toy text not null, title text not null, preview text not null, updated_at ${timeType} not null,
        revision integer not null, messages text not null
      )
    `);
    await tx.execute(sql`create index if not exists toybox_recent_idx on toybox_threads(user_id, updated_at desc, id desc)`);
    await tx.execute(sql`create index if not exists toybox_history_idx on toybox_threads(user_id, toy, updated_at desc, id desc)`);
    // Admins can sign in before registering with the bot, so there is no users FK.
    await tx.execute(sql`
      create table if not exists web_sessions (
        token_hash text primary key not null,
        user_id ${timeType} not null check(user_id > 0 and user_id <= 9007199254740991)
      )
    `);
    await tx.execute(sql`create index if not exists web_sessions_user_idx on web_sessions(user_id)`);
    // Passkey accounts are keyed like sessions, so admins without a bot profile can enroll too.
    // user_handle is the random WebAuthn user.id; it never reveals the Telegram ID to authenticators.
    // enrollment_prompt records the one-time offer per account, shared by every device: 'offered'
    // once a browser has shown it, whatever the answer, and 'enrolled' once a passkey is saved.
    await tx.execute(sql`
      create table if not exists web_passkey_accounts (
        user_id ${timeType} primary key not null check(user_id > 0 and user_id <= 9007199254740991),
        user_handle text not null unique,
        enrollment_prompt text not null default 'pending' check(enrollment_prompt in ('pending', 'offered', 'enrolled')),
        updated_at ${timeType} not null
      )
    `);
    await tx.execute(sql`
      create table if not exists web_passkeys (
        id text primary key not null,
        user_id ${timeType} not null references web_passkey_accounts(user_id) on delete cascade,
        public_key text not null,
        counter ${timeType} not null default 0 check(counter >= 0),
        transports text not null default '[]',
        device_type text not null check(device_type in ('singleDevice', 'multiDevice')),
        backed_up integer not null default 0 check(backed_up in (0, 1)),
        aaguid text not null,
        name text not null,
        created_at ${timeType} not null,
        last_used_at ${timeType}
      )
    `);
    await tx.execute(sql`create index if not exists web_passkeys_user_idx on web_passkeys(user_id)`);
    // The original CHECK applied the cloud minimum to every chat. SQLite
    // requires rebuilding this table to change that constraint.
    const legacySchedules = dialect === "sqlite" && (await tx.query(sql`
      select 1 from sqlite_master where type = 'table' and name = 'chat_schedules'
        and lower(sql) like '%between 60 and 525600%'
    `)).length > 0;
    if (legacySchedules) await tx.execute(sql`alter table chat_schedules rename to chat_schedules_hourly`);
    await tx.execute(sql`
      create table if not exists chat_schedules (
        id text primary key, user_id ${timeType} not null references users(tg_id),
        thread_id text not null unique references threads(id) on delete cascade,
        title text not null, prompt text not null,
        interval_minutes integer constraint schedule_interval_range check(interval_minutes between 1 and 525600),
        next_run_at ${timeType} not null, enabled integer not null default 1 check(enabled in (0, 1)),
        last_run_at ${timeType}, last_turn_id ${timeType} references turn_runs(id),
        created_at ${timeType} not null, updated_at ${timeType} not null
      )
    `);
    if (legacySchedules) {
      await tx.execute(sql`insert into chat_schedules select id, user_id, thread_id, title, prompt, interval_minutes,
        next_run_at, enabled, last_run_at, last_turn_id, created_at, updated_at from chat_schedules_hourly`);
      await tx.execute(sql`drop table chat_schedules_hourly`);
    } else if (dialect === "postgres" && (await tx.query(sql`
      select 1 from pg_constraint where conrelid = 'chat_schedules'::regclass and conname = 'chat_schedules_interval_minutes_check'
    `)).length) {
      await tx.execute(sql`alter table chat_schedules drop constraint chat_schedules_interval_minutes_check,
        add constraint schedule_interval_range check(interval_minutes between 1 and 525600)`);
    }
    await tx.execute(sql`create index if not exists chat_schedules_due_idx on chat_schedules(next_run_at) where enabled = 1`);
    await tx.execute(sql`create index if not exists chat_schedules_user_idx on chat_schedules(user_id)`);
    await tx.execute(sql`create unique index if not exists turn_runs_web_request_idx on turn_runs(user_id, thread_id, web_request_id) where web_request_id is not null`);
    for (const [table, name, definition] of [
      ["client_devices", "icon", "icon text check(icon in ('laptop', 'desktop', 'server', 'mini', 'workstation'))"],
      ["toybox_threads", "start_request_id", "start_request_id text"],
      ["browser_use_profiles", "session_id", "session_id text"],
      ["browser_use_profiles", "session_timeout_at", "session_timeout_at bigint"],
      // The legacy Pi columns remain untouched until a separate history migration.
      ["threads", "device_workspace", "device_workspace text"],
      ["threads", "codex_thread_id", "codex_thread_id text"],
      ["threads", "codex_memory_revision", "codex_memory_revision integer"],
      ["messages", "codex_turn_id", "codex_turn_id text"],
      ["turn_runs", "steering_open", "steering_open integer not null default 0"],
      ["turn_runs", "steer_into_id", `steer_into_id ${dialect === "postgres" ? "bigint" : "integer"} references turn_runs(id)`],
      ["turn_runs", "idle_compaction_expires_at", `idle_compaction_expires_at ${dialect === "postgres" ? "bigint" : "integer"}`],
      ["files", "requires_message", "requires_message integer not null default 0 check(requires_message in (0, 1))"],
      ["optmem_notes", "deleted", "deleted integer not null default 0 check(deleted in (0, 1))"],
      ["optmem_stores", "revision", "revision integer not null default 0"],
      // An IANA time zone such as Europe/Berlin; tz_offset_min keeps its offset at save time for older readers.
      ["users", "tz_name", "tz_name text"],
      ["users", "cloud_activity", "cloud_activity integer not null default 0 check(cloud_activity in (0, 1))"],
      ["chat_schedules", "follow_up_until", "follow_up_until bigint"],
    ]) {
      if (dialect === "postgres") await tx.execute(sql.raw(`alter table ${table} add column if not exists ${definition}`));
      else {
        const columns = await tx.query<{ name: string }>(sql.raw(`pragma table_info(${table})`));
        if (!columns.some(column => column.name === name)) await tx.execute(sql.raw(`alter table ${table} add column ${definition}`));
      }
    }
    await tx.execute(sql`create unique index if not exists toybox_start_idx on toybox_threads(user_id, toy, start_request_id)`);
    await tx.execute(sql`create index if not exists turn_runs_steer_into_idx on turn_runs(steer_into_id) where steer_into_id is not null`);
    await tx.execute(sql`create index if not exists turn_runs_idle_compaction_idx on turn_runs(idle_compaction_expires_at)
      where idle_compaction_expires_at is not null`);
    await tx.execute(sql`create index if not exists turn_runs_usage_idx on turn_runs(thread_id, id)
      where status <> 'queued' and steer_into_id is null`);
    await tx.execute(sql`create index if not exists files_web_upload_user_idx on files(user_id) where requires_message = 1`);
    await tx.execute(sql`
      create table if not exists web_upload_reservations (
        id text primary key, user_id ${timeType} not null,
        bytes ${timeType} not null check(bytes >= 0),
        write_bytes ${timeType} not null default 0 check(write_bytes >= 0), disk_key text, expires_at ${timeType} not null
      )
    `);
    // Durable ownership of unaccepted upload artifacts, so a crashed request's files, bytes and temporary
    // directories can be reclaimed after its lease expires. Directories are recorded by generated token only.
    await tx.execute(sql`
      create table if not exists web_upload_items (
        id text primary key, lease_id text not null, user_id ${timeType} not null,
        kind text not null check(kind in ('file', 'directory')), target text not null,
        instance text not null, created_at ${timeType} not null
      )
    `);
    await tx.execute(sql`create index if not exists web_upload_items_lease_idx on web_upload_items(lease_id)`);
    await tx.execute(sql`create unique index if not exists web_upload_items_target_idx on web_upload_items(kind, target)`);
    // Filesystem removals still owed after their database rows are gone; retried until they succeed.
    await tx.execute(sql`
      create table if not exists web_upload_cleanup (
        id text primary key, kind text not null check(kind in ('file', 'directory')), target text not null,
        instance text not null, attempts integer not null default 0,
        next_attempt_at ${timeType} not null, created_at ${timeType} not null
      )
    `);
    await tx.execute(sql`create unique index if not exists web_upload_cleanup_target_idx on web_upload_cleanup(kind, target)`);
    await tx.execute(sql`create index if not exists web_upload_cleanup_due_idx on web_upload_cleanup(instance, next_attempt_at)`);
  }, { rebuildSqliteTables: true });
}

async function initializeSqlite(db: SqlExecutor): Promise<void> {
  await db.execute(sql`
    create table if not exists users (
      tg_id integer primary key,
      first_name text,
      username text,
      lang text not null default 'en',
      tz_offset_min integer,
      stream_mode integer not null default 1,
      created_at integer not null
    )
  `);
  await initializeCommonTables(db, "integer primary key autoincrement", "integer", "blob");
  await db.execute(sql`create virtual table if not exists messages_fts using fts5(text, message_id unindexed, thread_id unindexed)`);
  await db.execute(sql`create virtual table if not exists chunks_fts using fts5(text, chunk_id unindexed, file_id unindexed)`);
}

async function initializePostgres(db: SqlExecutor): Promise<void> {
  await db.execute(sql`
    create table if not exists users (
      tg_id bigint primary key,
      first_name text,
      username text,
      lang text not null default 'en',
      tz_offset_min integer,
      stream_mode integer not null default 1,
      created_at bigint not null
    )
  `);
  await initializePostgresUserSearch(db);
  await initializeCommonTables(db, "bigserial primary key", "bigint", "bytea");
  await db.execute(sql`
    create table if not exists message_search (
      message_id bigint primary key references messages(id) on delete cascade,
      thread_id text not null,
      text text not null,
      ts tsvector not null
    )
  `);
  await db.execute(sql`create index if not exists message_search_ts_idx on message_search using gin(ts)`);
  await db.execute(sql`create index if not exists message_search_thread_idx on message_search(thread_id)`);
  await db.execute(sql`
    create table if not exists chunk_search (
      chunk_id bigint primary key references file_chunks(id) on delete cascade,
      file_id text not null,
      text text not null,
      ts tsvector not null
    )
  `);
  await db.execute(sql`create index if not exists chunk_search_ts_idx on chunk_search using gin(ts)`);
  await db.execute(sql`create index if not exists chunk_search_file_idx on chunk_search(file_id)`);
}

async function initializePostgresUserSearch(db: SqlExecutor): Promise<void> {
  await db.execute(sql`alter table users add column if not exists first_name_search text`);
  await db.execute(sql`alter table users add column if not exists username_search text`);
  await db.execute(sql`
    create index if not exists users_search_pending_idx on users(tg_id)
    where first_name_search is null or username_search is null
  `);
  // Older app versions update identities without updating their normalized
  // fields. Mark those rows for repair without relying on PostgreSQL's locale.
  await db.execute(sql`
    create or replace function invalidate_user_search() returns trigger language plpgsql as $$
    begin
      if new.first_name is distinct from old.first_name
        and new.first_name_search is not distinct from old.first_name_search then
        new.first_name_search := null;
      end if;
      if new.username is distinct from old.username
        and new.username_search is not distinct from old.username_search then
        new.username_search := null;
      end if;
      return new;
    end;
    $$
  `);
  await db.execute(sql`
    create or replace trigger users_invalidate_search before update of first_name, username on users
    for each row execute function invalidate_user_search()
  `);
  await refreshPostgresUserSearch(db);
}

async function initializeCommonTables(
  db: SqlExecutor,
  idType: string,
  intType: string,
  blobType: string,
): Promise<void> {
  await db.execute(sql.raw(`
    create table if not exists optmem_stores (
      user_id ${intType} primary key references users(tg_id) on delete cascade,
      next_id ${intType} not null default 0 check(next_id >= 0)
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists optmem_notes (
      user_id ${intType} not null references optmem_stores(user_id) on delete cascade,
      id ${intType} not null check(id >= 0),
      date text not null,
      content ${blobType} not null,
      primary key(user_id, id)
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists optmem_summaries (
      user_id ${intType} not null references optmem_stores(user_id) on delete cascade,
      size ${intType} not null check(size >= 2),
      block_index ${intType} not null check(block_index >= 0),
      content ${blobType} not null,
      primary key(user_id, size, block_index)
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists threads (
      id text primary key not null,
      user_id ${intType} not null references users(tg_id),
      topic_id integer,
      parent_thread_id text,
      fork_point_message_id ${intType},
      title text not null,
      title_source text not null default 'explicit',
      title_attempts integer not null default 0,
      topic_title_synced integer not null default 1,
      pi_session_file text,
      pi_session_id text,
      archived integer not null default 0,
      created_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists telegram_topic_titles (
      chat_id ${intType} not null,
      topic_id integer not null,
      name text,
      requested_activity_title text,
      primary key(chat_id, topic_id)
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists modal_user_volumes (
      deployment_id text not null,
      user_id ${intType} not null references users(tg_id),
      app_name text not null,
      volume_name text not null unique,
      volume_id text unique,
      primary key(deployment_id, user_id)
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists modal_workspaces (
      deployment_id text not null,
      user_id ${intType} not null,
      thread_id text not null references threads(id) on delete cascade,
      workspace_id text not null unique,
      verified_at ${intType},
      primary key(deployment_id, thread_id),
      foreign key(deployment_id, user_id) references modal_user_volumes(deployment_id, user_id)
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists browser_use_profiles (
      deployment_id text not null,
      user_id ${intType} not null references users(tg_id) on delete cascade,
      provider_user_key text not null unique,
      profile_id text,
      created_at ${intType} not null,
      updated_at ${intType} not null,
      primary key(deployment_id, user_id)
    )
  `));
  await db.execute(sql.raw(`create unique index if not exists browser_use_profiles_profile_idx on browser_use_profiles(profile_id) where profile_id is not null`));
  await db.execute(sql.raw(`
    create table if not exists messages (
      id ${idType},
      thread_id text not null references threads(id),
      role text not null,
      kind text not null,
      content_json text not null,
      text_plain text not null,
      thinking text,
      tg_message_id ${intType},
      pi_entry_id text,
      created_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists telegram_question_updates (
      telegram_update_id ${intType} primary key,
      message_id ${intType} not null references messages(id) on delete cascade
    )
  `));
  await db.execute(sql.raw(`create index if not exists messages_thread_id_idx on messages(thread_id, id)`));
  await db.execute(sql.raw(`
    create table if not exists thread_reads (
      user_id ${intType} not null references users(tg_id) on delete cascade,
      thread_id text not null references threads(id) on delete cascade,
      message_id ${intType} not null references messages(id),
      primary key(user_id, thread_id)
    )
  `));
  await db.execute(sql`create index if not exists messages_thread_activity_idx on messages(thread_id, created_at)`);
  await db.execute(sql.raw(`
    create table if not exists thread_operation_barriers (
      thread_id text primary key references threads(id) on delete cascade,
      owner_id text not null,
      operation text not null,
      snapshot_message_id ${intType},
      lease_expires_at ${intType} not null,
      created_at ${intType} not null,
      updated_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists turn_runs (
      id ${idType},
      user_id ${intType} not null references users(tg_id),
      thread_id text not null references threads(id),
      user_message_id ${intType} not null unique references messages(id),
      chat_id ${intType} not null,
      message_thread_id ${intType},
      locale text not null,
      status text not null,
      delivery_status text not null default 'pending',
      result_message_id ${intType},
      provider text,
      model text,
      usage_json text,
      failure_code text,
      owner_id text,
      lease_expires_at ${intType},
      cancel_requested_at ${intType},
      accepted_at ${intType} not null,
      started_at ${intType},
      finished_at ${intType},
      updated_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`create index if not exists turn_runs_thread_fifo_idx on turn_runs(thread_id, status, id)`));
  await db.execute(sql.raw(`create index if not exists turn_runs_status_idx on turn_runs(status, id)`));
  await db.execute(sql.raw(`create index if not exists turn_runs_result_message_idx on turn_runs(result_message_id)`));
  await db.execute(sql`create unique index if not exists turn_runs_one_active_thread_idx on turn_runs(thread_id) where status in (${activeTurnStatuses})`);
  await db.execute(sql.raw(`
    create table if not exists turn_run_sources (
      turn_run_id ${intType} not null references turn_runs(id) on delete cascade,
      telegram_update_id ${intType} not null unique,
      telegram_message_id ${intType},
      created_at ${intType} not null,
      primary key(turn_run_id, telegram_update_id)
    )
  `));
  await db.execute(sql.raw(`create index if not exists turn_run_sources_run_idx on turn_run_sources(turn_run_id)`));
  await db.execute(sql.raw(`
    create table if not exists turn_activity_sync (
      turn_run_id ${intType} primary key references turn_runs(id) on delete cascade,
      synced_working integer,
      generation integer not null default 0,
      owner_id text,
      lease_expires_at ${intType},
      retry_at ${intType} not null default 0
    )
  `));
  // Existing turns may have indicators left by an earlier deployment.
  await db.execute(sql`
    insert into turn_activity_sync(turn_run_id)
    select id from turn_runs where true on conflict(turn_run_id) do nothing
  `);
  await db.execute(sql.raw(`
    create table if not exists files (
      id text primary key not null,
      user_id ${intType} not null references users(tg_id),
      thread_id text not null references threads(id),
      message_id ${intType},
      type text not null,
      content_sha256 text,
      mime_type text,
      extraction_status text not null default 'ready',
      name text not null,
      size integer not null,
      content_md text,
      summary text,
      outline_json text,
      is_inline integer not null,
      created_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`create index if not exists files_content_sha256_idx on files(content_sha256, type, size)`));
  await db.execute(sql`create index if not exists files_message_id_idx on files(message_id)`);
  await db.execute(sql.raw(`
    create table if not exists audio_transcripts (
      id text primary key,
      user_id ${intType} not null references users(tg_id) on delete cascade,
      thread_id text not null references threads(id) on delete cascade,
      source_file_id text references files(id) on delete cascade,
      source_message_id ${intType} references messages(id) on delete cascade,
      telegram_update_id ${intType},
      text text not null,
      model text not null,
      created_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists file_sources (
      id ${idType},
      file_id text not null references files(id) on delete cascade,
      transport text not null,
      connection_key text not null,
      remote_key text not null,
      locator_json text not null,
      mime_type text,
      last_verified_at ${intType},
      created_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`create index if not exists file_sources_file_id_idx on file_sources(file_id)`));
  await db.execute(sql.raw(`create unique index if not exists file_sources_remote_idx on file_sources(transport, connection_key, remote_key)`));
  await db.execute(sql.raw(`
    create table if not exists telegram_file_refs (
      id ${idType},
      file_id text not null references files(id) on delete cascade,
      telegram_file_id text not null,
      telegram_file_unique_id text,
      direction text not null,
      media_kind text not null,
      telegram_message_id ${intType},
      width integer,
      height integer,
      telegram_size ${intType},
      is_primary integer not null,
      first_seen_at ${intType} not null,
      last_seen_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`create unique index if not exists telegram_file_refs_file_tg_idx on telegram_file_refs(file_id, telegram_file_id)`));
  await db.execute(sql.raw(`create index if not exists telegram_file_refs_unique_idx on telegram_file_refs(telegram_file_unique_id)`));
  await db.execute(sql.raw(`create index if not exists telegram_file_refs_restore_idx on telegram_file_refs(file_id, is_primary, last_seen_at)`));
  await db.execute(sql.raw(`
    create table if not exists sandbox_file_restore_status (
      deployment_id text not null,
      thread_id text not null references threads(id) on delete cascade,
      sandbox_id text not null,
      file_id text not null references files(id) on delete cascade,
      telegram_file_ref_id ${intType} references telegram_file_refs(id) on delete set null,
      sandbox_name text not null,
      status text not null,
      restored_size ${intType},
      restored_sha256 text,
      error_code text,
      error_detail text,
      attempted_at ${intType} not null,
      completed_at ${intType},
      primary key(deployment_id, sandbox_id, file_id)
    )
  `));
  await db.execute(sql.raw(`create index if not exists sandbox_file_restore_thread_idx on sandbox_file_restore_status(deployment_id, thread_id, attempted_at)`));
  await db.execute(sql.raw(`
    create table if not exists file_chunks (
      id ${idType},
      file_id text not null references files(id),
      idx integer not null,
      heading_path text,
      content text not null,
      created_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`create unique index if not exists file_chunks_file_idx_idx on file_chunks(file_id, idx)`));
  await db.execute(sql.raw(`
    create table if not exists message_files (
      message_id ${intType} not null references messages(id) on delete cascade,
      file_id text not null references files(id) on delete cascade,
      display_name text,
      caption text,
      created_at ${intType} not null,
      primary key(message_id, file_id)
    )
  `));
  await db.execute(sql.raw(`create index if not exists message_files_file_id_idx on message_files(file_id)`));
  await db.execute(sql.raw(`
    create table if not exists tool_images (
      id text primary key not null,
      message_id ${intType} not null references messages(id) on delete cascade,
      thumbnail ${blobType} not null,
      full_image ${blobType} not null
    )
  `));
  await db.execute(sql.raw(`create index if not exists tool_images_message_idx on tool_images(message_id)`));
  await db.execute(sql.raw(`
    create table if not exists web_file_blobs (
      file_id text primary key references files(id) on delete cascade,
      bytes ${blobType} not null
    )
  `));
  await db.execute(sql.raw(`
    create table if not exists embeddings (
      id ${idType},
      kind text not null,
      ref_id ${intType} not null,
      model text,
      dim integer not null,
      vector ${blobType} not null,
      created_at ${intType} not null
    )
  `));
  await db.execute(sql.raw(`create unique index if not exists embeddings_kind_ref_idx on embeddings(kind, ref_id)`));
}

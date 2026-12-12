// Frozen pre-UUID schema, used to test upgrades from existing installations.
import { sql } from "drizzle-orm";
import type { SqlExecutor } from "../../../src/db/sql.js";

export async function initializeLegacySchema(db: SqlExecutor): Promise<void> {
  await db.execute(sql`pragma foreign_keys = on`);
  await db.execute(sql`pragma journal_mode = wal`);
  await db.transaction(createLegacyTables);
}

async function createLegacyTables(db: SqlExecutor): Promise<void> {
  await db.execute(sql`
    create table if not exists users (
      tg_id integer primary key,
      first_name text,
      username text,
      lang text not null default 'en',
      tz_offset_min integer,
      stream_mode integer not null default 1,
      created_at integer not null,
      memory_enabled integer not null default 1 check(memory_enabled in (0, 1)),
      tz_name text
    )
  `);
  await db.execute(sql`
    create table if not exists optmem_stores (
      user_id integer primary key references users(tg_id) on delete cascade,
      next_id integer not null default 0 check(next_id >= 0),
      revision integer not null default 0
    )
  `);
  await db.execute(sql`
    create table if not exists optmem_notes (
      user_id integer not null references optmem_stores(user_id) on delete cascade,
      id integer not null check(id >= 0),
      date text not null,
      content blob not null,
      deleted integer not null default 0 check(deleted in (0, 1)),
      primary key(user_id, id)
    )
  `);
  await db.execute(sql`
    create table if not exists optmem_summaries (
      user_id integer not null references optmem_stores(user_id) on delete cascade,
      size integer not null check(size >= 2),
      block_index integer not null check(block_index >= 0),
      content blob not null,
      primary key(user_id, size, block_index)
    )
  `);
  await db.execute(sql`
    create table if not exists threads (
      id integer primary key autoincrement,
      user_id integer not null references users(tg_id),
      topic_id integer,
      parent_thread_id integer,
      fork_point_message_id integer,
      title text not null,
      title_source text not null default 'explicit',
      title_attempts integer not null default 0,
      topic_title_synced integer not null default 1,
      pi_session_file text,
      pi_session_id text,
      archived integer not null default 0,
      created_at integer not null,
      origin text not null default 'telegram' check(origin in ('telegram', 'web'))
    )
  `);
  await db.execute(sql`
    create table if not exists telegram_topic_titles (
      chat_id integer not null,
      topic_id integer not null,
      name text,
      requested_activity_title text,
      primary key(chat_id, topic_id)
    )
  `);
  await db.execute(sql`
    create table if not exists thread_sandboxes (
      deployment_id text not null,
      user_id integer not null references users(tg_id),
      thread_id integer not null references threads(id) on delete cascade,
      sandbox_id text not null unique,
      created_at integer not null,
      updated_at integer not null,
      primary key(deployment_id, thread_id)
    )
  `);
  await db.execute(sql`
    create table if not exists browser_use_profiles (
      deployment_id text not null,
      user_id integer not null references users(tg_id) on delete cascade,
      provider_user_key text not null unique,
      profile_id text,
      created_at integer not null,
      updated_at integer not null,
      primary key(deployment_id, user_id)
    )
  `);
  await db.execute(sql`create unique index if not exists browser_use_profiles_profile_idx on browser_use_profiles(profile_id) where profile_id is not null`);
  await db.execute(sql`
    create table if not exists messages (
      id integer primary key autoincrement,
      thread_id integer not null references threads(id),
      role text not null,
      kind text not null,
      content_json text not null,
      text_plain text not null,
      thinking text,
      tg_message_id integer,
      pi_entry_id text,
      created_at integer not null
    )
  `);
  await db.execute(sql`create index if not exists messages_thread_id_idx on messages(thread_id, id)`);
  await db.execute(sql`
    create table if not exists thread_reads (
      user_id integer not null references users(tg_id) on delete cascade,
      thread_id integer not null references threads(id) on delete cascade,
      message_id integer not null references messages(id),
      primary key(user_id, thread_id)
    )
  `);
  await db.execute(sql`create index if not exists messages_thread_activity_idx on messages(thread_id, created_at)`);
  await db.execute(sql`
    create table if not exists thread_operation_barriers (
      thread_id integer primary key references threads(id) on delete cascade,
      owner_id text not null,
      operation text not null,
      snapshot_message_id integer,
      lease_expires_at integer not null,
      created_at integer not null,
      updated_at integer not null
    )
  `);
  await db.execute(sql`
    create table if not exists turn_runs (
      id integer primary key autoincrement,
      user_id integer not null references users(tg_id),
      thread_id integer not null references threads(id),
      user_message_id integer not null unique references messages(id),
      chat_id integer not null,
      message_thread_id integer,
      locale text not null,
      status text not null,
      delivery_status text not null default 'pending',
      result_message_id integer,
      provider text,
      model text,
      usage_json text,
      failure_code text,
      owner_id text,
      lease_expires_at integer,
      cancel_requested_at integer,
      accepted_at integer not null,
      started_at integer,
      finished_at integer,
      updated_at integer not null,
      origin text not null default 'telegram' check(origin in ('telegram', 'web')),
      web_request_id text
    )
  `);
  await db.execute(sql`create unique index if not exists turn_runs_web_request_idx on turn_runs(user_id, thread_id, web_request_id) where web_request_id is not null`);
  await db.execute(sql`create index if not exists turn_runs_thread_fifo_idx on turn_runs(thread_id, status, id)`);
  await db.execute(sql`create index if not exists turn_runs_status_idx on turn_runs(status, id)`);
  await db.execute(sql`create index if not exists turn_runs_result_message_idx on turn_runs(result_message_id)`);
  await db.execute(sql`create unique index if not exists turn_runs_one_active_thread_idx on turn_runs(thread_id) where status in ('running', 'awaiting_delivery')`);
  await db.execute(sql`
    create table if not exists turn_run_sources (
      turn_run_id integer not null references turn_runs(id) on delete cascade,
      telegram_update_id integer not null unique,
      telegram_message_id integer,
      created_at integer not null,
      primary key(turn_run_id, telegram_update_id)
    )
  `);
  await db.execute(sql`create index if not exists turn_run_sources_run_idx on turn_run_sources(turn_run_id)`);
  await db.execute(sql`
    create table if not exists turn_activity_sync (
      turn_run_id integer primary key references turn_runs(id) on delete cascade,
      synced_working integer,
      generation integer not null default 0,
      owner_id text,
      lease_expires_at integer,
      retry_at integer not null default 0
    )
  `);
  // Existing turns may have indicators left by an earlier deployment.
  await db.execute(sql`
    insert into turn_activity_sync(turn_run_id)
    select id from turn_runs where true on conflict(turn_run_id) do nothing
  `);
  await db.execute(sql`
    create table if not exists files (
      id integer primary key autoincrement,
      user_id integer not null references users(tg_id),
      thread_id integer not null references threads(id),
      message_id integer,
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
      created_at integer not null,
      requires_message integer not null default 0 check(requires_message in (0, 1))
    )
  `);
  await db.execute(sql`create index if not exists files_content_sha256_idx on files(content_sha256, type, size)`);
  await db.execute(sql`create index if not exists files_message_id_idx on files(message_id)`);
  await db.execute(sql`
    create table if not exists audio_transcripts (
      id text primary key,
      user_id integer not null references users(tg_id) on delete cascade,
      thread_id integer not null references threads(id) on delete cascade,
      source_file_id integer references files(id) on delete cascade,
      source_message_id integer references messages(id) on delete cascade,
      telegram_update_id integer,
      text text not null,
      model text not null,
      created_at integer not null
    )
  `);
  await db.execute(sql`
    create table if not exists file_sources (
      id integer primary key autoincrement,
      file_id integer not null references files(id) on delete cascade,
      transport text not null,
      connection_key text not null,
      remote_key text not null,
      locator_json text not null,
      mime_type text,
      last_verified_at integer,
      created_at integer not null
    )
  `);
  await db.execute(sql`create index if not exists file_sources_file_id_idx on file_sources(file_id)`);
  await db.execute(sql`create unique index if not exists file_sources_remote_idx on file_sources(transport, connection_key, remote_key)`);
  await db.execute(sql`
    create table if not exists telegram_file_refs (
      id integer primary key autoincrement,
      file_id integer not null references files(id) on delete cascade,
      telegram_file_id text not null,
      telegram_file_unique_id text,
      direction text not null,
      media_kind text not null,
      telegram_message_id integer,
      width integer,
      height integer,
      telegram_size integer,
      is_primary integer not null,
      first_seen_at integer not null,
      last_seen_at integer not null
    )
  `);
  await db.execute(sql`create unique index if not exists telegram_file_refs_file_tg_idx on telegram_file_refs(file_id, telegram_file_id)`);
  await db.execute(sql`create index if not exists telegram_file_refs_unique_idx on telegram_file_refs(telegram_file_unique_id)`);
  await db.execute(sql`create index if not exists telegram_file_refs_restore_idx on telegram_file_refs(file_id, is_primary, last_seen_at)`);
  await db.execute(sql`
    create table if not exists sandbox_file_restore_status (
      deployment_id text not null,
      thread_id integer not null references threads(id) on delete cascade,
      sandbox_id text not null,
      file_id integer not null references files(id) on delete cascade,
      telegram_file_ref_id integer references telegram_file_refs(id) on delete set null,
      sandbox_name text not null,
      status text not null,
      restored_size integer,
      restored_sha256 text,
      error_code text,
      error_detail text,
      attempted_at integer not null,
      completed_at integer,
      primary key(deployment_id, sandbox_id, file_id)
    )
  `);
  await db.execute(sql`create index if not exists sandbox_file_restore_thread_idx on sandbox_file_restore_status(deployment_id, thread_id, attempted_at)`);
  await db.execute(sql`
    create table if not exists file_chunks (
      id integer primary key autoincrement,
      file_id integer not null references files(id),
      idx integer not null,
      heading_path text,
      content text not null,
      created_at integer not null
    )
  `);
  await db.execute(sql`create unique index if not exists file_chunks_file_idx_idx on file_chunks(file_id, idx)`);
  await db.execute(sql`
    create table if not exists message_files (
      message_id integer not null references messages(id) on delete cascade,
      file_id integer not null references files(id) on delete cascade,
      display_name text,
      caption text,
      created_at integer not null,
      primary key(message_id, file_id)
    )
  `);
  await db.execute(sql`create index if not exists message_files_file_id_idx on message_files(file_id)`);
  await db.execute(sql`
    create table if not exists web_file_blobs (
      file_id integer primary key references files(id) on delete cascade,
      bytes blob not null
    )
  `);
  await db.execute(sql`
    create table if not exists embeddings (
      id integer primary key autoincrement,
      kind text not null,
      ref_id integer not null,
      model text,
      dim integer not null,
      vector blob not null,
      created_at integer not null
    )
  `);
  await db.execute(sql`create unique index if not exists embeddings_kind_ref_idx on embeddings(kind, ref_id)`);
  await db.execute(sql`create virtual table if not exists messages_fts using fts5(text, message_id unindexed, thread_id unindexed)`);
  await db.execute(sql`create virtual table if not exists chunks_fts using fts5(text, chunk_id unindexed, file_id unindexed)`);
}

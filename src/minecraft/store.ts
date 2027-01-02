import { sql } from "drizzle-orm";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createDatabase } from "../db/index.js";
import { join } from "node:path";
import { queryOne, type SqlExecutor } from "../db/sql.js";
import { WebHttpError } from "../web/auth.js";
import type { ToyThread } from "../web/chat-types.js";
import { toyThreadSummary } from "../web/toybox.js";
import { inferenceUsageFromCalls, type InferenceUsageCall } from "../codex/usage.js";
import { MAX_LIFETIME_MS } from "../modal/client.js";
import type { MinecraftMeter } from "./agents.js";
import { fileType } from "./files.js";
import { initializeNotebook } from "./notebook.js";
import { recordStorage, storageSchema } from "./storage.js";
import { maxMinecraftFile, keepsPlayerOnline, openTask, type Activity, type Board, type BotFile, type Profile, type ServerInfo } from "./types.js";

export interface State extends Board {
  workspace?: { deployment: string; id: string; ready: boolean; dedicated?: boolean };
  executorName?: string;
  codex?: string;
  toolVersion?: string | number;
  worldSince?: number;
  session?: string;
  inventorySession?: string;
  ownerSince?: number;
  outbox?: { request: string; sending?: boolean }[];
  manual?: boolean;
  disconnectedAt?: number;
  idleSince?: number;
  idleCompact?: { expiresAt: number; provider: string; model: string };
  generation: number;
  inFlight?: string;
}
export type Entry = Omit<Activity, "at" | "id"> & {
  request?: string; at?: number; result?: unknown; storageIntent?: { pos: number[]; transfer: boolean };
};
export type Bot = { user: number; profile: Profile; credential: string; server?: ServerInfo; thread?: string; state: State };
export type ConfiguredBot = Bot & { thread: string; server: ServerInfo };
export const fresh = (): State => ({ tasks: [], player: "offline", paused: false, generation: 0 });
export function publicBoard(state: State): Board {
  const { tasks, player, paused, started, issue, last, death, inventory, owner } = state;
  const progress = state.progress;
  const current = progress?.task ? tasks.find(t => t.id === progress.task) : undefined;
  return { tasks, player, paused, started, issue, last, death, inventory, owner, schedule: state.schedule, trustServerWhispers: state.trustServerWhispers,
    progress: current && openTask(current) ? progress : undefined };
}
function readState(raw: string): State {
  // Keep only current fields when reading a profile created by an older worker.
  const state: State = JSON.parse(raw);
  const { codex, toolVersion, worldSince, session, inventorySession, ownerSince, outbox, manual, disconnectedAt, idleCompact, generation, inFlight } = state;
  return { ...publicBoard(state), workspace: state.workspace, executorName: state.executorName, idleSince: state.idleSince, codex, toolVersion, worldSince, session, inventorySession, ownerSince, outbox, manual, disconnectedAt, idleCompact, generation, inFlight };
}
export function required(bot?: Bot): asserts bot is ConfiguredBot {
  if (!bot?.thread || !bot.server) throw new WebHttpError(409, "Finish Minecraft setup first.");
}
// Earlier replies have no recipient. They remain in the full log without
// attributing them to the wrong player based on timing or display name.
const whisperPeer = sql`case when kind='chat' then json_extract(payload,'$.senderUuid')
  else json_extract(payload,'$.recipientUuid') end`;
const whispers = sql`and kind in ('chat','reply') and json_extract(payload,'$.channel')='whisper'`;

export class MinecraftStore {
  onIdleChange?: (user: number, session: string, since?: number) => void;
  private connections = new Map<number, Promise<SqlExecutor>>();
  private candidates = new Set<number>();
  // Player tracking drops offline accounts. Their saved checks must still run.
  private wakes = new Map<number, number>();
  trackWake(user: number, state?: State) {
    if (state?.schedule?.enabled && !state.paused && !state.manual) this.wakes.set(user, state.schedule.nextRunAt);
    else this.wakes.delete(user);
  }
  due(now: number) {
    return [...this.wakes].filter(([, at]) => at <= now).map(([user]) => user);
  }
  private closed = false;

  constructor(readonly root: string, readonly budget: number) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(root)) {
      if (/^[1-9]\d{0,15}\.sqlite$/.test(name)) this.candidates.add(parseInt(name, 10));
    }
  }
  private path(user: number) {
    if (!Number.isSafeInteger(user) || user <= 0) throw new Error("Invalid Minecraft owner");
    return join(this.root, user + ".sqlite");
  }
  private async open(user: number) {
    const path = this.path(user);
    writeFileSync(path, "", { flag: "a", mode: 0o600 });
    const { db } = createDatabase({ DB_URL: "sqlite:" + path });
    try {
      await db.execute(sql`pragma foreign_keys = on`);
      await db.execute(sql`pragma journal_mode = wal`);
      await db.execute(sql`pragma secure_delete = on`);
      // Never run the chat schema or migrations in a player's private database.
      await db.transaction(async tx => {
        await tx.execute(sql`create table if not exists toybox_threads (
          id text primary key, user_id integer not null unique, toy text not null, title text not null,
          preview text not null, updated_at integer not null, revision integer not null
        )`);
        await tx.execute(sql`create table if not exists minecraft_bots (
          user_id integer primary key check(user_id = ${sql.raw(String(user))}), uuid text not null, credential text not null, profile text not null,
          thread_id text unique references toybox_threads(id), server text, state text not null
        )`);
        await tx.execute(sql`create table if not exists minecraft_events (
          id integer primary key, thread_id text not null references toybox_threads(id), at_ms integer not null,
          kind text not null, payload text not null, request_id text unique
        )`);
        await tx.execute(sql`create index if not exists mc_history on minecraft_events(kind,id)`);
        await tx.execute(sql`create table if not exists minecraft_files (
          id text primary key, thread_id text not null references toybox_threads(id),
          name text not null, size integer not null, created_at integer not null, data blob not null
        )`);
        await tx.execute(sql`create index if not exists mc_files on minecraft_files(created_at)`);
        await tx.execute(storageSchema);
        await initializeNotebook(tx);
        await tx.execute(sql`create index if not exists mc_transcript on minecraft_events(thread_id,id)
          where kind in ('owner','bot','compact')`);
        await tx.execute(sql`create table if not exists minecraft_usage (
          native_thread text not null, turn_id text not null, counter integer not null,
          at_ms integer not null, usage_json text, primary key(native_thread, turn_id, counter)
        )`);
        await tx.execute(sql`create index if not exists mc_usage_time on minecraft_usage(at_ms)`);
        await tx.execute(sql`create table if not exists minecraft_sessions (
          session text primary key, started integer not null, ended integer
        )`);
        const version = await queryOne<{ user_version: number }>(tx, sql`pragma user_version`);
        if ((version?.user_version ?? 0) < 3) {
          // Older logs identify successful connections and their last recorded
          // system event. A successful reattach keeps the existing session.
          await tx.execute(sql`insert or ignore into minecraft_sessions(session, started, ended)
            select json_extract(payload, '$.session') as sid, min(at_ms),
              case when json_extract(payload, '$.session') = (select json_extract(state, '$.session') from minecraft_bots)
                then null else max(at_ms) end
            from minecraft_events where kind = 'system' and json_extract(payload, '$.session') is not null
            group by sid having max(json_extract(payload, '$.text') like 'Joined %') = 1`);
          // There are no historical token counts. Keep the affected days
          // partial without guessing usage from the length of chat messages.
          await tx.execute(sql`insert or ignore into minecraft_usage(native_thread, turn_id, counter, at_ms)
            select 'legacy', cast(at_ms / 86400000 as text), 0, min(at_ms) from minecraft_events
            where kind in ('bot','astra','agent','reply') group by at_ms / 86400000`);
        }
        if ((version?.user_version ?? 0) < 4) {
          await tx.execute(sql`update minecraft_events set kind='bot' where kind='astra'`);
          if (!(await tx.query<{ name: string }>(sql`pragma table_info(minecraft_files)`)).some(c => c.name === "mime"))
            await tx.execute(sql`alter table minecraft_files add column mime text`);
          await tx.execute(sql`pragma user_version = 4`);
        }
      });
      return db;
    } catch (error) { await db.destroy(); throw error; }
  }
  database(user: number) {
    if (this.closed) throw new Error("Minecraft store closed");
    let db = this.connections.get(user);
    if (!db) {
      db = this.open(user).catch(error => { this.connections.delete(user); throw error; });
      this.connections.set(user, db);
    }
    return db;
  }
  async close() {
    this.closed = true;
    await Promise.all([...this.connections.values()].map(async db => (await db).destroy()));
    this.connections.clear();
  }
  active() { return [...this.candidates]; }
  async load(user: number, db?: SqlExecutor): Promise<Bot | undefined> {
    if (!db && !this.connections.has(user) && !existsSync(this.path(user))) return;
    db ??= await this.database(user);
    const row = await queryOne<{ profile: string; credential: string; server: string | null; thread_id: string | null; state: string }>(
      db, sql`select profile, credential, server, thread_id, state from minecraft_bots where user_id = ${user}`);
    return row && { user, profile: JSON.parse(row.profile), credential: row.credential,
      server: row.server ? JSON.parse(row.server) : undefined, thread: row.thread_id ?? undefined, state: readState(row.state) };
  }
  usageOwners() { return new Set([...this.candidates, ...this.connections.keys()]); }
  async recordUsage(user: number, record: MinecraftMeter) {
    const { thread, turn, counter, at, call } = record;
    const usage = call ? JSON.stringify(call) : null;
    await (await this.database(user)).execute(sql`insert into minecraft_usage(native_thread, turn_id, counter, at_ms, usage_json)
      values(${thread}, ${turn}, ${counter}, ${at}, ${usage}) on conflict do nothing`);
  }
  // Only the aggregate inputs leave the player's private database. A turn
  // marker with no matching usage update is unknown, including after a crash.
  async usage(user: number, since: number, now: number) {
    const db = await this.database(user);
    return db.transaction(async tx => {
      const bot = await queryOne<{ id: string }>(tx, sql`select id from toybox_threads where user_id = ${user}`);
      if (!bot) return;
      const sessions = await tx.query<{ started: number; ended: number }>(sql`
        select started, min(coalesce(ended, ${now}), ${now}, started + ${MAX_LIFETIME_MS}) as ended
        from minecraft_sessions where started <= ${now} and started + ${MAX_LIFETIME_MS} > ${since}
          and (ended is null or ended > ${since})`);
      const rows = await tx.query<{ at: number; calls: string }>(sql`
        select max(at_ms) as at, json_group_array(json(usage_json)) filter (where counter > 0) as calls
        from minecraft_usage u where at_ms between ${since} and ${now} and (counter > 0 or not exists (
          select 1 from minecraft_usage c where c.native_thread = u.native_thread and c.turn_id = u.turn_id and c.counter > 0))
        group by native_thread, turn_id, at_ms / 86400000`);
      return { id: bot.id, sessions, turns: rows.map(row => {
        const calls: InferenceUsageCall[] = JSON.parse(row.calls);
        return { at: row.at, usage: calls.length ? JSON.stringify(inferenceUsageFromCalls(calls)) : null };
      }) };
    });
  }
  async session(user: number) {
    const state = (await this.load(user))?.state;
    if (!state?.session) this.candidates.delete(user);
    return state;
  }
  async link(user: number, profile: Profile, credential: string) {
    await (await this.database(user)).transaction(async tx => {
      const bot = await this.load(user, tx);
      if (bot && bot.profile.uuid !== profile.uuid) throw new WebHttpError(409, "Sign in to the linked Minecraft account.");
      const row = await queryOne(tx, sql`insert into minecraft_bots(user_id, uuid, profile, credential, state)
        values(${user}, ${profile.uuid}, ${JSON.stringify(profile)}, ${credential}, ${JSON.stringify(fresh())})
        on conflict(user_id) do update set profile = excluded.profile, credential = excluded.credential
        where minecraft_bots.uuid = excluded.uuid returning user_id`);
      if (!row) throw new WebHttpError(409, "Account changed. Try again.");
      if (bot?.thread) await tx.execute(sql`update toybox_threads set title = ${profile.name} where id = ${bot.thread}`);
    });
  }
  async confirm(user: number, uuid: string, server: ServerInfo, owner?: Profile) {
    await (await this.database(user)).transaction(async tx => {
      const bot = await this.load(user, tx);
      if (!bot || bot.profile.uuid !== uuid || bot.thread) throw new WebHttpError(409, "Setup changed. Reload to continue.");
      const id = crypto.randomUUID();
      await tx.execute(sql`insert into toybox_threads(id, user_id, toy, title, preview, updated_at, revision)
        values(${id}, ${user}, 'minecraft', ${bot.profile.name}, ${server.address}, ${Date.now()}, 0)`);
      const state = { ...bot.state, owner, ownerSince: Date.now() };
      await tx.execute(sql`update minecraft_bots set thread_id = ${id}, server = ${JSON.stringify(server)}, state = ${JSON.stringify(state)} where user_id = ${user}`);
      await this.append(tx, id, { kind: "system", text: "Linked " + bot.profile.name + " to " + server.address });
    });
  }
  // Reserve the identity before touching the shared volume. Once verified,
  // a missing folder or changed deployment must never create a blank replacement.
  async workspace(user: number, thread: string, deployment: string) {
    const binding = await this.change(user, bot => {
      if (!bot.credential || bot.thread !== thread) throw new WebHttpError(409, "Minecraft account changed.");
      const folder = bot.state.workspace ??= { deployment, id: crypto.randomUUID(), ready: false, dedicated: true };
      if (folder.deployment !== deployment) throw new WebHttpError(409, "Minecraft workspace deployment changed.");
      return { ...folder };
    });
    const update = async (field: "dedicated" | "ready") => {
      await this.change(user, bot => {
        const folder = bot.state.workspace;
        if (!bot.credential || bot.thread !== thread || !folder || folder.id !== binding.id || folder.deployment !== deployment ||
          folder.dedicated !== binding.dedicated || (field === "dedicated" && folder.ready))
          throw new WebHttpError(409, "Minecraft workspace changed.");
        folder[field] = true;
      });
      binding[field] = true;
    };
    return Object.assign(binding, { initialized: () => update("ready"), dedicate: () => update("dedicated") });
  }
  async summary(user: number) {
    const bot = await this.load(user);
    if (!bot?.thread) return;
    const row = await queryOne<ToyThread>(await this.database(user), sql`select ${toyThreadSummary} from toybox_threads where user_id = ${user}`);
    return row && { ...row, head: bot.profile.head };
  }
  async markReply(db: SqlExecutor, thread: string, request: string, delivery: "confirmed" | "failed") {
    await db.execute(sql`update minecraft_events set payload = json_set(payload, '$.delivery', ${delivery})
      where thread_id = ${thread} and request_id = ${request} and kind = 'reply' and json_extract(payload, '$.delivery') = 'attempted'`);
  }
  async append(db: SqlExecutor, thread: string, { request, at = Date.now(), kind, result, storageIntent, ...data }: Entry,
    dimension?: string) {
    const inserted = await queryOne(db, sql`insert into minecraft_events(thread_id, at_ms, kind, payload, request_id)
      values(${thread}, ${at}, ${kind}, ${JSON.stringify(data)}, ${request ?? null})
      on conflict(request_id) do nothing returning id`);
    if (inserted && kind === "action" && data.actionId && (storageIntent || result)) {
      await recordStorage(db, thread, { at, task: data.task, actionId: data.actionId, result, storageIntent, dimension });
    }
    if (inserted && (kind === "owner" || kind === "bot")) {
      const preview = (data.text.trim() || data.files?.[0]?.name || "").split(/\r?\n/, 1)[0].replace(/\s+/g, " ").slice(0, 160);
      await db.execute(sql`update toybox_threads set preview = ${preview}, updated_at = ${at}, revision = revision + 1 where id = ${thread}`);
    }
    return !!inserted;
  }
  async change<T>(user: number, action: (bot: ConfiguredBot, log: (entry: Entry) => Promise<boolean>, tx: SqlExecutor) => T | Promise<T>) {
    const change = await (await this.database(user)).transaction(async tx => {
      const bot = await this.load(user, tx);
      required(bot);
      const { session, idleSince } = bot.state;
      const log = (entry: Entry) => this.append(tx, bot.thread, { session: bot.state.session ?? session, ...entry }, bot.state.last?.dimension);
      const wasOnline = bot.state.player === "online";
      const result = await action(bot, log, tx);
      // Track idle time at the same transaction boundary as task
      // changes. Telemetry and worker reattachment leave the clock alone.
      const { state } = bot;
      if ((state.player === "online" || state.player === "recovering") && !state.inFlight && !state.tasks.some(keepsPlayerOnline))
        state.idleSince ??= Date.now();
      else delete state.idleSince;
      // Charge one interval per connected player, including pauses and
      // transport recovery. Failed joins have no connected-time estimate.
      if (!wasOnline && bot.state.player === "online" && bot.state.session) {
        await tx.execute(sql`insert into minecraft_sessions(session, started)
          values(${bot.state.session}, ${bot.state.started ?? Date.now()}) on conflict do nothing`);
      }
      if (session && session !== bot.state.session) {
        await tx.execute(sql`update minecraft_sessions set ended = ${Date.now()} where session = ${session} and ended is null`);
      }
      await tx.execute(sql`update minecraft_bots set state = ${JSON.stringify(bot.state)} where user_id = ${user}`);
      return { result, state, idleChanged: idleSince !== state.idleSince };
    });
    const { state, idleChanged } = change;
    this.trackWake(user, state);
    if (state.session) {
      this.candidates.add(user);
      // Push only committed transitions. An older supervisor read must never
      // overwrite the deadline for a task that was just queued or closed.
      if (idleChanged && state.player === "online") this.onIdleChange?.(user, state.session, state.idleSince);
    } else this.candidates.delete(user);
    return change.result;
  }
  async privatePlayers(user: number, thread: string) {
    return (await this.database(user)).query<{ uuid: string; name: string | null }>(sql`
      with peers as (
        select id, ${whisperPeer} as uuid, case when kind='chat' then json_extract(payload,'$.actor')
          else json_extract(payload,'$.recipientName') end as name
        from minecraft_events where thread_id=${thread} ${whispers}
      )
      select uuid, name from (
        select uuid, name, row_number() over (partition by uuid order by name is null, id desc) as rank
        from peers where uuid is not null
      ) where rank=1 order by name collate nocase`);
  }
  async activity(user: number, thread: string, view: "messages" | "chat" | "all" | "route" | "terra", before = Number.MAX_SAFE_INTEGER, limit = 80, task?: string, since = 0, after = 0, peer?: string): Promise<Activity[]> {
    const where = view === "route" ? sql`and kind in ('status','death') and at_ms >= ${since}`
      : view === "messages" ? sql`and kind in ('owner','bot','compact')`
      // Old user-role handoffs can be synthetic task titles. Keep them in the
      // console only and filter before pagination so older replies stay reachable.
      : view === "terra" ? sql`and kind='agent' and json_extract(payload,'$.role') is not 'user'`
      : view === "chat" && peer ? (peer === "private" ? whispers : sql`${whispers} and ${whisperPeer}=${peer}`)
      : view === "chat" ? sql`and kind in ('chat','reply')` : sql``;
    const rows = await (await this.database(user)).query<{ id: number; at_ms: number; kind: Activity["kind"]; payload: string }>(
      sql`select id, at_ms, kind, payload from minecraft_events where thread_id = ${thread} and id < ${before} and id > ${after}
        ${where} ${task ? sql`and json_extract(payload,'$.task') = ${task}` : sql``} order by id desc limit ${limit}`);
    return rows.reverse().map(row => ({ id: row.id, at: row.at_ms, kind: row.kind, ...JSON.parse(row.payload) }));
  }
  async ownerMessage(user: number, thread: string, request: string) {
    const row = await queryOne<{ payload: string }>(await this.database(user),
      sql`select payload from minecraft_events where thread_id = ${thread} and request_id = ${request} and kind = 'owner'`);
    return row && JSON.parse(row.payload) as Pick<Entry, "text" | "files" | "scheduled">;
  }
  async messageId(user: number, thread: string, request: string) {
    return (await queryOne<{ id: number }>(await this.database(user),
      sql`select id from minecraft_events where thread_id = ${thread} and request_id = ${request}`))?.id;
  }
  async fileInfo(user: number, thread: string, id: string) {
    const file = await queryOne<BotFile>(await this.database(user),
      sql`select id, name, size, mime as mimeType from minecraft_files where thread_id = ${thread} and id = ${id}`);
    if (!file) throw new WebHttpError(404, "File not found.");
    return file;
  }
  async files(user: number, thread: string, before = Number.MAX_SAFE_INTEGER) {
    return (await this.database(user)).query<BotFile>(sql`select id, name, size, mime as mimeType from minecraft_files where thread_id = ${thread} and created_at <= ${before}
      order by created_at desc, id desc limit 100`);
  }
  // Keep large logs and schematics in SQLite when only one page is requested.
  async filePage(user: number, thread: string, id: string, offset: number, bytes: number) {
    const row = await queryOne<{ size: number; part: Buffer }>(await this.database(user),
      sql`select size, substr(data, ${offset + 1}, ${bytes}) as part from minecraft_files where thread_id = ${thread} and id = ${id}`);
    if (!row) throw new WebHttpError(404, "File not found.");
    return row;
  }
  async file(user: number, thread: string, id: string) {
    const file = await queryOne<BotFile & { data: Buffer }>(await this.database(user),
      sql`select id, name, size, data, mime as mimeType from minecraft_files where thread_id = ${thread} and id = ${id}`);
    if (!file) throw new WebHttpError(404, "File not found.");
    return { ...file, mimeType: file.mimeType ?? fileType(file.name, file.data) };
  }
  async saveFiles<T>(user: number, input: { name: string; data: Buffer }[], finish: (bot: ConfiguredBot,
    files: BotFile[], log: (entry: Entry) => Promise<boolean>) => Promise<T>) {
    return this.change(user, async (bot, log, tx) => {
      const files: BotFile[] = [];
      if (input.length) {
        const usage = await queryOne<{ total: number }>(tx, sql`select coalesce(sum(size),0) as total from minecraft_files`);
        let total = Number(usage?.total);
        for (const { name, data } of input) {
          if (!data.length || data.length > maxMinecraftFile || (total += data.length) > this.budget)
            throw new WebHttpError(413, "Minecraft file storage limit exceeded.");
          const file = { id: crypto.randomUUID(), name: name.replace(/[\\/\u0000-\u001f\u007f]/g, "_").slice(0, 180), size: data.length, mimeType: fileType(name, data) };
          await tx.execute(sql`insert into minecraft_files(id, thread_id, name, size, created_at, data, mime)
            values(${file.id}, ${bot.thread}, ${file.name}, ${file.size}, ${Date.now()}, ${data}, ${file.mimeType})`);
          files.push(file);
        }
      }
      return finish(bot, files, log);
    });
  }
}

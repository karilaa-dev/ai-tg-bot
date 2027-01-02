import { computerFilePath } from "../devices/files.js";
import { nativePath, workspace } from "../devices/workspace.js";
import { isUuid } from "../utils/uuid.js";
import type { DeviceIcon, DeviceWorkspace } from "./device-types.js";
import { unfinishedTurnStatuses, activeTurnStatuses } from "../db/turnLifecycle.js";
import { sql } from "drizzle-orm";
import type { SqlExecutor } from "../db/sql.js";
import { valueList } from "../db/sql.js";
import type { Repos } from "../db/repos/index.js";
import { messageSearchScopesForChain } from "../db/repos/messages.js";
import { messageScopePredicate, type MessageSearchScope } from "../db/search.js";
import type { MessageRow, ThreadRow, UserRow } from "../db/types.js";
import { withoutChatFileMarkers } from "../files/contextMarker.js";
import type { WebThread, WebThreadActivity, WebUser, WebPage, WebUserProfile } from "./types.js";
import { userOffsetMinutes } from "../bot/timezone.js";
import type { ChatThread } from "./chat-types.js";
import type { DeviceRegistration } from "./admin-types.js";

import { attachmentDeliveryTurnId, messageView, savedMessageToolActivity, type SavedAttachment, type SavedTranscript } from "./message-view.js";
import { UsageRepository, type UsageScope, type MinecraftUsageSource } from "./usage.js";
import { usagePricing } from "./usage-pricing.js";
import type { SandboxCosts } from "../modal/costs.js";
import { refreshPostgresUserSearch } from "../db/userSearch.js";
import { readUserMemories } from "../memory/view.js";
import type { WebMemories } from "./types.js";

export class WebNotFound extends Error {}

/**
 * Attachment rows for the selected messages. Candidate (message, file) pairs come from two lookups bounded by
 * the selected message IDs (files owned by the message and message_files links); UNION removes pairs that appear
 * in both, so a file is returned once per message however it is associated.
 */
export function attachmentRowsQuery(messageIds: number[], scopes: MessageSearchScope[]) {
  if (!messageIds.length) return null;
  const visibleOwner = messageScopePredicate(sql`owner.thread_id`, sql`owner.id`, scopes.map(scope => scope.threadId), scopes);
  const ids = valueList(messageIds);
  return sql`
    with candidate(message_id, file_id) as (
      select direct.message_id, direct.id from files direct where direct.message_id in (${ids})
      union
      select link.message_id, link.file_id from message_files link where link.message_id in (${ids})
    )
    select m.id as "messageId", f.id as "fileId", mf.caption,
      coalesce(mf.display_name, case when ${visibleOwner} then f.name else null end) as name,
      case when f.type = 'image' and ${visibleOwner} then f.summary else null end as description,
      -- Older upload records predate per-message voice metadata. A transcript can also belong to a music file.
      case when m.role = 'user' and f.type = 'audio' and exists (
        select 1 from turn_runs r join turn_run_sources s on s.turn_run_id = r.id
        join telegram_file_refs ref on ref.file_id = f.id and ref.telegram_message_id = s.telegram_message_id
        where r.user_message_id = m.id and r.origin = 'telegram' and ref.direction = 'inbound' and ref.media_kind = 'voice'
      ) then 1 else 0 end as "telegramVoice"
    from candidate c join messages m on m.id = c.message_id join files f on f.id = c.file_id
    left join message_files mf on mf.file_id = c.file_id and mf.message_id = c.message_id
    left join messages owner on owner.id = f.message_id
    order by m.id, f.created_at, f.id
  `;
}

export class ConversationRepository {
  private readonly usage: UsageRepository;
  constructor(private readonly db: SqlExecutor, private readonly repos: Repos, private readonly botUserId?: number,
    private readonly pricing = usagePricing, sandboxCosts?: SandboxCosts, minecraft?: MinecraftUsageSource) {
    this.usage = new UsageRepository(db, botUserId, pricing, sandboxCosts, minecraft);
  }

  refreshPrices() { return this.pricing.refresh(); }

  async usageReport(scope: UsageScope, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const user = scope.userId !== undefined ? await this.user(scope.userId) : null;
    if (scope.threadId !== undefined) {
      const { thread } = await this.scope(scope.threadId);
      if (scope.userId !== undefined && thread.user_id !== scope.userId) throw new WebNotFound();
    }
    return { ...await this.usage.report(scope, Date.now(), signal),
      user: user ? { id: user.id, name: user.name, username: user.username } : null };
  }

  private async directoryFilter(search: string) {
    const visibleUser = this.botUserId === undefined ? sql`true` : sql`u.tg_id <> ${this.botUserId}`;
    if (!search) return visibleUser;
    if (this.db.dialect === "postgres") await refreshPostgresUserSearch(this.db);
    const pattern = `%${search.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    const name = this.db.dialect === "postgres" ? sql`u.first_name_search` : sql`unicode_lower(coalesce(u.first_name, ''))`;
    const username = this.db.dialect === "postgres" ? sql`u.username_search` : sql`unicode_lower(coalesce(u.username, ''))`;
    return sql`${visibleUser} and (${name} like ${pattern} escape ${"\\"}
      or ${username} like ${pattern} escape ${"\\"}
      or cast(u.tg_id as text) like ${pattern} escape ${"\\"})`;
  }

  async devices(userId: number, search: string, offset: number, limit = 50): Promise<WebPage<DeviceRegistration>> {
    await this.user(userId);
    const pattern = `%${search.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    const name = this.db.dialect === "postgres" ? sql`lower(name)` : sql`unicode_lower(name)`;
    const filter = search ? sql`and (${name} like ${pattern} escape ${"\\"} or platform like ${pattern} escape ${"\\"})` : sql``;
    const rows = await this.db.query<DeviceRegistration>(sql`
      select id, name, platform, created_at as "pairedAt" from client_devices
      where user_id = ${userId} ${filter}
      order by created_at desc, id limit ${limit + 1} offset ${offset}
    `);
    return page(rows, offset, limit);
  }

  async users(search: string, offset: number, limit = 50): Promise<WebPage<WebUser>> {
    const messageActivity = sql`max((select max(m.created_at) from messages m where m.thread_id = t.id and m.kind <> 'idle_compaction'))`;
    const rows = await this.db.query<WebUser>(sql`
      select u.tg_id as id, u.first_name as name, u.username,
        case when ${messageActivity} > max(t.created_at) then ${messageActivity}
          else coalesce(max(t.created_at), u.created_at) end as "lastActivity",
        count(distinct t.id) as "threadCount"
      from users u left join threads t on t.user_id = u.tg_id
      where ${await this.directoryFilter(search)}
      group by u.tg_id, u.first_name, u.username, u.created_at
      order by "lastActivity" desc, u.tg_id desc limit ${limit + 1} offset ${offset}
    `);
    return page(rows.map(row => ({ ...row, threadCount: Number(row.threadCount) })), offset, limit);
  }

  private async visibleUser(id: number) {
    const user = await this.repos.users.get(id);
    if (!user || id === this.botUserId) throw new WebNotFound();
    return user;
  }

  async user(id: number): Promise<WebUser> {
    return userView(await this.visibleUser(id));
  }

  /** Account details, saved settings and activity totals. Access and passkeys are added by the caller. */
  async profile(userId: number): Promise<Omit<WebUserProfile, "allowed" | "admin" | "stats"> & { stats: Omit<WebUserProfile["stats"], "passkeys"> }> {
    const row = await this.visibleUser(userId);
    const counts = await this.db.query<{ threads: number; archived: number; web: number; messages: number; files: number; memories: number; lastMessage: number | null; lastThread: number | null }>(sql`
      select
        (select count(*) from threads where user_id = ${userId}) as threads,
        (select count(*) from threads where user_id = ${userId} and archived = 1) as archived,
        (select count(*) from threads where user_id = ${userId} and origin = 'web') as web,
        (select count(*) from messages m join threads t on t.id = m.thread_id where t.user_id = ${userId} and m.role in ('user', 'assistant')) as messages,
        (select count(*) from files where user_id = ${userId}) as files,
        (select count(*) from optmem_notes where user_id = ${userId} and deleted = 0) as memories,
        (select max(m.created_at) from messages m join threads t on t.id = m.thread_id
          where t.user_id = ${userId} and m.kind <> 'idle_compaction') as "lastMessage",
        (select max(created_at) from threads where user_id = ${userId}) as "lastThread"
    `);
    const total = counts[0]!;
    return {
      user: { id: row.tg_id, name: row.first_name, username: row.username },
      registeredAt: Number(row.created_at),
      lastActivity: Math.max(Number(row.created_at), Number(total.lastMessage ?? 0), Number(total.lastThread ?? 0)),
      settings: { language: row.lang, timeZone: row.tz_name, timezoneOffsetMinutes: userOffsetMinutes(row),
        streaming: Boolean(row.stream_mode), memoryEnabled: Boolean(row.memory_enabled) },
      stats: { threads: Number(total.threads), archivedThreads: Number(total.archived), webThreads: Number(total.web),
        messages: Number(total.messages), files: Number(total.files), memories: Number(total.memories) },
      schedules: await this.repos.schedules.list(userId),
    };
  }

  async memories(userId: number, offset: number): Promise<WebMemories> {
    const owner = await this.visibleUser(userId);
    return { ...await readUserMemories(this.db, userId, offset, 50), user: userView(owner), enabled: owner.memory_enabled === 1 };
  }

  async chatDevice(thread: ThreadRow) {
    if (thread.device_workspace == null) return undefined;
    return (await this.chatDevices(thread.user_id, [thread])).get(thread.id);
  }

  // Resolve presentation details only for the website. The stored workspace,
  // command runtime and agent keep the original, validated execution fields.
  private async chatDevices(userId: number, rows: ThreadRow[]) {
    const devices = new Map<string, DeviceWorkspace>();
    for (const row of rows) {
      const device = workspace(row);
      if (device) devices.set(row.id, device);
    }
    if (!devices.size) return devices;
    const ids = [...new Set(Array.from(devices.values(), device => device.deviceId))];
    const registered = await this.db.query<{ id: string; icon: DeviceIcon | null; default_folder: string }>(sql`
      select id, icon, default_folder from client_devices where user_id = ${userId} and id in (${valueList(ids)})`);
    const byId = new Map(registered.map(row => [row.id, row]));
    for (const device of devices.values()) {
      const registration = byId.get(device.deviceId);
      if (!registration) continue;
      if (registration.icon) device.icon = registration.icon;
      // DeviceHub.prepare verifies the exact <default folder>/<session UUID>
      // layout on each platform. This also covers chats created before icons.
      const paths = nativePath(device.platform);
      const session = paths.basename(device.folder);
      if (isUuid(session) && paths.join(registration.default_folder, session) === device.folder) device.defaultLocation = true;
    }
    return devices;
  }

  async threads(userId: number, offset: number, limit = 50, search = ""): Promise<WebPage<ChatThread>> {
    await this.user(userId);
    const pattern = `%${search.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
    const lower = (value: ReturnType<typeof sql>) => this.db.dialect === "sqlite" ? sql`unicode_lower(${value})` : sql`lower(${value})`;
    const ancestry = search ? sql`with recursive visible_threads(root_id, source_id, max_message_id, depth) as (
      select id, id, cast(null as bigint), 0 from threads where user_id = ${userId}
      union all
      select v.root_id, parent.id,
        case when v.max_message_id is null or child.fork_point_message_id < v.max_message_id
          then child.fork_point_message_id else v.max_message_id end,
        v.depth + 1
      from visible_threads v join threads child on child.id = v.source_id
      join threads parent on parent.id = child.parent_thread_id and parent.user_id = ${userId}
      where child.fork_point_message_id is not null and v.depth < 999
    )` : sql``;
    // Search the submitted caption and filenames, and clip that same text for
    // the snippet. Clipping a model-only upload card can leave a partial marker.
    const uploadText = this.db.dialect === "sqlite"
      ? sql`trim(json_extract(m.content_json, '$.webText') || ' ' ||
          (select group_concat(json_extract(value, '$.name'), ' ') from json_each(m.content_json, '$.files')))`
      : sql`trim((m.content_json::json ->> 'webText') || ' ' ||
          (select string_agg(value ->> 'name', ' ') from json_array_elements(m.content_json::json -> 'files')))`;
    const searchText = sql`case when m.role = 'user' and m.kind in ('file', 'image') and m.text_plain like '%]] File on the computer: %'
      then coalesce(${uploadText}, m.text_plain) else m.text_plain end`;
    const messageMatches = sql`m.role in ('user', 'assistant') and ${lower(searchText)} like ${pattern} escape ${"\\"}`;
    const matches = search ? sql`and (${lower(sql`t.title`)} like ${pattern} escape ${"\\"}
      or exists (select 1 from visible_threads v join messages m on m.thread_id = v.source_id
        where v.root_id = t.id and (v.max_message_id is null or m.id <= v.max_message_id)
        and ${messageMatches}))` : sql``;
    const matchId = search ? sql`(select m.id from visible_threads v join messages m on m.thread_id = v.source_id
      where v.root_id = t.id and (v.max_message_id is null or m.id <= v.max_message_id)
        and ${messageMatches}
      order by m.id desc limit 1)` : sql`null`;
    const rows = await this.db.query<ThreadRow & { lastActivity: number; preview: string | null; searchMessageId: number | null }>(sql`
      ${ancestry}
      select t.*, ${matchId} as "searchMessageId",
        (select substr(m.text_plain, 1, 160) from messages m where m.thread_id = t.id
          and m.role in ('user', 'assistant') order by m.id desc limit 1) as preview,
        coalesce((select max(m.created_at) from messages m where m.thread_id = t.id and m.kind <> 'idle_compaction'), t.created_at) as "lastActivity"
      from threads t where t.user_id = ${userId} ${matches}
      order by "lastActivity" desc, t.id desc limit ${limit + 1} offset ${offset}
    `);
    const matchIds = rows.slice(0, limit).flatMap(row => row.searchMessageId === null ? [] : [row.searchMessageId]);
    const position = this.db.dialect === "sqlite" ? sql`instr(${lower(sql`text_plain`)}, ${search.toLowerCase()})`
      : sql`strpos(${lower(sql`text_plain`)}, ${search.toLowerCase()})`;
    const snippets = matchIds.length ? await this.db.query<{ id: number; role: string; text: string; position: number }>(sql`
      select id, role, ${position} as position,
        substr(text_plain, case when ${position} > 80 then ${position} - 80 else 1 end, 360) as text
      from (select m.id, m.role, ${searchText} as text_plain from messages m where m.id in (${valueList(matchIds)})) snippets
    `) : [];
    const matchesById = new Map(snippets.map(row => {
      const clipped = row.text.length === 360;
      const body = row.role === "assistant" ? withoutChatFileMarkers(row.text, clipped) : row.text;
      const text = `${row.position > 80 ? "…" : ""}${body.replace(/\s+/g, " ")}${clipped ? "…" : ""}`;
      return [row.id, { messageId: row.id, text }];
    }));
    const activities = await this.threadActivities(rows.map(row => row.id));
    const reads = await this.repos.threadReads.states(userId, rows.map(row => row.id));
    const devices = await this.chatDevices(userId, rows);
    return page(rows.map(row => ({ ...threadView(row, activities.get(row.id)),
      origin: row.origin, topicId: row.topic_id, device: devices.get(row.id),
      // Saved attachment cards contain internal file references, not conversational text.
      preview: row.preview?.split("[[chat-file:")[0]?.replace(/\s+/g, " ").trim() ?? "",
      searchMatch: row.searchMessageId === null ? null : matchesById.get(row.searchMessageId) ?? null,
      unread: reads.get(row.id)?.unread ?? false, lastMessageId: reads.get(row.id)?.lastMessageId ?? null,
    })), offset, limit);
  }

  async scope(threadId: string) {
    const thread = await this.repos.threads.get(threadId);
    if (!thread || thread.user_id === this.botUserId) throw new WebNotFound();
    const chain = await this.repos.threads.chain(thread);
    const scopes = messageSearchScopesForChain(chain);
    return { thread, chain, scopes };
  }

  async history(threadId: string, before?: number, after?: number, options?: { questionsEnabled?: boolean; admin?: boolean }) {
    const { thread, chain, scopes } = await this.scope(threadId);
    // Capture the acknowledgement bound before rendering. A delivery that
    // completes during projection must be acknowledged on a subsequent read.
    const reads = (await this.repos.threadReads.states(thread.user_id, [threadId])).get(threadId);
    const rows = await this.db.query<MessageRow>(sql`
      select * from messages where ${messageScopePredicate(sql`thread_id`, sql`id`, chain.map(t => t.id), scopes)}
      ${before === undefined ? sql`` : sql`and id < ${before}`}
      ${after === undefined ? sql`` : sql`and id >= ${after}`}
      order by id ${after === undefined ? sql`desc` : sql`asc`} limit 51
    `);
    const hasMore = rows.length > 50;
    const selected = rows.slice(0, 50);
    if (after === undefined) selected.reverse();
    const attachments = await this.attachments(selected.map(m => m.id), scopes);
    const transcripts = selected.some(m => m.text_plain.includes("[Audio transcript preview;"))
      ? await this.savedTranscripts(selected.map(m => m.id)) : [];
    const pendingTurnIds = selected.flatMap(m => attachmentDeliveryTurnId(m) ?? []);
    const delivering = pendingTurnIds.length ? await this.db.query<{ id: number; thread_id: string }>(sql`
      select id, thread_id from turn_runs where id in (${valueList(pendingTurnIds)})
        and status in (${activeTurnStatuses}) and lease_expires_at > ${Date.now()}
    `) : [];
    const messages = selected.map(m => messageView(m, attachments.get(m.id) ?? [], transcripts,
      delivering.some(run => run.id === attachmentDeliveryTurnId(m) && run.thread_id === m.thread_id), options?.questionsEnabled && threadId === m.thread_id));
    const replyIds = selected.filter(m => m.role === "assistant").map(m => m.id);
    const computers = new Map(options?.admin ? chain.map(t => [t.id, threadComputer(workspace(t))]) : []);
    const usage = await this.usage.messages(replyIds);
    const turns = await this.replyTurns(replyIds);
    for (const message of messages) if (message.role === "assistant") {
      message.usage = usage.get(message.id) ?? null;
      const computer = computers.get(message.threadId);
      if (computer && message.usage) message.usage.computer = computer;
      const turn = turns.get(message.id);
      if (turn?.scheduled) message.scheduledReply = true;
      const startedAt = turn?.startedAt;
      if (startedAt !== undefined && message.createdAt >= startedAt) message.durationMs = message.createdAt - startedAt;
    }
    const activities = await this.threadActivities([threadId]);
    const lastMessageId = selected.findLast(message => message.id <= (reads?.lastMessageId ?? 0))?.id ?? null;
    const owner = await this.visibleUser(thread.user_id);
    return {
      ...(options?.admin && { groupedActivity: Boolean(thread.device_workspace || owner.cloud_activity) }),
      user: userView(owner), thread: { ...threadView(thread, activities.get(threadId)), computer: computers.get(threadId),
        origin: thread.origin, topicId: thread.topic_id, unread: reads?.unread ?? false, lastMessageId },
      chain: chain.map(t => ({ id: t.id, title: t.title, parentThreadId: t.parent_thread_id, forkPointMessageId: t.fork_point_message_id })),
      messages,
      olderCursor: after === undefined && hasMore ? selected[0]!.id : null,
      newerCursor: after !== undefined && hasMore ? selected.at(-1)!.id + 1 : null,
    };
  }

  private async replyTurns(messageIds: number[]): Promise<Map<number, { startedAt: number; scheduled: boolean }>> {
    if (!messageIds.length) return new Map();
    const rows = await this.db.query<{ id: number; started: number; scheduled: number }>(sql`
      select result_message_id as id, min(started_at) as started, count(schedule_id) as scheduled from turn_runs
      where result_message_id in (${valueList(messageIds)}) and started_at is not null
      group by result_message_id
    `);
    return new Map(rows.map(row => [Number(row.id), { startedAt: Number(row.started), scheduled: Number(row.scheduled) > 0 }]));
  }

  private async threadActivities(threadIds: string[]): Promise<Map<string, WebThreadActivity>> {
    if (!threadIds.length) return new Map();
    const rows = await this.db.query<{
      id: string; queued: number; status: string | null; cancelled: number | null; lease: number | null; started: number | null;
    }>(sql`
      select r.thread_id as id,
        sum(case when r.status = 'queued' and (r.steer_into_id is null or not exists (
          select 1 from turn_runs parent where parent.id = r.steer_into_id and parent.status = 'running'
        )) then 1 else 0 end) as queued,
        max(case when r.status <> 'queued' then r.status end) as status,
        max(case when r.status <> 'queued' then r.cancel_requested_at end) as cancelled,
        max(case when r.status <> 'queued' then r.lease_expires_at end) as lease,
        max(case when r.status <> 'queued' then r.started_at end) as started
      from turn_runs r join threads t on t.id = r.thread_id and t.user_id = r.user_id
      where r.thread_id in (${valueList(threadIds)}) and r.status in (${unfinishedTurnStatuses})
      group by r.thread_id
    `);
    const now = Date.now();
    return new Map(rows.map(row => [row.id, {
      state: row.status === null ? "queued"
        : row.lease === null || row.lease <= now ? "interrupted"
        : row.cancelled !== null ? "stopping"
        : row.status === "awaiting_delivery" ? "delivering" : "generating",
      queuedTurns: Number(row.queued),
      startedAt: row.status === null || row.started === null ? null : Number(row.started),
    }]));
  }

  private async attachments(messageIds: number[], scopes: MessageSearchScope[]): Promise<Map<number, SavedAttachment[]>> {
    const result = new Map<number, SavedAttachment[]>();
    if (!messageIds.length) return result;
    const rows = await this.db.query<{
      messageId: number; fileId: string; name: string | null; caption: string | null; description: string | null; telegramVoice: number;
    }>(attachmentRowsQuery(messageIds, scopes)!);
    // Empty scopes provide generic fallback names without borrowing another message's alias.
    const projected = await this.repos.files.listByIds([...new Set(rows.map(row => row.fileId))], []);
    const files = new Map(projected.map(file => [file.id, file]));
    for (const row of rows) {
      const file = files.get(row.fileId);
      if (!file) continue;
      const attachments = result.get(row.messageId) ?? [];
      attachments.push({
        id: file.id, name: row.name ?? file.name, caption: row.caption,
        size: file.size !== null && file.size > 0 ? file.size : null, mimeType: file.mime_type,
        inlineContent: file.is_inline === 1 ? file.content_md : null,
        kind: file.type === "image" || file.type === "audio" ? file.type : "file",
        description: row.description,
        ...(row.telegramVoice ? { telegramVoice: true } : {}),
      });
      result.set(row.messageId, attachments);
    }
    return result;
  }

  private savedTranscripts(messageIds: number[]): Promise<SavedTranscript[]> {
    return this.db.query<SavedTranscript>(sql`
      select a.id, a.source_file_id as "fileId", m.id as "messageId", a.text
      from audio_transcripts a
      left join turn_run_sources s on s.telegram_update_id = a.telegram_update_id
      left join turn_runs r on r.id = s.turn_run_id
      join messages m on m.id = coalesce(a.source_message_id, r.user_message_id)
      join threads t on t.id = m.thread_id
      where m.id in (${valueList(messageIds)}) and a.thread_id = m.thread_id and a.user_id = t.user_id
    `);
  }

  // Browser upload tickets use a separate source key. AI outputs and files
  // already attached to any message must never be candidates for rollback.
  abandonedComputerUploads(before: number, after: string) {
    return this.db.query<{ id: string; thread_id: string; user_id: number; name: string; size: number; created_at: number;
      remote_key: string; locator_json: string; device_workspace: string; device_id: string }>(sql`
      select f.id, f.thread_id, f.user_id, f.name, f.size, f.created_at, s.remote_key, s.locator_json,
        t.device_workspace, d.id as device_id
      from files f join file_sources s on s.file_id = f.id
        join threads t on t.id = f.thread_id and t.user_id = f.user_id
        join client_devices d on d.user_id = f.user_id and s.connection_key = 'upload:' || d.id
      where f.id > ${after} and f.created_at < ${before} and s.transport = 'device'
        and f.message_id is null and f.requires_message = 1 and t.device_workspace is not null
        and not exists (select 1 from message_files mf where mf.file_id = f.id)
      order by f.id limit 25`);
  }

  // create_file may register the very same desktop path under another ID
  // (including a pending outgoing attachment or a different project root).
  // Called while holding the device's file registration lock.
  async computerUploadReferenced(fileId: string, userId: number, device: DeviceWorkspace, path: string, session: string) {
    if (!isUuid(session)) return true;
    const rows = await this.db.query<{ file_id: string; locator_json: string; attached: number }>(sql`
      select s.file_id, s.locator_json, case when f.message_id is not null or
        exists (select 1 from message_files mf where mf.file_id = f.id) then 1 else 0 end as attached
      from file_sources s join files f on f.id = s.file_id
      where s.transport = 'device' and f.user_id = ${userId}
        and (f.id = ${fileId} or lower(s.locator_json) like ${"%" + session + "-%"})`);
    const key = (folder: string, relative: string) => {
      const full = nativePath(device.platform).join(folder, relative);
      return device.platform === "linux" ? full : full.normalize("NFC").toLowerCase();
    };
    const expected = key(device.folder, path);
    let owned = false;
    for (const row of rows) {
      const loc = JSON.parse(row.locator_json);
      if (loc.deviceId !== device.deviceId || key(loc.folder, loc.path) !== expected) continue;
      if (row.file_id !== fileId || row.attached) return true;
      owned = true;
    }
    return !owned;
  }

  forgetComputerUpload(fileId: string) { return this.repos.files.deleteFileIfUnattached(fileId); }

  async computer(threadId: string) {
    const thread = await this.repos.threads.get(threadId);
    if (!thread) throw new WebNotFound();
    return workspace(thread);
  }

  async computerFile(userId: number, threadId: string, fileId: string, device: NonNullable<ReturnType<typeof workspace>>) {
    const file = await this.file(threadId, fileId);
    if (file.user_id !== userId) throw new WebNotFound();
    const path = await computerFilePath(this.repos.files, file, device);
    return { path, file };
  }

  async computerToolActivity(threadId: string, messageId: number, device: DeviceWorkspace) {
    const { chain, scopes } = await this.scope(threadId);
    const [row] = await this.db.query<Pick<MessageRow, "content_json" | "thread_id">>(sql`
      select content_json, thread_id from messages where id = ${messageId} and role = 'assistant'
        and ${messageScopePredicate(sql`thread_id`, sql`id`, chain.map(t => t.id), scopes)}
    `);
    const parent = row && chain.find(t => t.id === row.thread_id);
    const binding = parent && workspace(parent);
    if (!binding || binding.deviceId !== device.deviceId || binding.folder !== device.folder || binding.mode !== device.mode) throw new WebNotFound();
    return savedMessageToolActivity(row.content_json);
  }

  async toolImage(threadId: string, id: string, variant: "thumbnail" | "full") {
    const { chain, scopes } = await this.scope(threadId);
    const live = this.repos.messages.liveToolImages.get(id);
    if (live?.threadId === threadId) return live[variant];
    // A child chat can only see images in replies up to its fork point.
    const [row] = await this.db.query<{ bytes: Buffer }>(sql`
      select ${variant === "thumbnail" ? sql`i.thumbnail` : sql`i.full_image`} as bytes
      from tool_images i join messages m on i.message_id = m.id
      where i.id = ${id} and ${messageScopePredicate(sql`m.thread_id`, sql`m.id`, chain.map(t => t.id), scopes)}
    `);
    if (!row) throw new WebNotFound();
    return row.bytes;
  }

  async file(threadId: string, fileId: string) {
    const { chain, scopes } = await this.scope(threadId);
    const rows = await this.db.query<{ id: string }>(sql`
      select f.id from files f join messages m on f.message_id = m.id or exists (
        select 1 from message_files mf where mf.file_id = f.id and mf.message_id = m.id
      ) where f.id = ${fileId}
      and ${messageScopePredicate(sql`m.thread_id`, sql`m.id`, chain.map(t => t.id), scopes)} limit 1
    `);
    if (!rows.length) throw new WebNotFound();
    const file = await this.repos.files.get(fileId, scopes);
    if (!file) throw new WebNotFound();
    return file;
  }
}

// Use the saved binding, even for an offline, renamed or revoked computer.
export function threadComputer(device?: DeviceWorkspace) {
  if (!device) return;
  const { name, platform, mode } = device;
  return { name, platform, mode };
}

function userView(user: UserRow): WebUser {
  return { id: user.tg_id, name: user.first_name, username: user.username, lastActivity: user.created_at, threadCount: 0 };
}

function threadView(t: ThreadRow & { lastActivity?: number }, activity: WebThreadActivity | null = null): WebThread {
  return { id: t.id, userId: t.user_id, title: t.title, archived: Boolean(t.archived),
    parentThreadId: t.parent_thread_id, forkPointMessageId: t.fork_point_message_id,
    lastActivity: t.lastActivity ?? t.created_at, activity };
}

function page<T>(rows: T[], offset: number, limit: number): WebPage<T> {
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

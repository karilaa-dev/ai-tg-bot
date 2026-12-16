import { unfinishedTurnStatuses, activeTurnStatuses, finishTurnFrom } from "../turnLifecycle.js";
import { isUuid } from "../../utils/uuid.js";
import { isVideoFile } from "../../files/mediaType.js";
import { sql } from "drizzle-orm";
import { messageScopePredicate, type TextSearch } from "../search.js";
import { insertReturning, queryOne, valueList, type SqlExecutor } from "../sql.js";
import { asRecord } from "../../util/records.js";
import { MessagesRepo, messageSearchScopesForChain } from "./messages.js";
import { ThreadsRepo } from "./threads.js";
import { existingSourceMappings, QuestionUpdateReplay, type ExistingSourceMapping, type TelegramTurnSource } from "../telegramSources.js";
import { lockThreadTransaction } from "../threadLock.js";
import type {
  Locale,
  MessageKind,
  MessageRow,
  TurnDeliveryStatus,
  TurnRunRow,
} from "../types.js";

export type { TelegramTurnSource } from "../telegramSources.js";

export interface DurableTurnAttachment {
  fileId: string;
  displayName?: string | null;
  caption?: string | null;
  telegramMessageId?: number | null;
}

export interface AcceptedTurnRun {
  turnRun: TurnRunRow;
  userMessage: MessageRow;
  created: boolean;
  queuedBehind: boolean;
}

export interface TurnRunMessage {
  run: TurnRunRow;
  message: MessageRow;
}

export interface IdleCompaction {
  id: number;
  thread_id: string;
  user_id: number;
  result_message_id: number;
  provider: string;
  idle_compaction_expires_at: number;
}

export function turnMessageContent(message: MessageRow): unknown {
  try { return JSON.parse(message.content_json); }
  catch { return { text: message.text_plain }; }
}

export class QuestionClosedError extends Error {}

interface TurnAcceptanceInput {
  userId: number;
  threadId: string;
  chatId: number;
  messageThreadId: number | null;
  locale: Locale;
  kind: MessageKind;
  content: unknown;
  textPlain: string;
  sources: TelegramTurnSource[];
  webRequestId?: string;
  scheduled?: { id: string; origin: "web" | "telegram" };
  waitForCompaction?: boolean;
  attachments?: DurableTurnAttachment[];
  signal?: AbortSignal;
}

export class TurnRunsRepo {
  constructor(
    private readonly db: SqlExecutor,
    private readonly search: TextSearch,
  ) {}

  async hasTelegramUpdate(updateId: number): Promise<boolean> {
    return (await existingSourceMappings(this.db, [updateId])).length > 0;
  }

  async telegramMessageIds(id: number): Promise<number[]> {
    const rows = await this.db.query<{ telegram_message_id: number }>(sql`
      select distinct telegram_message_id from turn_run_sources
      where turn_run_id = ${id} and telegram_message_id is not null
    `);
    return rows.map((row) => row.telegram_message_id);
  }

  /** A reply to an earlier queued turn can arrive after this turn's user
   * message. An incomplete answer may still have been delivered successfully. */
  async deliveredPredecessorIds(threadId: string, userMessageId: number): Promise<number[]> {
    const rows = await this.db.query<{ id: number }>(sql`
      select m.id from turn_runs current_run
      join turn_runs prior on prior.thread_id = current_run.thread_id
        and prior.user_id = current_run.user_id and prior.id < current_run.id
      join messages m on m.id = prior.result_message_id and m.thread_id = prior.thread_id
      where current_run.thread_id = ${threadId} and current_run.user_message_id = ${userMessageId}
        and prior.status in ('succeeded', 'failed') and prior.delivery_status = 'delivered'
        and m.id > ${userMessageId} and m.role = 'assistant'
      order by m.id
    `);
    return rows.map(row => row.id);
  }

  async accept(input: TurnAcceptanceInput): Promise<AcceptedTurnRun> {
    input.signal?.throwIfAborted();
    const sources = uniqueSources(input.sources);
    const attachments = uniqueAttachments(input.attachments ?? []);
    const web = input.webRequestId !== undefined;
    if (!web && !sources.length) throw new Error("A durable turn requires at least one Telegram update source.");
    if (web && (sources.length || !/^[a-zA-Z0-9_-]{16,128}$/.test(input.webRequestId!))) throw new Error("Invalid web turn source.");
    const observedOwnedUpdateIds = new Set<number>();
    let accepted: AcceptedTurnRun;
    try {
      accepted = await this.db.transaction(async (tx) => {
        await lockThreadTransaction(tx, input.threadId);
        input.signal?.throwIfAborted();
        if (web) {
          const duplicate = await new TurnRunsRepo(tx, this.search).webRequest(input.userId, input.threadId, input.webRequestId!);
          if (duplicate) return duplicate;
        }
        const mappings = await existingSourceMappings(tx, sources.map((source) => source.updateId));
        for (const mapping of mappings) observedOwnedUpdateIds.add(mapping.telegram_update_id);
        const ownedUpdateIds = new Set(mappings.map((mapping) => mapping.telegram_update_id));
        const acceptedSources = sources.filter((source) => !ownedUpdateIds.has(source.updateId));
        if (!web && !acceptedSources.length) {
          const duplicate = await existingTurnForMappings(tx, mappings);
          if (!duplicate) throw new Error("Duplicate Telegram sources have no owning turn.");
          const userMessage = await queryOne<MessageRow>(tx, sql`select * from messages where id = ${duplicate.user_message_id}`);
          if (!userMessage) throw new Error(`Turn #${duplicate.id} references a missing user message.`);
          const duplicateSources = sources.filter((source) => mappings.some((mapping) =>
            mapping.turn_run_id === duplicate.id && mapping.telegram_update_id === source.updateId));
          await attachFilesToAcceptedMessage(
            tx,
            userMessage.id,
            attachmentsForSources(attachments, duplicateSources),
          );
          input.signal?.throwIfAborted();
          return { turnRun: duplicate, userMessage, created: false, queuedBehind: false };
        }

        // Preserve the normalized message, including a single caption for
        // the whole album. Only rebuild a subset after discarding updates.
        const acceptedPayload = acceptedSources.length === input.sources.length
          ? input : turnPayloadForSources(input, acceptedSources);
        // Validate both clients' card submissions under the thread lock, after
        // request deduplication. A stale button must never start another turn.
        const { browserMessageId, questionId } = asRecord(acceptedPayload.content) ?? {};
        if (typeof browserMessageId === "number" &&
            !await new MessagesRepo(tx).isLatestChatMessage(input.userId, input.threadId, browserMessageId)) {
          throw new QuestionClosedError("This browser request is closed.");
        }
        if (typeof questionId === "number") {
          const messages = new MessagesRepo(tx);
          const prompt = await messages.latestQuestion(input.threadId);
          const question = prompt && asRecord(asRecord(turnMessageContent(prompt))?.question);
          if (!prompt || prompt.id !== questionId || !question ||
              (question.async !== true && (await messages.latest(input.threadId))?.id !== prompt.id)) {
            throw new QuestionClosedError("This question is closed.");
          }
        }
        const now = Date.now();
        // Acceptance and the final steering check take the same thread lock.
        // Give any separate queued turn priority so later updates cannot pass it.
        const earlier = await queryOne<{ target: number | null }>(tx, sql`
          select case when status = 'running' and steering_open = 1
            and user_id = ${input.userId} and chat_id = ${input.chatId}
            and cancel_requested_at is null and lease_expires_at > ${now} then id end as target
          from turn_runs where thread_id = ${input.threadId}
            and status in (${unfinishedTurnStatuses})
          order by case when status = 'queued' and steer_into_id is null then 0 else 1 end, id asc limit 1
        `);
        const userMessage = await insertReturning<MessageRow>(tx, sql`
          insert into messages(thread_id, role, kind, content_json, text_plain, thinking, tg_message_id, codex_turn_id, created_at)
          values (
            ${input.threadId}, 'user', ${acceptedPayload.kind}, ${JSON.stringify(acceptedPayload.content)},
            ${acceptedPayload.textPlain}, null, null, null, ${now}
          )
          returning *
        `);
        // Native video permissions cover only the uploads visible when Codex
        // starts or resumes. Open a new turn for videos and preserve FIFO.
        const hasVideo = await attachFilesToAcceptedMessage(tx, userMessage.id, attachmentsForSources(attachments, acceptedSources));
        const target = input.scheduled || input.waitForCompaction || hasVideo ? null : earlier?.target ?? null;
        const turnRun = await insertReturning<TurnRunRow>(tx, sql`
          insert into turn_runs(
            user_id, thread_id, user_message_id, chat_id, message_thread_id, locale,
            status, delivery_status, accepted_at, updated_at, origin, web_request_id, schedule_id, steer_into_id
          ) values (
            ${input.userId}, ${input.threadId}, ${userMessage.id}, ${input.chatId}, ${input.messageThreadId}, ${input.locale},
            'queued', 'pending', ${now}, ${now}, ${input.scheduled?.origin ?? (web ? "web" : "telegram")}, ${input.webRequestId ?? null}, ${input.scheduled?.id ?? null}, ${target}
          ) returning *
        `);
        await tx.execute(sql`insert into turn_activity_sync(turn_run_id) values (${turnRun.id})`);
        for (const source of acceptedSources) {
          await tx.execute(sql`
            insert into turn_run_sources(turn_run_id, telegram_update_id, telegram_message_id, created_at)
            values (${turnRun.id}, ${source.updateId}, ${source.messageId}, ${now})
          `);
        }
        input.signal?.throwIfAborted();
        return { turnRun, userMessage, created: true, queuedBehind: Boolean(earlier) && target === null };
      });
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof QuestionUpdateReplay) throw error;
      // A concurrent PostgreSQL transaction can win the unique update-id race
      // after our initial read. Resolve that durable winner instead of surfacing
      // an error that would invite Telegram to retry the update.
      const mappings = await existingSourceMappings(this.db, sources.map((source) => source.updateId));
      if (!mappings.some((mapping) => !observedOwnedUpdateIds.has(mapping.telegram_update_id))) throw error;
      const ownedUpdateIds = new Set(mappings.map((mapping) => mapping.telegram_update_id));
      const unownedSources = sources.filter((source) => !ownedUpdateIds.has(source.updateId));
      if (unownedSources.length) {
        return this.accept({
          ...input,
          ...turnPayloadForSources(input, unownedSources),
          sources: unownedSources,
        });
      }
      const duplicate = await existingTurnForMappings(this.db, mappings);
      if (!duplicate) throw error;
      const userMessage = await queryOne<MessageRow>(this.db, sql`select * from messages where id = ${duplicate.user_message_id}`);
      if (!userMessage) throw error;
      const duplicateSources = sources.filter((source) => mappings.some((mapping) =>
        mapping.turn_run_id === duplicate.id && mapping.telegram_update_id === source.updateId));
      const duplicateAttachments = attachmentsForSources(attachments, duplicateSources);
      if (duplicateAttachments.length) {
        await this.db.transaction((tx) =>
          attachFilesToAcceptedMessage(tx, userMessage.id, duplicateAttachments));
      }
      accepted = { turnRun: duplicate, userMessage, created: false, queuedBehind: false };
    }
    // Cancellation can arrive after the transaction commits, including while
    // indexing awaits I/O. Persist it for this turn only, never an older run or
    // the original owner of a duplicate update.
    let cancelling: Promise<unknown> | undefined;
    const onAbort = () => {
      if (!accepted.created || cancelling) return;
      cancelling = this.requestCancellation(input.threadId, accepted.turnRun.id);
      // Observe errors immediately; the awaited cleanup below still surfaces them.
      void cancelling.catch(() => undefined);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    try {
      await this.indexMessageForRun(accepted.turnRun).catch(() => undefined);
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      await cancelling;
    }
    return accepted;
  }

  get(id: number): Promise<TurnRunRow | undefined> {
    return queryOne<TurnRunRow>(this.db, sql`select * from turn_runs where id = ${id}`);
  }

  async webRequest(userId: number, threadId: string, requestId: string): Promise<AcceptedTurnRun | undefined> {
    const run = await queryOne<TurnRunRow>(this.db, sql`
      select * from turn_runs where user_id = ${userId} and thread_id = ${threadId} and web_request_id = ${requestId}
    `);
    if (!run) return undefined;
    const message = await queryOne<MessageRow>(this.db, sql`select * from messages where id = ${run.user_message_id}`);
    if (!message) throw new Error("Web turn references a missing message.");
    return { turnRun: run, userMessage: message, created: false, queuedBehind: false };
  }

  listForThread(threadId: string): Promise<TurnRunRow[]> {
    return this.db.query<TurnRunRow>(sql`select * from turn_runs where thread_id = ${threadId} order by id asc`);
  }

  nextQueued(threadId: string): Promise<TurnRunRow | undefined> {
    return queryOne<TurnRunRow>(this.db, sql`
      select * from turn_runs where thread_id = ${threadId} and status = 'queued' order by id asc limit 1
    `);
  }

  async queuedThreadIds(): Promise<string[]> {
    const rows = await this.db.query<{ thread_id: string }>(sql`
      select distinct thread_id from turn_runs where status = 'queued' order by thread_id asc
    `);
    return rows.map((row) => row.thread_id);
  }

  claimRunning(
    id: number,
    ownerId = "unowned",
    leaseExpiresAt = Date.now() + 60_000,
    legacyStaleBefore?: number,
  ): Promise<TurnRunRow | undefined> {
    return this.db.transaction(async (tx) => {
      const candidate = await queryOne<{ thread_id: string }>(tx, sql`
        select thread_id from turn_runs where id = ${id} and status = 'queued'
      `);
      if (!candidate) return undefined;
      await lockThreadTransaction(tx, candidate.thread_id);
      const now = Date.now();
      await tx.execute(sql`
        delete from thread_operation_barriers
        where thread_id = ${candidate.thread_id} and lease_expires_at <= ${now}
      `);
      await tx.execute(sql`
        update turn_runs
        set status = 'interrupted', steering_open = 0, failure_code = 'owner_lease_expired',
            owner_id = null, lease_expires_at = null,
            finished_at = ${now}, updated_at = ${now}
        where thread_id = ${candidate.thread_id}
          and status in (${activeTurnStatuses})
          and (
            (owner_id is not null and lease_expires_at is not null and lease_expires_at <= ${now})
            or (${legacyStaleBefore === undefined ? 0 : 1} = 1 and owner_id is null and updated_at <= ${legacyStaleBefore ?? 0})
          )
      `);
      return queryOne<TurnRunRow>(tx, sql`
        update turn_runs as target
        set status = 'running', started_at = ${now}, updated_at = ${now}, steer_into_id = null,
            owner_id = ${ownerId}, lease_expires_at = ${leaseExpiresAt}
        where target.id = ${id}
          and target.status = 'queued'
          and not exists (
            select 1 from thread_operation_barriers barrier
            where barrier.thread_id = target.thread_id
              and barrier.lease_expires_at > ${now}
          )
          and not exists (
            select 1 from turn_runs blocker
            where blocker.thread_id = target.thread_id
              and blocker.id <> target.id
              and (
                blocker.status in (${activeTurnStatuses})
                or (blocker.status = 'queued' and blocker.id < target.id)
              )
          )
        returning *
      `);
    });
  }

  async openSteering(run: TurnRunRow, ownerId: string): Promise<boolean> {
    return this.db.transaction(async tx => {
      await lockThreadTransaction(tx, run.thread_id);
      // Never jump over an existing backlog or a message waiting for compaction.
      const row = await queryOne<{ id: number }>(tx, sql`
        update turn_runs set steering_open = 1
        where id = ${run.id} and status = 'running' and owner_id = ${ownerId}
          and lease_expires_at > ${Date.now()} and cancel_requested_at is null
          and not exists (select 1 from turn_runs where thread_id = ${run.thread_id} and status = 'queued')
        returning id
      `);
      return !!row;
    });
  }

  /** Close intake under the same lock used for acceptance. */
  pendingSteering(run: TurnRunRow, ownerId: string, final: boolean, maxId?: number) {
    return this.db.transaction(async tx => {
      await lockThreadTransaction(tx, run.thread_id);
      const rows = await tx.query<TurnRunRow>(sql`
        select * from turn_runs
        where (steer_into_id = ${run.id} or (steer_into_id is null and id > ${run.id}))
          and thread_id = ${run.thread_id} and user_id = ${run.user_id}
          and status = 'queued' ${maxId === undefined ? sql`` : sql`and id <= ${maxId}`}
          and exists (select 1 from turn_runs parent where parent.id = ${run.id}
            and parent.status = 'running' and parent.steering_open = 1 and parent.owner_id = ${ownerId}
            and parent.lease_expires_at > ${Date.now()} and parent.cancel_requested_at is null)
        order by id
      `);
      if (final) {
        await tx.execute(sql`
          update turn_runs set steering_open = 0 where id = ${run.id} and owner_id = ${ownerId}
        `);
      }
      const inputs: TurnRunMessage[] = [];
      for (const child of rows) {
        // An independent turn blocks subsequent replies to a live question.
        if (child.steer_into_id === null) return { inputs, blocked: true };
        const message = await queryOne<MessageRow>(tx, sql`
          select * from messages where id = ${child.user_message_id} and thread_id = ${run.thread_id} and role = 'user'
        `);
        if (!message) throw new Error("Steering input is missing its user message.");
        inputs.push({ run: child, message });
      }
      return { inputs, blocked: false };
    });
  }

  /** Keep the FIFO fallback until Codex accepts the input. */
  async markSteered(run: TurnRunRow, ownerId: string, id: number, turnId: string): Promise<void> {
    await this.db.transaction(async tx => {
      await lockThreadTransaction(tx, run.thread_id);
      const now = Date.now();
      const child = await queryOne<{ user_message_id: number }>(tx, sql`
        update turn_runs set status = 'steered', finished_at = ${now}, updated_at = ${now}
        where id = ${id} and steer_into_id = ${run.id} and status = 'queued'
          and exists (select 1 from turn_runs parent where parent.id = ${run.id}
            and parent.status = 'running' and parent.owner_id = ${ownerId}
            and parent.lease_expires_at > ${now} and parent.cancel_requested_at is null)
        returning user_message_id
      `);
      if (!child) throw new Error("Steering input is no longer owned by this turn.");
      await tx.execute(sql`update messages set codex_turn_id = ${turnId} where id = ${child.user_message_id}`);
    });
  }

  async interruptStaleRunning(input: {
    now?: number;
    legacyStaleBefore?: number;
    threadId?: string;
  } = {}): Promise<number> {
    const now = input.now ?? Date.now();
    const legacyStaleBefore = input.legacyStaleBefore;
    const rows = await this.db.query<{ id: number }>(sql`
      update turn_runs
      set status = 'interrupted', steering_open = 0, failure_code = 'process_interrupted',
          owner_id = null, lease_expires_at = null,
          finished_at = ${now}, updated_at = ${now}
      where status in (${activeTurnStatuses})
        and (${input.threadId === undefined ? 0 : 1} = 0 or thread_id = ${input.threadId ?? null})
        and (
          (owner_id is not null and lease_expires_at is not null and lease_expires_at <= ${now})
          or (${legacyStaleBefore === undefined ? 0 : 1} = 1
            and owner_id is null and updated_at <= ${legacyStaleBefore ?? 0})
        )
      returning id
    `);
    return rows.length;
  }

  async renewLease(id: number, ownerId: string, leaseExpiresAt: number): Promise<boolean> {
    const now = Date.now();
    const renewed = await queryOne<{ id: number }>(this.db, sql`
      update turn_runs
      set lease_expires_at = ${leaseExpiresAt}, updated_at = ${now}
      where id = ${id}
        and owner_id = ${ownerId}
        and lease_expires_at > ${now}
        and status in (${activeTurnStatuses})
      returning id
    `);
    return Boolean(renewed);
  }

  /**
   * With `maxQueuedId`, queued turns accepted after that turn do not count;
   * started turns always do.
   */
  async hasUnfinished(threadId: string, maxQueuedId?: number): Promise<boolean> {
    return Boolean(await queryOne<{ present: number }>(this.db, sql`
      select 1 as present from turn_runs
      where thread_id = ${threadId}
        and ${unfinishedPredicate(maxQueuedId)}
      limit 1
    `));
  }

  /** The newest turn accepted for a thread, or zero. Later turns always receive larger IDs. */
  async latestId(threadId: string): Promise<number> {
    const row = await queryOne<{ id: number | null }>(this.db, sql`
      select max(id) as id from turn_runs where thread_id = ${threadId}
    `);
    return Number(row?.id ?? 0);
  }

  async requestCancellation(
    threadId: string,
    turnRunId?: number,
  ): Promise<Pick<TurnRunRow, "id" | "owner_id" | "status"> | undefined> {
    const now = Date.now();
    return this.db.transaction(async (tx) => {
      await lockThreadTransaction(tx, threadId);
      const running = await queryOne<Pick<TurnRunRow, "id" | "owner_id" | "status">>(tx, sql`
        update turn_runs
        set cancel_requested_at = coalesce(cancel_requested_at, ${now}), steering_open = 0, updated_at = ${now}
        where thread_id = ${threadId}
          and (${turnRunId === undefined ? 0 : 1} = 0 or id = ${turnRunId ?? 0})
          and status = 'running'
        returning id, owner_id, status
      `);
      if (running) {
        // Stop applies to the whole generation, including corrections that
        // have not reached a model boundary yet. Leave later turns alone.
        await tx.execute(sql`
          update turn_runs set status = 'cancelled', cancel_requested_at = ${now}, failure_code = 'user_cancelled',
            finished_at = ${now}, updated_at = ${now}
          where steer_into_id = ${running.id} and status = 'queued'
        `);
        return running;
      }
      const delivery = await queryOne<{ present: number }>(tx, sql`
        select 1 as present from turn_runs
        where thread_id = ${threadId} and status = 'awaiting_delivery'
          and (${turnRunId === undefined ? 0 : 1} = 0 or id = ${turnRunId ?? 0})
        limit 1
      `);
      if (delivery) return undefined;
      return queryOne<Pick<TurnRunRow, "id" | "owner_id" | "status">>(tx, sql`
        update turn_runs
        set status = 'cancelled', cancel_requested_at = ${now}, failure_code = 'user_cancelled',
            finished_at = ${now}, updated_at = ${now}
        where id = (
          select id from turn_runs
          where thread_id = ${threadId} and status = 'queued'
            and (${turnRunId === undefined ? 0 : 1} = 0 or id = ${turnRunId ?? 0})
          order by id asc limit 1
        )
        returning id, owner_id, status
      `);
    });
  }

  async cancellationRequested(id: number, ownerId: string): Promise<boolean> {
    return Boolean(await queryOne<{ present: number }>(this.db, sql`
      select 1 as present from turn_runs
      where id = ${id}
        and owner_id = ${ownerId}
        and status = 'running'
        and cancel_requested_at is not null
      limit 1
    `));
  }

  dueIdleCompactions(now: number, through: number, model: string): Promise<IdleCompaction[]> {
    return this.db.query<IdleCompaction>(sql`
      select r.id, r.thread_id, r.user_id, r.result_message_id, r.provider, r.idle_compaction_expires_at
      from turn_runs r join threads t on t.id = r.thread_id and t.user_id = r.user_id
      where r.idle_compaction_expires_at > ${now} and r.idle_compaction_expires_at <= ${through}
        and r.status = 'succeeded' and r.model = ${model} and r.provider in ('openai', 'openai-codex')
        and t.archived = 0 and t.codex_thread_id is not null
        and r.result_message_id = (select max(id) from messages where thread_id = r.thread_id)
        and not exists (select 1 from turn_runs newer where newer.thread_id = r.thread_id
          and newer.id > r.id and newer.status <> 'steered')
      order by r.idle_compaction_expires_at
    `);
  }

  async tryAcquireThreadBarrier(input: {
    threadId: string;
    ownerId: string;
    operation: "fork" | "compact";
    leaseExpiresAt: number;
    /** Queued turns after this one may wait behind the barrier instead of blocking it. */
    maxQueuedId?: number;
    idle?: IdleCompaction;
  }): Promise<{ snapshotMessageId: number | null } | undefined> {
    return this.db.transaction(async (tx) => {
      await lockThreadTransaction(tx, input.threadId);
      const now = Date.now();
      await tx.execute(sql`
        delete from thread_operation_barriers
        where thread_id = ${input.threadId} and lease_expires_at <= ${now}
      `);
      if (await queryOne<{ present: number }>(tx, sql`
        select 1 as present from turn_runs
        where thread_id = ${input.threadId}
          and ${unfinishedPredicate(input.maxQueuedId)}
        limit 1
      `)) return undefined;
      const threads = new ThreadsRepo(tx);
      const thread = await threads.get(input.threadId);
      if (!thread) throw new Error(`Thread #${input.threadId} no longer exists.`);
      const idle = input.idle;
      if (idle && (thread.archived || !thread.codex_thread_id || thread.user_id !== idle.user_id
        || idle.idle_compaction_expires_at <= now || await new MessagesRepo(tx).latestQuestion(thread.id))) return undefined;
      const scopes = messageSearchScopesForChain(await threads.chain(thread));
      // An empty branch can still inherit messages. Freeze all visible history;
      // zero represents an empty snapshot and cannot include future messages.
      const snapshot = await queryOne<{ id: number | null }>(tx, sql`
        select max(id) as id from messages
        where ${messageScopePredicate(sql`thread_id`, sql`id`, scopes.map(scope => scope.threadId), scopes)}
      `);
      // Another worker may have run a turn or compacted since the scan.
      if (idle && (snapshot?.id !== idle.result_message_id || !await queryOne(tx, sql`
        select 1 from turn_runs where id = ${idle.id} and thread_id = ${thread.id} and status = 'succeeded'
          and idle_compaction_expires_at = ${idle.idle_compaction_expires_at}
          and not exists (select 1 from turn_runs where thread_id = ${thread.id} and id > ${idle.id} and status <> 'steered')
      `))) return undefined;
      const inserted = await queryOne<{ snapshot_message_id: number | null }>(tx, sql`
        insert into thread_operation_barriers(
          thread_id, owner_id, operation, snapshot_message_id,
          lease_expires_at, created_at, updated_at
        ) values (
          ${input.threadId}, ${input.ownerId}, ${input.operation}, ${snapshot?.id ?? 0},
          ${input.leaseExpiresAt}, ${now}, ${now}
        )
        on conflict(thread_id) do nothing
        returning snapshot_message_id
      `);
      // Consume the deadline with the lease, including for a manual /compact
      // requested while the preceding reply was still being generated.
      if (inserted && input.operation === "compact") await tx.execute(sql`
        update turn_runs set idle_compaction_expires_at = null
        where thread_id = ${thread.id} and idle_compaction_expires_at is not null
      `);
      return inserted ? { snapshotMessageId: inserted.snapshot_message_id } : undefined;
    });
  }

  async releaseThreadBarrier(threadId: string, ownerId: string): Promise<boolean> {
    const released = await queryOne<{ thread_id: string }>(this.db, sql`
      delete from thread_operation_barriers
      where thread_id = ${threadId} and owner_id = ${ownerId}
      returning thread_id
    `);
    return Boolean(released);
  }

  async renewThreadBarrier(threadId: string, ownerId: string, leaseExpiresAt: number): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await lockThreadTransaction(tx, threadId);
      const now = Date.now();
      const renewed = await queryOne<{ thread_id: string }>(tx, sql`
        update thread_operation_barriers
        set lease_expires_at = ${leaseExpiresAt}, updated_at = ${now}
        where thread_id = ${threadId}
          and owner_id = ${ownerId}
          and lease_expires_at > ${now}
        returning thread_id
      `);
      return Boolean(renewed);
    });
  }

  async indexMessageForRun(run: Pick<TurnRunRow, "user_message_id">): Promise<void> {
    const message = await queryOne<MessageRow>(this.db, sql`
      select * from messages where id = ${run.user_message_id}
    `);
    if (!message) throw new Error(`Turn message #${run.user_message_id} is unavailable for indexing.`);
    await this.search.indexMessage(message.id, message.thread_id, message.text_plain);
  }

  async recordUsage(id: number, ownerId: string, input: { provider?: string; model?: string; usage: unknown; idleCompactionExpiresAt?: number }): Promise<void> {
    await this.db.execute(sql`
      update turn_runs set usage_json = ${JSON.stringify(input.usage)},
        idle_compaction_expires_at = ${input.idleCompactionExpiresAt ?? null},
        provider = coalesce(${input.provider ?? null}, provider), model = coalesce(${input.model ?? null}, model)
      where id = ${id} and owner_id = ${ownerId} and status = 'running' and lease_expires_at > ${Date.now()}
    `);
  }

  async markAwaitingDelivery(id: number, input: {
    resultMessageId?: number | null;
    provider?: string | null;
    model?: string | null;
    usage?: unknown;
  } = {}, ownerId?: string): Promise<boolean> {
    const now = Date.now();
    const transitioned = await queryOne<{ status: string; lease_expires_at: number | null }>(this.db, sql`
      update turn_runs set
        status = case when cancel_requested_at is null then 'awaiting_delivery' else status end,
        steering_open = 0,
        delivery_status = 'pending',
        result_message_id = coalesce(${input.resultMessageId ?? null}, result_message_id),
        provider = coalesce(${input.provider ?? null}, provider),
        model = coalesce(${input.model ?? null}, model),
        usage_json = coalesce(${input.usage === undefined ? null : JSON.stringify(input.usage)}, usage_json),
        failure_code = null,
        finished_at = null,
        updated_at = ${now}
      where id = ${id}
        and status = 'running'
        and (
          ${ownerId === undefined ? 0 : 1} = 0
          or (owner_id = ${ownerId ?? ""} and lease_expires_at > ${now})
        )
      returning status, lease_expires_at
    `);
    // Preserve the saved reply and usage even when cancellation wins. The
    // caller must still reject delivery unless the state actually transitioned.
    if (transitioned) return transitioned.status === "awaiting_delivery"
      && (ownerId === undefined || (transitioned.lease_expires_at ?? 0) > Date.now());
    // A connection can fail after committing but before acknowledging the transition.
    // Only the same live owner registering the very same reply may resume here.
    if (ownerId === undefined || input.resultMessageId == null) return false;
    const existing = await queryOne<{ lease_expires_at: number }>(this.db, sql`
      select lease_expires_at from turn_runs where id = ${id} and status = 'awaiting_delivery'
        and result_message_id = ${input.resultMessageId} and owner_id = ${ownerId}
        and lease_expires_at > ${Date.now()}
    `);
    return existing !== undefined && existing.lease_expires_at > Date.now();
  }

  markSucceeded(id: number, resultMessageId?: number | null, ownerId?: string): Promise<void> {
    return this.finishTurn(id, "succeeded", {
      deliveryStatus: "delivered",
      resultMessageId,
    }, ownerId);
  }

  markFailed(
    id: number,
    failureCode: string,
    deliveryStatus: TurnDeliveryStatus = "failed",
    ownerId?: string,
  ): Promise<void> {
    return this.finishTurn(id, "failed", { deliveryStatus, failureCode }, ownerId);
  }

  markCancelled(id: number, ownerId?: string): Promise<void> {
    return this.finishTurn(id, "cancelled", { failureCode: "user_cancelled" }, ownerId);
  }

  private async finishTurn(id: number, status: keyof typeof finishTurnFrom, input: {
    deliveryStatus?: TurnDeliveryStatus;
    resultMessageId?: number | null;
    failureCode?: string | null;
  }, ownerId?: string): Promise<void> {
    const now = Date.now();
    await this.db.execute(sql`
      update turn_runs set
        status = ${status}, steering_open = 0,
        delivery_status = coalesce(${input.deliveryStatus ?? null}, delivery_status),
        result_message_id = coalesce(${input.resultMessageId ?? null}, result_message_id),
        failure_code = ${input.failureCode ?? null},
        finished_at = ${now},
        updated_at = ${now}
      where id = ${id} and status in (${finishTurnFrom[status]})
        and (
          ${ownerId === undefined ? 0 : 1} = 0
          or (owner_id = ${ownerId ?? ""} and lease_expires_at > ${now})
        )
    `);
  }
}

function existingTurnForMappings(
  db: SqlExecutor,
  mappings: ExistingSourceMapping[],
): Promise<TurnRunRow | undefined> {
  const turnRunIds = [...new Set(mappings.flatMap(mapping => mapping.turn_run_id === null ? [] : [mapping.turn_run_id]))];
  if (!turnRunIds.length) throw new QuestionUpdateReplay([]);
  return queryOne<TurnRunRow>(db, sql`
    select * from turn_runs where id in (${valueList(turnRunIds)}) order by id asc limit 1
  `);
}

function uniqueSources(sources: TelegramTurnSource[]): TelegramTurnSource[] {
  const byId = new Map<number, TelegramTurnSource>();
  for (const source of sources) {
    if (!Number.isSafeInteger(source.updateId) || source.updateId < 0) continue;
    byId.set(source.updateId, source);
  }
  return [...byId.values()];
}

function uniqueAttachments(attachments: DurableTurnAttachment[]): DurableTurnAttachment[] {
  const byId = new Map<string, DurableTurnAttachment>();
  for (const attachment of attachments) {
    if (!isUuid(attachment.fileId)) continue;
    byId.set(attachment.fileId, attachment);
  }
  return [...byId.values()];
}

function attachmentsForSources(
  attachments: DurableTurnAttachment[],
  sources: TelegramTurnSource[],
): DurableTurnAttachment[] {
  const messageIds = new Set(sources.flatMap((source) => source.messageId === null ? [] : [source.messageId]));
  return attachments.filter((attachment) =>
    attachment.telegramMessageId === null
    || attachment.telegramMessageId === undefined
    || messageIds.has(attachment.telegramMessageId));
}

function turnPayloadForSources(
  fallback: Pick<TurnAcceptanceInput, "kind" | "content" | "textPlain">,
  sources: TelegramTurnSource[],
): Pick<TurnAcceptanceInput, "kind" | "content" | "textPlain"> {
  // Joining raw chunks here would discard the question ID and earlier fields.
  if (typeof asRecord(fallback.content)?.questionId === "number") throw new QuestionUpdateReplay(sources);
  const payloads = sources.map((source) => source.payload);
  if (payloads.some((payload) => !payload)) return fallback;
  const complete = payloads.filter((payload): payload is NonNullable<TelegramTurnSource["payload"]> => Boolean(payload));
  // Preserve source text byte-for-byte when rebuilding an accepted subset.
  // Telegram split-text batching may contain meaningful leading newlines.
  const textPlain = complete.map((payload) => payload.textPlain).filter(Boolean).join("\n\n");
  const kind: MessageKind = complete.some((payload) => payload.kind === "file")
    ? "file"
    : complete.some((payload) => payload.kind === "image")
      ? "image"
      : "text";
  if (kind === "text") return { kind, content: { text: textPlain }, textPlain };

  const records = complete.flatMap((payload) =>
    payload.content && typeof payload.content === "object" && !Array.isArray(payload.content)
      ? [payload.content as Record<string, unknown>]
      : []);
  const captions = [...new Set(records.flatMap((record) =>
    Array.isArray(record.captions)
      ? record.captions.filter((caption): caption is string => typeof caption === "string" && Boolean(caption.trim()))
      : typeof record.caption === "string" && record.caption.trim() ? [record.caption] : []))];
  const files = records.flatMap((record) => Array.isArray(record.files) ? record.files : []);
  return {
    kind,
    textPlain,
    content: { text: textPlain, captions, files },
  };
}

async function attachFilesToAcceptedMessage(
  tx: SqlExecutor,
  messageId: number,
  attachments: DurableTurnAttachment[],
): Promise<boolean> {
  let hasVideo = false;
  for (const attachment of attachments) {
    const file = await queryOne<{ id: string; name: string; type: string; mime_type: string | null }>(tx, sql`
      update files
      set message_id = case when thread_id = (select thread_id from messages where id = ${messageId})
        then coalesce(message_id, ${messageId}) else message_id end
      where id = ${attachment.fileId}
      returning id, name, type, mime_type
    `);
    if (!file) throw new Error(`File #${attachment.fileId} does not exist for the accepted turn.`);
    if (file.type === "other" && isVideoFile(file.name, file.mime_type)) hasVideo = true;
    await tx.execute(sql`
      insert into message_files(message_id, file_id, display_name, caption, created_at)
      values (
        ${messageId}, ${file.id}, ${attachment.displayName ?? file.name},
        ${attachment.caption ?? null}, ${Date.now()}
      )
      on conflict(message_id, file_id) do update set
        display_name = excluded.display_name,
        caption = excluded.caption
    `);
  }
  return hasVideo;
}

function unfinishedPredicate(maxQueuedId: number | undefined) {
  return maxQueuedId === undefined
    ? sql`status in (${unfinishedTurnStatuses})`
    : sql`(status in (${activeTurnStatuses}) or (status = 'queued' and id <= ${maxQueuedId}))`;
}

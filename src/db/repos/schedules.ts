import { unfinishedTurnStatuses } from "../turnLifecycle.js";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { workspace } from "../../devices/workspace.js";
import type { DeviceWorkspace } from "../../web/device-types.js";
import { ScheduleError, ScheduleInputSchema, SchedulePatchSchema, CLOUD_MIN_INTERVAL_MS, CLOUD_MIN_MINUTES, MAX_FOLLOW_UP_HOURS,
  type ChatSchedule, type ChatScheduleInput, type ChatSchedulePatch } from "../../scheduling/types.js";
import { createTextSearch } from "../search.js";
import { insertReturning, queryOne, type SqlExecutor } from "../sql.js";
import { lockThreadTransaction } from "../threadLock.js";
import { ThreadsRepo } from "./threads.js";
import { TurnRunsRepo } from "./turnRuns.js";
import { UsersRepo } from "./users.js";

interface ScheduleRow {
  id: string; user_id: number; thread_id: string; title: string; prompt: string;
  interval_minutes: number | null; next_run_at: number; enabled: number;
  last_run_at: number | null; last_turn_id: number | null; created_at: number; updated_at: number;
  follow_up_until: number | null;
}

export type DeviceReady = (userId: number, device: DeviceWorkspace) => boolean;
export type DueSchedule = { id: string; user_id: number; next_run_at: number };
export const SCHEDULE_PAGE_SIZE = 100;

export class SchedulesRepo {
  constructor(private readonly db: SqlExecutor) {}

  async list(userId: number): Promise<ChatSchedule[]> {
    return (await this.db.query<ScheduleRow & { device_workspace: string | null }>(sql`
      select s.*, t.device_workspace from chat_schedules s join threads t on t.id = s.thread_id
      where s.user_id = ${userId} and t.user_id = ${userId} order by s.created_at desc, s.id
    `)).map(row => view(row, workspace(row)));
  }

  async create(userId: number, raw: ChatScheduleInput, now = Date.now(), followUpUntil?: number): Promise<ChatSchedule> {
    const input = ScheduleInputSchema.parse(raw);
    future(input.nextRunAt, now);
    return this.db.transaction(async tx => {
      await lockThreadTransaction(tx, input.threadId);
      const device = await requireThread(tx, userId, input.threadId);
      validateInterval(input.intervalMinutes, device);
      validateDeadline(followUpUntil, input.intervalMinutes, input.nextRunAt, device);
      if (await queryOne(tx, sql`select id from chat_schedules where thread_id = ${input.threadId}`)) {
        throw new ScheduleError(409, "This chat already has a schedule. Edit it instead.");
      }
      return view(await insertReturning<ScheduleRow>(tx, sql`
        insert into chat_schedules(id, user_id, thread_id, title, prompt, interval_minutes, next_run_at, enabled, created_at, updated_at, follow_up_until)
        values (${randomUUID()}, ${userId}, ${input.threadId}, ${input.title}, ${input.prompt}, ${input.intervalMinutes},
          ${input.nextRunAt}, 1, ${now}, ${now}, ${followUpUntil ?? null}) returning *
      `), device);
    });
  }

  async update(userId: number, id: string, raw: ChatSchedulePatch, now = Date.now(),
    options: { followUpUntil?: number; scheduledTurnId?: number } = {}): Promise<ChatSchedule> {
    const input = SchedulePatchSchema.parse(raw);
    return this.withOwned(userId, id, async (tx, row) => {
      const nextRunAt = input.nextRunAt ?? row.next_run_at;
      if (input.nextRunAt !== undefined || input.enabled === true) future(nextRunAt, now);
      const device = await requireThread(tx, userId, row.thread_id, input.enabled === false);
      validateInterval(input.intervalMinutes, device);
      // A scheduled computer turn can only move its own consumed one-shot.
      // User edits clear the grant. Check under the same lock as the write.
      let deadline = options.followUpUntil;
      if (options.scheduledTurnId !== undefined) {
        if (!device || row.last_turn_id !== options.scheduledTurnId || row.enabled || row.interval_minutes !== null ||
          !row.follow_up_until || nextRunAt > row.follow_up_until || deadline !== undefined ||
          input.enabled !== true || input.nextRunAt === undefined || Object.keys(input).length !== 2) {
          throw new ScheduleError(409, "Only the original pending job can be checked again within its saved deadline. Stop and report the current status.");
        }
        deadline = row.follow_up_until;
      } else {
        validateDeadline(deadline, input.intervalMinutes === undefined ? row.interval_minutes : input.intervalMinutes, nextRunAt, device);
      }
      return view(await insertReturning<ScheduleRow>(tx, sql`
        update chat_schedules set title = ${input.title ?? row.title}, prompt = ${input.prompt ?? row.prompt},
          interval_minutes = ${input.intervalMinutes === undefined ? row.interval_minutes : input.intervalMinutes},
          next_run_at = ${nextRunAt}, enabled = ${input.enabled === undefined ? row.enabled : Number(input.enabled)},
          follow_up_until = ${deadline ?? null}, updated_at = ${now} where id = ${id} and user_id = ${userId} returning *
      `), device);
    });
  }

  async delete(userId: number, id: string): Promise<void> {
    await this.withOwned(userId, id, async tx => { await tx.execute(sql`delete from chat_schedules where id = ${id} and user_id = ${userId}`); });
  }

  private async withOwned<T>(userId: number, id: string, action: (tx: SqlExecutor, row: ScheduleRow) => Promise<T>): Promise<T> {
    return this.db.transaction(async tx => {
      const candidate = await queryOne<ScheduleRow>(tx, sql`select * from chat_schedules where id = ${id} and user_id = ${userId}`);
      if (!candidate) throw new ScheduleError(404, "Schedule not found.");
      await lockThreadTransaction(tx, candidate.thread_id);
      const row = await queryOne<ScheduleRow>(tx, sql`select * from chat_schedules where id = ${id} and user_id = ${userId}`);
      if (!row) throw new ScheduleError(404, "Schedule not found.");
      return action(tx, row);
    });
  }

  due(now: number, after?: DueSchedule): Promise<DueSchedule[]> {
    return this.db.query(sql`select s.id, s.user_id, s.next_run_at from chat_schedules s join threads t on t.id = s.thread_id
      where s.enabled = 1 and s.next_run_at <= ${now} and t.archived = 0
      ${after ? sql`and (s.next_run_at, s.id) > (${after.next_run_at}, ${after.id})` : sql``}
      and not exists (select 1 from turn_runs r where r.thread_id = s.thread_id
        and (r.status in (${unfinishedTurnStatuses})
          or (t.device_workspace is null and r.schedule_id is not null and coalesce(r.started_at, r.accepted_at) > ${now - CLOUD_MIN_INTERVAL_MS})))
      order by s.next_run_at, s.id limit ${SCHEDULE_PAGE_SIZE}`);
  }

  /** The durable turn and schedule advance commit together, before a worker is woken. */
  async enqueue(userId: number, id: string, now = Date.now(), deviceReady?: DeviceReady): Promise<{ threadId: string; turnId: number } | null> {
    try {
      return await this.withOwned(userId, id, async (tx, row) => {
        if (!row.enabled || row.next_run_at > now) return null;
        const thread = await new ThreadsRepo(tx).get(row.thread_id);
        const user = await new UsersRepo(tx).get(userId);
        if (!thread || thread.user_id !== userId || thread.archived || !user) return null;
        const device = workspace(thread);
        if (device) {
          if (!await registered(tx, userId, device)) {
            await tx.execute(sql`update chat_schedules set enabled = 0, updated_at = ${now} where id = ${id}`);
            return null;
          }
          // Keep the due time and one-shot flag intact while the computer
          // is offline. The runtime rechecks access before starting any work.
          if (!deviceReady?.(userId, device)) return null;
        }
        const busy = await queryOne(tx, sql`select id from turn_runs where thread_id = ${thread.id}
          and (status in (${unfinishedTurnStatuses})
            ${device ? sql`` : sql`or (schedule_id is not null and coalesce(started_at, accepted_at) > ${now - CLOUD_MIN_INTERVAL_MS})`}) limit 1`);
        if (busy) return null;
        const turns = new TurnRunsRepo(tx, createTextSearch(tx, tx.dialect));
        const accepted = await turns.accept({
          userId, threadId: thread.id, chatId: userId, messageThreadId: device ? null : thread.topic_id, locale: user.lang,
          kind: "text", textPlain: row.prompt,
          content: { text: row.prompt, scheduledTaskId: id, scheduledFor: row.next_run_at, scheduledTitle: row.title,
            followUpUntil: row.follow_up_until },
          sources: [], webRequestId: `schedule_${id}_${row.next_run_at}`,
          scheduled: { id, origin: device ? "web" : thread.origin },
        });
        const interval = row.interval_minutes === null ? null : row.interval_minutes * 60_000;
        // A late computer check starts a fresh interval. Cloud schedules keep their original cadence.
        const next = interval === null ? row.next_run_at : device ? now + interval
          : Math.max(now + CLOUD_MIN_INTERVAL_MS, row.next_run_at + (Math.floor((now - row.next_run_at) / interval) + 1) * interval);
        await tx.execute(sql`update chat_schedules set enabled = ${interval === null ? 0 : 1}, next_run_at = ${next},
          last_run_at = ${now}, last_turn_id = ${accepted.turnRun.id}, updated_at = ${now} where id = ${id}`);
        return { threadId: thread.id, turnId: accepted.turnRun.id };
      });
    } catch (error) {
      if (error instanceof ScheduleError && error.status === 404) return null;
      throw error;
    }
  }
}

function validateDeadline(deadline: number | undefined, interval: number | null, next: number, device?: DeviceWorkspace) {
  if (deadline === undefined) return;
  if (!device || interval !== null || deadline <= next) {
    throw new ScheduleError(400, "A follow-up deadline must be after a one-time computer check.");
  }
  if (deadline - next > MAX_FOLLOW_UP_HOURS * 3_600_000) {
    throw new ScheduleError(400, `Set followUpUntil no more than ${MAX_FOLLOW_UP_HOURS} hours after the first check.`);
  }
}

function validateInterval(minutes: number | null | undefined, device?: DeviceWorkspace) {
  if (!device && minutes != null && minutes < CLOUD_MIN_MINUTES) throw new ScheduleError(400, "Cloud checks must be at least an hour apart.");
}

function future(time: number, now: number) {
  if (time <= now) throw new ScheduleError(400, "Choose a future time for the next run.");
}
function registered(tx: SqlExecutor, userId: number, device: DeviceWorkspace) {
  // Serialize against unlinking so an already revoked schedule cannot be
  // re-enabled by a concurrent edit. SQLite already holds the write lock.
  return queryOne(tx, sql`select id from client_devices where id = ${device.deviceId} and user_id = ${userId}
    and platform = ${device.platform} ${tx.dialect === "postgres" ? sql`for key share` : sql``}`);
}
async function requireThread(tx: SqlExecutor, userId: number, id: string, pausing = false) {
  const thread = await new ThreadsRepo(tx).get(id);
  if (!thread || thread.user_id !== userId) throw new ScheduleError(404, "Conversation not found.");
  if (!pausing && thread.archived) throw new ScheduleError(409, "Fork this archived conversation to schedule it.");
  const device = workspace(thread);
  if (!pausing && device && !await registered(tx, userId, device)) {
    throw new ScheduleError(409, "This computer is no longer connected to your account.");
  }
  return device;
}
function view(row: ScheduleRow, device?: DeviceWorkspace): ChatSchedule {
  return { id: row.id, threadId: row.thread_id, title: row.title, prompt: row.prompt, intervalMinutes: row.interval_minutes,
    ...(row.follow_up_until && { followUpUntil: row.follow_up_until }),
    ...(device && { device: { name: device.name, mode: device.mode } }),
    nextRunAt: row.next_run_at, enabled: Boolean(row.enabled), lastRunAt: row.last_run_at, lastTurnId: row.last_turn_id,
    createdAt: row.created_at, updatedAt: row.updated_at };
}

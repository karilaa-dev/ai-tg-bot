import { CODEX_CACHE_MS } from "../codex/cache-policy.js";
import type { ChatSchedule, ScheduleRequest } from "../scheduling/types.js";
import { WebHttpError } from "../web/auth.js";
import type { ConfiguredBot } from "./store.js";

export const cacheMinutes = CODEX_CACHE_MS / 60_000;
const conflict = (text: string) => new WebHttpError(409, text);

function describe(schedule: ChatSchedule, now: number) {
  const { intervalMinutes, nextRunAt, enabled } = schedule;
  const gap = intervalMinutes === null ? nextRunAt - now : intervalMinutes * 60_000;
  return { ...schedule, cache: enabled ? {
    windowMinutes: cacheMinutes,
    cadence: gap < CODEX_CACHE_MS ? "within-window" : "at-or-beyond-window",
    runsPerDay: intervalMinutes === null ? undefined : 1440 / intervalMinutes,
  } : undefined };
}

export function manageSchedule(bot: ConfiguredBot, request: ScheduleRequest, now: number) {
  const { state, thread } = bot;
  const current = state.schedule;
  if (request.action === "list") return { now, schedules: current ? [describe(current, now)] : [] };
  let next: ChatSchedule;
  if (request.action === "create") {
    if (current) throw conflict("This thread already has a schedule. Update or delete it first.");
    const { action: _, ...input } = request;
    next = { ...input, id: crypto.randomUUID(), threadId: thread, enabled: true, createdAt: now, updatedAt: now,
      lastRunAt: null, lastTurnId: null };
  } else {
    if (!current || current.id !== request.id || current.threadId !== thread) throw conflict("Schedule not found.");
    if (request.action === "delete") {
      delete state.schedule;
      return { deleted: true };
    }
    next = { ...current, ...request.patch, updatedAt: now };
  }
  if ((request.action === "create" || request.patch.nextRunAt !== undefined || request.patch.enabled) && next.nextRunAt <= now)
    throw conflict("Choose a future nextRunAt in Unix milliseconds. Current time is " + now + ".");
  state.schedule = next;
  return { schedule: describe(next, now) };
}

// Store the due time in the request ID. The prompt and schedule advance
// commit in the same transaction as the normal Minecraft delivery outbox.
export function claimSchedule(bot: ConfiguredBot, now: number) {
  const { state, thread, credential } = bot;
  const task = state.schedule;
  if (!credential || !task?.enabled || task.threadId !== thread || task.nextRunAt > now ||
    state.manual || state.paused || state.outbox?.length || state.inFlight ||
    (state.player !== "offline" && state.player !== "online")) return;
  const request = "scheduled-" + task.id + "-" + task.nextRunAt;
  const scheduled = { id: task.id, title: task.title, time: task.nextRunAt };
  task.updatedAt = task.lastRunAt = now;
  // A delayed check runs once. Never burst through missed intervals.
  if (task.intervalMinutes === null) task.enabled = false;
  else task.nextRunAt = now + task.intervalMinutes * 60_000;
  delete state.idleCompact;
  state.outbox = [{ request }];
  return { request, scheduled, text: task.prompt };
}

import { z } from "zod";
import { AccessControl } from "../../access/control.js";
import { ScheduleInputSchema, SchedulePatchSchema, ScheduleError, CLOUD_MIN_MINUTES, MAX_FOLLOW_UP_HOURS, type ChatSchedule } from "../../scheduling/types.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

function scheduleRequest(computer: boolean) {
  const intervalMinutes = ScheduleInputSchema.shape.intervalMinutes.unwrap().min(computer ? 1 : CLOUD_MIN_MINUTES).nullable();
  return z.discriminatedUnion("action", [
    z.object({ action: z.literal("list") }).strict(),
    ScheduleInputSchema.omit({ threadId: true }).extend({ action: z.literal("create"), intervalMinutes }).strict(),
    z.object({ action: z.literal("update"), id: z.uuid(), patch: SchedulePatchSchema.safeExtend({ intervalMinutes: intervalMinutes.optional() }) }).strict(),
    z.object({ action: z.literal("delete"), id: z.uuid() }).strict(),
  ]);
}

export function createScheduleChatTool(input: ToolBuildInput) {
  const saved = (schedule: ChatSchedule) => ({
    schedule,
    ...(schedule.device && schedule.enabled && schedule.intervalMinutes === null && {
      next: "The follow-up is saved. If only waiting remains, report the next check and end the turn now. Do not poll.",
    }),
  });
  return defineBotTool({
    description: (input.device
      ? `Schedule reminders or continue an independent long-running job in this computer chat. When only waiting remains, schedule a one-time check and end the turn. For jobs needing further checks, set followUpUntil alongside request in the original turn only. Use Unix milliseconds, at most ${MAX_FOLLOW_UP_HOURS} hours after the first check. Scheduled runs may only update their own job with enabled:true and a new nextRunAt within that deadline. Preserve unrelated schedules.`
      : "Manage this user's scheduled checks only on request.")
      + ` Create one per current chat. Write a self-contained prompt with the task, relevant constraints and expected result for each run. Results go to the same chat. nextRunAt is a future Unix timestamp in milliseconds. Use intervalMinutes null for once or ${input.device ? 1 : CLOUD_MIN_MINUTES}–525600 for elapsed minutes, which can drift across DST. List to find the right id before editing. Pause via update with enabled:false. Resume overdue schedules with a future nextRunAt. Confirm only a successful change.`,
    inputSchema: z.object({ request: scheduleRequest(!!input.device),
      ...(input.device && { followUpUntil: ScheduleInputSchema.shape.nextRunAt.optional() }) }).strict(),
    execute: async ({ request: args, followUpUntil: deadline }, signal) => {
      signal?.throwIfAborted();
      const userId = input.user.tg_id;
      if (!await new AccessControl(input.db.db).isAllowed(userId)) return { error: "This account is not allowed to use the bot." };
      const scheduledTurnId = input.device ? input.scheduledTurnId : undefined;
      const followUpUntil = typeof deadline === "number" ? deadline : undefined;
      if (scheduledTurnId !== undefined && (args.action === "create" || args.action === "delete")) {
        return { error: "Scheduled computer checks cannot create or delete schedules." };
      }
      try {
        // An instruction from a different chat must not be able to read or
        // rewrite a scheduled computer task, including one with Full access.
        if (args.action !== "create") {
          const schedules = (await input.repos.schedules.list(userId)).filter(schedule =>
            input.device ? schedule.threadId === input.thread.id : !schedule.device);
          if (args.action === "list") return { schedules };
          if (!schedules.some(schedule => schedule.id === args.id)) return { error: "Schedule not found." };
        }
        switch (args.action) {
          case "create": {
            const { action: _action, ...value } = args;
            return saved(await input.repos.schedules.create(userId, { ...value, threadId: input.thread.id }, Date.now(), followUpUntil));
          }
          case "update": return saved(await input.repos.schedules.update(userId, args.id, args.patch, Date.now(), { followUpUntil, scheduledTurnId }));
          case "delete": await input.repos.schedules.delete(userId, args.id); return { deleted: true };
        }
      } catch (error) {
        if (error instanceof ScheduleError) return { error: error.message };
        throw error;
      }
    },
  });
}

import { z } from "zod";
import { AccessControl } from "../../access/control.js";
import { ScheduleInputSchema, SchedulePatchSchema, ScheduleError } from "../../scheduling/types.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  ScheduleInputSchema.omit({ threadId: true }).extend({ action: z.literal("create") }).strict(),
  z.object({ action: z.literal("update"), id: z.uuid(), patch: SchedulePatchSchema }).strict(),
  z.object({ action: z.literal("delete"), id: z.uuid() }).strict(),
]);

export function createScheduleChatTool(input: ToolBuildInput) {
  return defineBotTool({
    description: "Manage this user's scheduled checks only on request. Create one per current chat. Write a self-contained prompt with the task, relevant constraints and expected result for each run. Results go to the same chat. nextRunAt is a future Unix timestamp in milliseconds. Use intervalMinutes null for once or 60–525600 for elapsed minutes, which can drift across DST. List to find the right id before editing. Pause via update with enabled:false. Resume overdue schedules with a future nextRunAt. Confirm only a successful change.",
    inputSchema: z.object({ request: schema }).strict(),
    execute: async ({ request: args }, signal) => {
      signal?.throwIfAborted();
      const userId = input.user.tg_id;
      if (!await new AccessControl(input.db.db).isAllowed(userId)) return { error: "This account is not allowed to use the bot." };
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
            return { schedule: await input.repos.schedules.create(userId, { ...value, threadId: input.thread.id }) };
          }
          case "update": return { schedule: await input.repos.schedules.update(userId, args.id, args.patch) };
          case "delete": await input.repos.schedules.delete(userId, args.id); return { deleted: true };
        }
      } catch (error) {
        if (error instanceof ScheduleError) return { error: error.message };
        throw error;
      }
    },
  });
}

import type { TurnInput } from "../ai/types.js";
import type { ThreadRow } from "../db/types.js";
import type { TurnRunMessage } from "../db/repos/turnRuns.js";

export interface TurnFrontend {
  activity: {
    schedule(runId: number, threadId?: ThreadRow["id"]): void;
    recover(): Promise<void>;
    waitForIdle(threadId?: ThreadRow["id"]): Promise<void>;
    shutdown(): Promise<void>;
  };
  run(input: Omit<TurnInput, "api" | "chatId" | "messageThreadId">,
    context: TurnRunMessage): Promise<void>;
}

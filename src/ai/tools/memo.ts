import { z } from "zod";
import { runMemo } from "../../memory/optmem/index.js";
import { DatabaseMemoryStore } from "../../memory/optmem/databaseStore.js";
import { memorySizes } from "../../memory/optmem/settings.js";
import { recallInWorker } from "../../memory/optmem/recall.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";
import { userOffsetMinutes } from "../../bot/timezone.js";

export function createMemoTool(input: ToolBuildInput) {
  return defineBotTool({
    description: 'Private cross-chat memory. Load existing notes with {"args":["wake"]}. Follow paging and compression prompts from the tool only. Use note <line>, nap [block summary [revision]], recall <regex> or zoom <block>. Copy any supplied revision into nap. Forget removes summaries only. Config is read-only. Use this tool for all memo commands.',
    inputSchema: z.object({ args: z.tuple([z.enum(["wake", "note", "nap", "recall", "zoom", "forget", "config"])]).rest(z.string()) }),
    execute: async ({ args }, signal) => {
      signal?.throwIfAborted();
      const memory = { store: new DatabaseMemoryStore(input.db.db, input.user.tg_id, signal), settings: memorySizes(input.config),
        utcOffsetMinutes: userOffsetMinutes(input.user) ?? 0 };
      const result = args[0] === "recall" && args.length === 2
        ? await recallInWorker(memory, args[1], signal)
        : await runMemo({ ...memory, args });
      return { ...result, command: args[0] };
    },
    toModelOutput: ({ output }) => ({ type: output.exit_code ? "error-text" : "text", value: output.stdout + output.stderr }),
  });
}

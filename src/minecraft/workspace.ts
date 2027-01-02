import { posix } from "node:path";
import { z } from "zod";
import { sha256Hex } from "../files/hash.js";
import { SANDBOX_WORKSPACE } from "../sandbox/paths.js";
import type { SandboxCommandResult } from "../sandbox/types.js";
import { maxProgramLength, python, type PlayBatch } from "./program.js";
import { asRecord } from "../util/records.js";
import { WebHttpError } from "../web/auth.js";
import { maxScriptLength } from "./horizon.js";
import type { ConfiguredBot, MinecraftStore } from "./store.js";
import { maxMinecraftFile } from "./types.js";

// A private Toybox thread lives in its own store, outside the regular chat
// tables. Only the host supplies these bindings. A tool gets file and command
// operations in a single folder, never the machine or an alternate thread ID.
export interface MinecraftComputer {
  program?(source: string, play: PlayBatch): Promise<{ output: string; exitCode: number }>;
  execute(command: string, timeoutMs: number, maxOutputChars: number): Promise<Omit<SandboxCommandResult, "threadFiles">>;
  read(path: string, maxBytes: number): Promise<Buffer>;
  write(path: string, bytes: Buffer): Promise<void>;
}
export type WithMinecraftWorkspace = <T>(scope: {
  userId: number; threadId: string; signal: AbortSignal; session?: string;
}, operation: (computer: MinecraftComputer) => Promise<T>) => Promise<T>;

export const workspacePath = z.string().min(1).max(384).refine(path =>
  !/[\\\x00-\x1f\x7f]/.test(path) && path.split("/").every(part => !!part && part !== "." && part !== ".." && part.length <= 150),
"Use a relative file path inside the Minecraft workspace.");
export const scriptFile = z.strictObject({ path: workspacePath, sha256: z.string().regex(/^[a-f0-9]{64}$/) });
export const workspaceSchema = z.strictObject({
  importFile: z.strictObject({ id: z.uuid(), path: workspacePath }).optional(),
  command: z.string().trim().min(1).max(32_000).regex(/^[^\x00]+$/).optional(),
  timeoutSeconds: z.int().min(1).max(120).optional(),
  maxOutputChars: z.int().min(128).max(16_000).optional(),
  exportPath: workspacePath.optional(),
}).refine(a => a.command || a.importFile || a.exportPath, "Supply command, importFile or exportPath.");

function absolute(path: string) {
  return SANDBOX_WORKSPACE + "/" + workspacePath.parse(path);
}

async function reviewed(computer: MinecraftComputer, file: z.infer<typeof scriptFile>, limit: number) {
  const bytes = await computer.read(absolute(file.path), limit * 4);
  if (sha256Hex(bytes) !== file.sha256) throw new WebHttpError(409, "The script changed. Review it and check sha256sum again.");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new WebHttpError(400, "Use a UTF-8 script."); }
}

// The user's Minecraft thread, never a model-specified chat or workspace,
// selects the folder. Commands run as the cloud user inside the standard
// isolated runner. Only a scoped gameplay program gets a command channel.
export class MinecraftWorkspace {
  constructor(private store: MinecraftStore, private cloud?: WithMinecraftWorkspace) {}

  private async use<T>(bot: ConfiguredBot, signal: AbortSignal, run: (computer: MinecraftComputer) => Promise<T>) {
    if (!this.cloud) throw new WebHttpError(503, "Minecraft cloud workspace unavailable.");
    const { user, thread } = bot;
    return this.cloud({ userId: user, threadId: thread, session: bot.state.session, signal }, run);
  }

  async run(bot: ConfiguredBot, input: z.infer<typeof workspaceSchema>, signal: AbortSignal) {
    const { user, thread } = bot;
    const { importFile, command, timeoutSeconds, maxOutputChars, exportPath } = workspaceSchema.parse(input);
    const { output, bytes } = await this.use(bot, signal, async computer => {
      if (importFile) {
        const file = await this.store.file(user, thread, importFile.id);
        await computer.write(absolute(importFile.path), file.data);
      }
      const output = command ? await computer.execute(command, (timeoutSeconds ?? 30) * 1000, maxOutputChars ?? 4_000) : undefined;
      if (output && (output.timedOut || output.exitCode !== 0)) return { output };
      return { output, bytes: exportPath ? await computer.read(absolute(exportPath), maxMinecraftFile) : undefined };
    });
    const result = { imported: importFile?.path, ...output };
    if (!bytes || !exportPath) return result;
    const file = await this.store.saveFiles(user, [{ name: posix.basename(exportPath), data: bytes }], async (latest, files, log) => {
      signal.throwIfAborted();
      if (latest.thread !== thread || !latest.credential) throw new WebHttpError(409, "Minecraft account changed.");
      await log({ kind: "file", text: "Saved " + files[0].name, files });
      return files[0];
    });
    return { ...result, file };
  }

  async writeJson(bot: ConfiguredBot, path: string, data: unknown, signal: AbortSignal) {
    const bytes = Buffer.from(JSON.stringify(data));
    if (bytes.length > maxMinecraftFile) throw new WebHttpError(413, "Request a smaller area.");
    await this.use(bot, signal, computer => computer.write(absolute(path), bytes));
    return { path, size: bytes.length };
  }

  async program(bot: ConfiguredBot, source: string | z.infer<typeof scriptFile>, play: PlayBatch, signal: AbortSignal) {
    return this.use(bot, signal, async computer => {
      if (!computer.program) throw new WebHttpError(503, "Gameplay programs are unavailable.");
      const text = typeof source === "string" ? source : await reviewed(computer, source, maxProgramLength);
      const code = python.safeParse(text);
      if (!code.success) throw new WebHttpError(400, "Use a Python program of up to 32,000 characters.");
      return computer.program(code.data, play);
    });
  }

  async script(bot: ConfiguredBot, file: z.infer<typeof scriptFile>, signal: AbortSignal) {
    return this.use(bot, signal, computer => reviewed(computer, file, maxScriptLength));
  }

  async saveResult(bot: ConfiguredBot, path: string, value: unknown, signal: AbortSignal) {
    const plan = asRecord(value);
    if (!plan || !Array.isArray(plan.results)) return value;
    const { results, ...summary } = plan;
    try {
      await this.writeJson(bot, path, results, signal);
      // Keep evidence of partial work visible even when a large survey
      // goes straight to disk.
      const skipped = results.filter(row => row?.skipped && Array.isArray(row.pos));
      const build = results.find(row => row?.via === "baritone" && typeof row.matched === "number");
      return { ...summary, resultsPath: path, rows: results.length,
        ...(skipped.length && { skipped: skipped.length, skippedSamples: skipped.slice(0, 4) }),
        ...(build && { build }),
      };
    } catch {
      // The gameplay already ran. Never turn a failed file write into an
      // instruction to execute the same actions a second time.
      return { ...plan, saveError: "Could not save results. Use this reply. Do not repeat completed actions." };
    }
  }
}

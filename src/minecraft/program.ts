import { z } from "zod";
import { raceWithAbort } from "../files/cancel.js";
import { RUNNER, type Machine } from "../modal/client.js";
import { asRecord } from "../util/records.js";
import { WebHttpError } from "../web/auth.js";
import { maxScriptLength } from "./horizon.js";

export const programLimitMs = 300_000;
export const maxProgramLength = 32_000;
export const python = z.string().trim().min(1).max(maxProgramLength).regex(/^[^\0]+$/);
const batch = z.strictObject({ script: z.string().min(1).max(maxScriptLength), inspection: z.uuid().optional() });
export type PlayBatch = (request: z.infer<typeof batch>) => Promise<unknown>;

export type Program = (play: PlayBatch, signal: AbortSignal) => Promise<{ output: string; exitCode: number }>;

// Keep intermediate observations on the computer. On failure, preserve the
// completed prefix and the reason without sending an entire survey to the model.
export async function playProgram(program: Program, execute: PlayBatch, signal: AbortSignal) {
  let batches = 0, completed = 0;
  let failure: unknown;
  try {
    const result = await program(async request => {
      signal.throwIfAborted();
      if (batches >= 64) throw new WebHttpError(409, "Gameplay program stopped at the batch limit.");
      const response = asRecord(await execute(request));
      batches++;
      if (typeof response?.completed === "number") completed += response.completed;
      if (!response || response.error || response.cleanupError || !Array.isArray(response.results)) {
        const { failedLine, completed, error, cleanupError } = response ?? {};
        failure = { failedLine, completed, error, cleanupError };
        throw new WebHttpError(409, typeof error === "string" ? error : "Action failed. Check the world before continuing.");
      }
      return response;
    }, signal);
    signal.throwIfAborted();
    return { batches, completed, ...result, ...(result.exitCode && { error: "Python stopped. Check progress before retrying." }) };
  } catch (error) {
    signal.throwIfAborted();
    return { batches, completed, failure, error: error instanceof WebHttpError ? error.message :
      "Program or workspace sync failed. Check the console and world before retrying." };
  }
}

// Treat stdout as untrusted. Only a validated script and an optional menu
// receipt cross this pipe. Task, generation and player stay with the worker.
export async function runProgram(machine: Pick<Machine, "run" | "stream">, thread: string, folder: string, source: string, play: PlayBatch, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!machine.stream) throw new Error("Streaming execution unavailable");
  const token = crypto.randomUUID();
  const process = await machine.stream(["/usr/bin/unshare", "--net", "--", "/usr/bin/python3", "-I",
    "/usr/local/libexec/play.py", thread, folder, token], programLimitMs + 10_000);
  const writer = process.stdin.getWriter();
  const send = (v: unknown) => writer.write(Buffer.from(JSON.stringify(v) + "\n"));
  let output = "";
  const errors = new TextDecoder();
  const diagnostics = process.stderr.pipeTo(new WritableStream({
    write(chunk) { output = (output + errors.decode(chunk, { stream: true })).slice(-4000); },
  }));
  let closed = false;
  let pending: Promise<unknown> | undefined;
  async function serve() {
    signal.throwIfAborted();
    await send(source);
    let partial = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for await (const chunk of process.stdout) {
      partial += decoder.decode(chunk, { stream: true });
      let i;
      while ((i = partial.indexOf("\n")) >= 0) {
        if (closed) return;
        signal.throwIfAborted();
        if (i > 32_000) throw new Error("Oversized request");
        const request = batch.parse(JSON.parse(partial.slice(0, i)));
        partial = partial.slice(i + 1);
        pending = play(request);
        const result = await pending;
        pending = undefined;
        if (closed) return;
        await send(result);
      }
      if (partial.length > 32_000) throw new Error("Oversized request");
    }
    if (partial || decoder.decode()) throw new Error("Incomplete request");
  }
  const finished = Promise.all([process.wait(), diagnostics, serve()]);
  try {
    const [exitCode] = await raceWithAbort(finished, signal);
    return { output, exitCode };
  } catch (error) {
    // A failed stderr/wait stream must not release control while serve()
    // is still dispatching an action, or allow another buffered request.
    closed = true;
    await Promise.allSettled([pending, machine.run([...RUNNER, "cancel", token], 5000)]);
    if (error instanceof WebHttpError) throw error;
    throw new WebHttpError(409, "Program interrupted. Check the console and world before continuing.");
  } finally {
    void writer.close().catch(() => {});
  }
}

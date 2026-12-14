import { isAbortError, throwIfAborted } from "../files/cancel.js";

export interface SandboxStorage {
  readonly id: string;
  run(command: string, options: { timeoutMs: number; signal?: AbortSignal; user: string }):
    Promise<{ stdout: string; stderr: string; exitCode: number }>;
  writeFile(path: string, data: string | Buffer | Uint8Array, user: string, signal?: AbortSignal, timeoutMs?: number): Promise<void>;
  readText(path: string, user: string, signal?: AbortSignal): Promise<string>;
  fileExists(path: string, user: string, signal?: AbortSignal): Promise<boolean>;
  removeFile(path: string, user: string, signal?: AbortSignal): Promise<void>;
}

export async function runControl(
  sandbox: SandboxStorage, command: string, timeoutMs: number, signal?: AbortSignal,
): Promise<void> {
  await runCommandResult(sandbox, command, timeoutMs, signal, "root");
}

export async function runCommandResult(
  sandbox: SandboxStorage, command: string, timeoutMs: number, signal?: AbortSignal, user = "root",
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const result = await sandbox.run(command, { timeoutMs, signal, user });
    if (result.exitCode !== 0) throw new Error(result.stderr || `sandbox command failed with exit code ${result.exitCode}`);
    return result;
  } catch (error) {
    throwIfAborted(signal);
    if (isAbortError(error)) throw error;
    const record = error && typeof error === "object" ? error as Record<string, unknown> : {};
    throw new Error(String(record.error ?? record.message ?? error));
  }
}

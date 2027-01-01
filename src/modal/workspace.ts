import { CodexRpc } from "../codex/rpc.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ChatWorkspace } from "../db/repos/modalWorkspaces.js";
import { raceWithAbort, throwIfAborted } from "../files/cancel.js";
import { FileTooLargeError } from "../files/limits.js";
import { sha256Hex } from "../files/hash.js";
import { SANDBOX_FILE_SOURCES, SANDBOX_TELEGRAM_FILES, sandboxWorkspaceFile } from "../sandbox/paths.js";
import type { SandboxStorage } from "../sandbox/storage.js";
import type {
  SandboxCommandRequest, SandboxCommandResult, SandboxFileReadRequest, SandboxFileReadResult,
  SandboxFileWriteRequest, SandboxSourceFileReadRequest, SandboxStagedFile, SandboxThreadFileSyncResult,
} from "../sandbox/types.js";
import { checked, RUNNER, type Machine } from "./client.js";

const text = (base64: string, limit: number) => {
  const bytes = Buffer.from(base64, "base64");
  const decoded = bytes.toString("utf8");
  return { value: decoded.slice(0, limit), truncated: decoded.length > limit || bytes.length >= limit * 4 + 4 };
};

export class ModalWorkspace implements SandboxStorage {
  constructor(
    readonly machine: Machine, private readonly row: ChatWorkspace,
    private readonly requestMs: number, private readonly transferMs: number,
  ) {}

  get id() { return this.row.workspace_id; }

  private argv(operation: string, ...args: string[]) {
    return [...RUNNER, operation, this.row.thread_id, this.id, ...args];
  }

  async initialize() {
    checked(await this.machine.run(this.argv("initialize"), this.requestMs));
  }

  async codex(family: string, timeoutMs: number) {
    if (!this.machine.stream) throw new Error("Modal streaming exec is unavailable.");
    const token = randomUUID();
    const proc = await this.machine.stream(this.argv("codex", family, token), timeoutMs);
    return new CodexRpc({
      stdin: proc.stdin, stdout: proc.stdout, stderr: proc.stderr, wait: () => proc.wait(),
      kill: async () => { checked(await this.machine.run([...RUNNER, "cancel", token], this.requestMs)); },
    });
  }

  async execute(
    request: SandboxCommandRequest, timeoutMs: number, threadFiles: SandboxThreadFileSyncResult, offline = false,
  ): Promise<SandboxCommandResult> {
    const { signal, maxOutputChars: limit } = request;
    throwIfAborted(signal);
    const token = randomUUID();
    const args = this.argv("command", token, String(timeoutMs), String(limit), request.workingDir,
      JSON.stringify(request.env), request.stdin ? "1" : "0", request.command, ...request.args);
    // A Minecraft script needs local computation only. Create the network
    // namespace before the standard runner drops privileges. Fail closed.
    if (offline) args.unshift("/usr/bin/unshare", "--net", "--");
    // Cancellation targets this command's PID namespace. Killing a shared VM
    // here would also cancel unrelated turns in the user's other chats.
    const cancel = () => {
      void this.machine.run([...RUNNER, "cancel", token], this.requestMs).catch(() => undefined);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const response = await this.machine.run(args, timeoutMs + 15_000, request.stdin ? Buffer.from(request.stdin) : undefined);
      throwIfAborted(signal);
      const result = JSON.parse(checked(response).toString()) as {
        exitCode: number | null; timedOut: boolean; stdout: string; stderr: string;
      };
      const stdout = text(result.stdout, limit);
      const stderr = text(result.stderr, limit);
      return {
        stdout: stdout.value, stderr: stderr.value, stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated, exitCode: result.exitCode, timedOut: result.timedOut, threadFiles,
        ...(result.timedOut ? { error: "Sandbox command timed out" } : {}),
      };
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  async read(request: SandboxFileReadRequest): Promise<SandboxFileReadResult> {
    const file = sandboxWorkspaceFile(request.virtualPath);
    const response = await this.machine.run(this.argv("read-workspace", file, String(request.maxBytes)), this.transferMs);
    throwIfAborted(request.signal);
    if (response.exitCode !== 0 && response.stderr.includes("File is larger than the allowed limit")) {
      throw new FileTooLargeError("File is larger than the allowed limit");
    }
    const bytes = checked(response);
    const canonicalPath = JSON.parse(response.stderr) as string;
    if (bytes.length > request.maxBytes || sandboxWorkspaceFile(canonicalPath) !== canonicalPath) {
      throw new Error("Invalid Modal workspace file");
    }
    const contentSha256 = sha256Hex(bytes);
    const preserve = typeof request.preserveSource === "function" ? request.preserveSource(contentSha256) : request.preserveSource;
    if (preserve) {
      checked(await this.machine.run(this.argv("snapshot", String(bytes.length), contentSha256), this.transferMs, bytes));
    }
    return {
      sandboxId: this.id, canonicalPath, contentSha256, bytes, size: bytes.length,
      sourceCanonicalPath: preserve ? path.posix.join(SANDBOX_FILE_SOURCES, contentSha256) : null,
    };
  }

  // The App Server can read its own session files. Never give it a writable
  // path that could be replaced with a symlink after the approval check.
  async stageWorkspaceFile(request: SandboxFileReadRequest): Promise<SandboxStagedFile> {
    const { bytes, size, contentSha256 } = await this.read(request);
    const suffix = request.virtualPath.match(/\.[a-z0-9]{1,16}$/i)?.[0] ?? "";
    const file = SANDBOX_TELEGRAM_FILES + "/.tool-" + randomUUID() + suffix;
    const dispose = () => this.removeFile(file, "root");
    try {
      await this.writeFile(file, bytes, "root", request.signal, this.transferMs);
      checked(await this.control(["chmod", "0444", "--", file], request.signal));
      // Read only this sealed copy. The workspace original may have changed or
      // disappeared by the time view_image finishes.
      const read = async (maxBytes: number, signal: AbortSignal) => {
        if (size > maxBytes) throw new FileTooLargeError();
        // A preview must not hold up a stopped turn or wait for the full transfer timeout.
        const timeoutMs = Math.min(this.transferMs, 5_000);
        const active = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        const download = this.control(["head", "-c", String(size + 1), "--", file], active, timeoutMs);
        const copy = checked(await raceWithAbort(download, active));
        if (copy.length !== size || sha256Hex(copy) !== contentSha256) throw new Error("Staged file failed verification");
        return copy;
      };
      return { path: file, read, dispose };
    } catch (error) {
      await dispose().catch(() => undefined);
      throw error;
    }
  }

  async write(request: SandboxFileWriteRequest) {
    const file = sandboxWorkspaceFile(request.virtualPath);
    const data = request.bytes;
    checked(await this.machine.run(this.argv("write-workspace", file, String(data.length), sha256Hex(data)), this.transferMs, data));
  }

  async readSource(request: SandboxSourceFileReadRequest) {
    const digest = path.posix.basename(request.canonicalPath);
    if (!/^[a-f0-9]{64}$/.test(digest) || request.canonicalPath !== path.posix.join(SANDBOX_FILE_SOURCES, digest)) {
      throw new Error("Invalid Modal snapshot path");
    }
    const bytes = checked(await this.machine.run(this.argv("source", digest, String(request.maxBytes)), this.transferMs));
    if (bytes.length > request.maxBytes || sha256Hex(bytes) !== digest) throw new Error("Modal file snapshot failed verification");
    return bytes;
  }

  // Trusted attachment reconciliation runs in a separate mount namespace.
  // Only sealed inputs, immutable snapshots and the staging directory exist there.
  private async control(args: string[], signal?: AbortSignal, timeoutMs = this.requestMs, bytes?: Uint8Array) {
    throwIfAborted(signal);
    const result = await this.machine.run(this.argv("control", ...args), timeoutMs, bytes);
    throwIfAborted(signal);
    return result;
  }

  async run(command: string, options: { timeoutMs: number; signal?: AbortSignal; user: string }) {
    if (options.user !== "root") throw new Error("Expected an internal control operation");
    const result = await this.control(["bash", "-ec", command], options.signal, options.timeoutMs);
    return { ...result, stdout: checked(result).toString() };
  }

  async writeFile(file: string, data: string | Uint8Array, _user: string, signal?: AbortSignal, timeoutMs?: number) {
    const bytes = Buffer.from(data);
    const script = 'umask 077; cat > "$1"; test "$(sha256sum < "$1" | cut -d" " -f1)" = "$2"';
    checked(await this.control(["bash", "-ec", script, "stage", file, sha256Hex(bytes)], signal, timeoutMs, bytes));
  }

  async readText(file: string, _user: string, signal?: AbortSignal) {
    return checked(await this.control(["cat", "--", file], signal)).toString();
  }

  async fileExists(file: string, _user: string, signal?: AbortSignal) {
    return (await this.control(["test", "-f", file], signal)).exitCode === 0;
  }

  async removeFile(file: string, _user: string, signal?: AbortSignal) {
    checked(await this.control(["rm", "-f", "--", file], signal));
  }
}

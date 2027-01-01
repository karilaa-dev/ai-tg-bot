import { setTimeout as delay } from "node:timers/promises";
import { SandboxStartupError } from "../application/errors.js";
import type { ChatWorkspace, WorkspaceScope } from "../db/repos/modalWorkspaces.js";
import { raceWithAbort, throwIfAborted } from "../files/cancel.js";
import { SandboxConsentRequired, type FileReadPolicy } from "../files/source.js";
import { beginVmOperation } from "../codex/usage.js";
import type { CodexRpc } from "../codex/rpc.js";
import { fileMaterializer, type RuntimeInput } from "../sandbox/files.js";
import { SANDBOX_TELEGRAM_FILES, SANDBOX_WORKSPACE } from "../sandbox/paths.js";
import { requestedFileSyncResult, syncThreadFiles, type ThreadFileSync } from "../sandbox/telegramFileMaterializer.js";
import type {
  CommandRuntime, MinecraftFolder, WithMinecraftWorkspace, SandboxActivityLease, SandboxCommandRequest, SandboxFileMaterializeRequest, SandboxFileReadRequest,
  SandboxFileWriteRequest, SandboxSourceFileReadRequest, SandboxThreadFile, SandboxThreadFileSyncResult,
} from "../sandbox/types.js";
import {
  checked, IDLE_MS, MAX_LIFETIME_MS, ModalProvider, sandboxGoneAtExecStart, syncVolume,
  TemporaryAcquisitionError, type Machine, type Provider,
} from "./client.js";
import { ModalWorkspace } from "./workspace.js";

const MAX_COMMAND_MS = 45 * 60_000;
const ROTATION_GUARD_MS = 5 * 60_000;
const emptyFiles = (): SandboxThreadFileSyncResult => ({ directory: SANDBOX_TELEGRAM_FILES, available: 0, files: [] });

type Scope = { userId: number; threadId: string; signal?: AbortSignal; retryStartup?: boolean };
class ExpiredDuringSetupError extends Error {}
type Lease = { threadId: string; used: boolean };
interface UserState {
  lifecycle: Promise<void>;
  machine?: Machine;
  retrievalOnly?: Machine;
  active: Set<Promise<void>>;
  leases: Set<Lease>;
  queues: Map<string, Promise<void>>;
  files: Map<string, { threadFilesSync?: ThreadFileSync }>;
  heartbeat?: NodeJS.Timeout;
  forget?: NodeJS.Timeout;
}

function locked<T>(state: UserState, action: () => Promise<T>): Promise<T> {
  const result = state.lifecycle.then(action);
  state.lifecycle = result.then(() => undefined, () => undefined);
  return result;
}

function busy(state: UserState) {
  return state.active.size > 0 || [...state.leases].some(lease => lease.used);
}

export class ModalRuntime implements CommandRuntime {
  private readonly users = new Map<number, UserState>();
  private readonly provider: Provider;
  private readonly materializer: ReturnType<typeof fileMaterializer>;
  private readonly shutdown = new AbortController();
  private get closing() { return this.shutdown.signal.aborted; }

  constructor(private readonly input: RuntimeInput & { provider?: Provider }) {
    this.provider = input.provider ?? new ModalProvider(input.config, input.repos.modalWorkspaces);
    this.materializer = fileMaterializer(input);
  }

  private state(userId: number) {
    if (this.closing) throw new Error("Modal runtime is shutting down.");
    let state = this.users.get(userId);
    if (!state) {
      state = { lifecycle: Promise.resolve(), active: new Set(), leases: new Set(), queues: new Map(), files: new Map() };
      this.users.set(userId, state);
    }
    clearTimeout(state.forget);
    return state;
  }

  // Conditional tools can hold a lease without
  // touching a file. Only a lease actually used for VM work can renew it.
  acquireActivityLease(userId: number, threadId: string): SandboxActivityLease {
    const state = this.state(userId);
    const lease = { threadId, used: false };
    state.leases.add(lease);
    return { release: async () => {
      if (!state.leases.delete(lease) || this.closing) return;
      if (lease.used && !busy(state)) {
        await locked(state, async () => {
          if (state.machine && !busy(state)) await this.pulse(state.machine);
        });
      }
      this.scheduleCleanup(userId, state);
    } };
  }

  private async pulse(machine: Machine) {
    try { checked(await machine.run(["true"], this.input.config.MODAL_REQUEST_TIMEOUT_MS)); }
    catch (error) { this.input.logger?.warn("Modal activity renewal failed", { id: machine.id, error: String(error) }); }
  }

  private scheduleCleanup(userId: number, state: UserState) {
    if (busy(state)) return;
    clearInterval(state.heartbeat);
    state.heartbeat = undefined;
    if (this.closing || state.leases.size || state.queues.size) return;
    clearTimeout(state.forget);
    const forget = () => {
      if (state.queues.size || state.leases.size || busy(state)) return;
      state.machine?.detach();
      this.users.delete(userId);
    };
    // Modal's idle timer terminates the VM, including if the bot crashes.
    // Drop only our local handle so a successor worker can safely reconnect.
    if (!state.machine) forget();
    else {
      state.forget = setTimeout(forget, IDLE_MS);
      state.forget.unref?.();
    }
  }

  private async workspace(scope: WorkspaceScope, source?: SandboxSourceFileReadRequest) {
    const { repos, config } = this.input;
    const { userId, threadId, deploymentId } = scope;
    const [thread, workspace] = await Promise.all([
      repos.threads.get(threadId), repos.modalWorkspaces.get(scope),
    ]);
    if (thread?.user_id !== userId) throw new Error("Sandbox thread does not belong to this user.");
    if (source && (!workspace?.verified_at || source.sandboxId !== workspace.workspace_id)) {
      throw new Error("Modal file source does not belong to this workspace.");
    }
    if (workspace) return workspace;
    await repos.modalWorkspaces.reserveVolume(deploymentId, userId, config.MODAL_APP_NAME);
    return repos.modalWorkspaces.reserve(scope);
  }

  private acquire(state: UserState, scope: Scope, requiredMs: number, policy?: FileReadPolicy) {
    return locked(state, async () => {
      const allowStart = policy?.allowSandboxStart !== false;
      throwIfAborted(scope.signal);
      let machine = state.machine;
      let created = false;
      if (machine && !await machine.running()) {
        machine.detach();
        state.machine = machine = undefined;
      }
      if (machine && Date.now() + requiredMs >= machine.startedAt + MAX_LIFETIME_MS) {
        if (!allowStart) throw new SandboxConsentRequired();
        // An active app-server can itself call a tool which needs acquire().
        // Never wait for it under the lifecycle lock or terminate its VM.
        if (state.active.size) throw new Error("Insufficient Modal VM lifetime while operations are active.");
        throwIfAborted(scope.signal);
        await syncVolume(machine);
        await machine.stop();
        state.machine = machine = undefined;
      }
      if (!machine) {
        const start = Date.now();
        const opened = await this.provider.connect(scope.userId, allowStart, requiredMs);
        created = opened.created;
        state.machine = machine = opened.machine;
        state.retrievalOnly = opened.created && policy?.stopAfterRead ? machine : undefined;
        state.files.clear();
        this.input.logger?.info("Modal VM acquired", {
          userId: scope.userId, sandboxId: machine.id, created: opened.created, elapsedMs: Date.now() - start,
        });
      }
      // A command can adopt a VM that was created solely for a browser
      // download. The earlier download must then leave its idle timer alone.
      if (!policy?.stopAfterRead) {
        state.retrievalOnly = undefined;
        for (const lease of state.leases) if (lease.threadId === scope.threadId) lease.used = true;
      }
      if (!state.heartbeat) {
        state.heartbeat = setInterval(() => {
          if (!this.closing && state.machine && busy(state)) void this.pulse(state.machine);
        }, IDLE_MS / 3);
        state.heartbeat.unref?.();
      }
      let finish!: () => void;
      const active = new Promise<void>(resolve => { finish = resolve; });
      state.active.add(active);
      // Exclude queueing, provisioning and the shared VM's idle lifetime.
      const finishUsage = beginVmOperation(created);
      return { machine, release: async () => {
        finishUsage?.();
        state.active.delete(active);
        finish();
        if (state.retrievalOnly === machine && !busy(state)) {
          await locked(state, async () => {
            if (state.machine !== machine || state.retrievalOnly !== machine || busy(state)) return;
            await machine.stop();
            state.retrievalOnly = undefined;
            state.machine = undefined;
          });
        }
      } };
    });
  }

  private enqueue<T>(
    request: Scope,
    files: SandboxThreadFile[],
    operation: ((workspace: ModalWorkspace, synced: SandboxThreadFileSyncResult) => Promise<T>)
      | { family: string; run: (rpc: CodexRpc) => Promise<T> },
    options: { durationMs?: number; source?: SandboxSourceFileReadRequest; writes?: boolean;
      minecraft?: (deployment: string) => Promise<MinecraftFolder> } = {},
  ): Promise<T> {
    const { userId, threadId, signal } = request;
    const { config, repos } = this.input;
    const state = this.state(userId);
    const scope = { userId, threadId, deploymentId: config.SANDBOX_DEPLOYMENT_ID };
    const streaming = typeof operation !== "function";
    const previous = state.queues.get(threadId) ?? Promise.resolve();
    // Hold the VM until the process exits and commits its rollout. Release
    // the workspace queue after setup so tools can use the same workspace.
    let ready!: () => void;
    const setup = new Promise<void>(resolve => { ready = resolve; });
    const result = previous.then(async () => {
      throwIfAborted(signal);
      const folder = await options.minecraft?.(scope.deploymentId);
      const row: ChatWorkspace = folder ? {
        user_id: userId, thread_id: threadId, deployment_id: scope.deploymentId,
        workspace_id: folder.id, verified_at: folder.ready ? 1 : null,
      } : await this.workspace(scope, options.source);
      const batches = Math.ceil(files.length / config.TELEGRAM_FILE_RESTORE_CONCURRENCY);
      const requiredMs = Math.min(MAX_LIFETIME_MS / 2, ROTATION_GUARD_MS
        + (options.durationMs ?? config.TELEGRAM_FILE_RESTORE_TIMEOUT_MS) + batches * config.TELEGRAM_FILE_RESTORE_TIMEOUT_MS);
      let initialized = row.verified_at !== null;
      const open = async () => {
        const { machine, release } = await this.acquire(state, request, requiredMs, options.source?.policy);
        const workspace = new ModalWorkspace(machine, row, config.MODAL_REQUEST_TIMEOUT_MS, config.TELEGRAM_FILE_RESTORE_TIMEOUT_MS);
        try {
          throwIfAborted(signal);
          if (!initialized) {
            // A new chat may inherit a VM that expired while idle in another chat.
            await workspace.initialize().catch(async error => {
              if (!streaming || !sandboxGoneAtExecStart(error)) throw error;
              await this.forgetExpiredMachine(state, machine);
              throw new ExpiredDuringSetupError("Sandbox expired before workspace setup.", { cause: error });
            });
            await syncVolume(machine);
            if (folder) await folder.initialized();
            else await repos.modalWorkspaces.initialized(row);
            initialized = true;
          }
          return { workspace, release };
        } catch (error) {
          await release();
          throw error;
        }
      };
      if (streaming) {
        const { rpc, machine, release } = await this.launchCodex(state, request, operation.family, open);
        ready();
        try {
          return await operation.run(rpc);
        } finally {
          try { await syncVolume(machine); }
          finally { await release(); }
        }
      }
      const { workspace, release } = await open();
      try {
        const cache = state.files.get(threadId) ?? {};
        state.files.set(threadId, cache);
        const synced = files.length
          ? await syncThreadFiles(this.materializer, cache, scope, workspace, files, signal)
          : emptyFiles();
        throwIfAborted(signal);
        return await operation(workspace, synced);
      } finally {
        // Persist partial progress even on timeout or cancellation. Never retry
        // a command after an ambiguous response or a failed commit.
        try { if (options.writes || files.length) await syncVolume(workspace.machine); }
        finally { await release(); }
      }
    });
    const completed = result.then(() => undefined, () => undefined);
    const tail = streaming ? Promise.race([completed, setup]) : completed;
    state.queues.set(threadId, tail);
    void tail.then(() => {
      if (state.queues.get(threadId) === tail) state.queues.delete(threadId);
      this.scheduleCleanup(userId, state);
    });
    if (streaming) {
      void completed.then(() => this.scheduleCleanup(userId, state));
      return result;
    }
    return raceWithAbort(result, signal);
  }

  private forgetExpiredMachine(state: UserState, machine: Machine) {
    return locked(state, async () => {
      if (state.machine !== machine) return;
      machine.detach();
      state.machine = undefined;
    });
  }

  private async launchCodex(
    state: UserState, scope: Scope, family: string,
    open: () => Promise<{ workspace: ModalWorkspace; release: () => Promise<void> }>,
  ) {
    // Keep the same queued turn until Modal accepts the launch. A workspace
    // has no model input until the caller invokes operation.run outside this loop.
    const signal = scope.signal ? AbortSignal.any([scope.signal, this.shutdown.signal]) : this.shutdown.signal;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      if (attempt) {
        // Replace the first expired handle immediately. Give a retiring VM
        // time to release its name on subsequent attempts, outside the lock.
        if (attempt > 1 && !scope.retryStartup) throw new SandboxStartupError("Replacement sandbox expired before Codex launch.");
        const retryMs = attempt === 1 ? 0 : Math.min(30_000, 500 * 2 ** (attempt - 2));
        this.input.logger?.warn("Reconnecting before Codex launch", { threadId: scope.threadId, attempt, retryMs });
        if (retryMs) await delay(retryMs, undefined, { signal });
      }
      let opened;
      try { opened = await open(); }
      catch (error) {
        signal.throwIfAborted();
        if (error instanceof ExpiredDuringSetupError || (scope.retryStartup && error instanceof TemporaryAcquisitionError)) continue;
        if (attempt) throw new SandboxStartupError("Failed to reconnect to the workspace.", { cause: error });
        throw error;
      }
      const { workspace, release } = opened;
      const { machine } = workspace;
      try {
        signal.throwIfAborted();
        const remaining = machine.startedAt + MAX_LIFETIME_MS - Date.now() - ROTATION_GUARD_MS;
        const rpc = await workspace.codex(family, remaining);
        return { rpc, machine, release };
      } catch (error) {
        await release();
        // Only an explicit rejection is safe. A transport error here could
        // mean that a process already started.
        if (!sandboxGoneAtExecStart(error)) throw error;
        await this.forgetExpiredMachine(state, machine);
      }
    }
  }

  async withCodex<T>(scope: Scope, operation: (rpc: CodexRpc) => Promise<T>): Promise<T> {
    const thread = await this.input.repos.threads.get(scope.threadId);
    if (thread?.user_id !== scope.userId) throw new Error("Invalid Codex workspace owner.");
    // A paginated fork needs the ancestor rollouts. The workspace itself
    // (including all generated files) is still private to the selected chat.
    const [root] = await this.input.repos.threads.chain(thread);
    const run = async (rpc: CodexRpc) => {
      try {
        await rpc.initialize(scope.signal).catch(error => {
          scope.signal?.throwIfAborted();
          throw new SandboxStartupError("Codex app-server failed to initialize.", { cause: error });
        });
        // Codex can fall back to the parent procfs when a nested mount is
        // unavailable. Require a private view or both masks before login.
        const probe = await rpc.request("command/exec", {
          cwd: SANDBOX_WORKSPACE, permissionProfile: "chat",
          command: ["/bin/sh", "-c", "test /proc/1/ns/pid -ef /proc/self/ns/pid || { test ! -e /proc/1/comm && test ! -e /proc/2/comm; }"],
        }, scope.signal);
        if (probe.exitCode !== 0) throw new Error("Codex could not verify private process isolation.");
        return await operation(rpc);
      } finally {
        // Process teardown is best effort. The enclosing workspace operation
        // still commits the volume and propagates any commit failure.
        await rpc.close().catch(error => this.input.logger?.warn("Codex process cleanup failed", {
          threadId: scope.threadId, error: String(error),
        }));
      }
    };
    return this.enqueue(scope, [], { family: root.id, run }, { durationMs: MAX_COMMAND_MS });
  }

  // Share lifecycle, volume commits, the per-folder queue and the exact
  // same per-chat mount isolation. No regular attachments, device routing,
  // Codex home, game session or host environment are visible to this process.
  readonly withMinecraftWorkspace: WithMinecraftWorkspace = (scope, operation) => {
    const { userId, threadId, signal } = scope;
    const owner = { userId, threadId, signal };
    return this.enqueue(owner, [], (workspace, files) => operation({
      async execute(command, timeoutMs, maxOutputChars) {
        const { threadFiles: _, ...result } = await workspace.execute({
          ...owner, command: "/bin/bash", args: ["--noprofile", "--norc", "-c", command],
          workingDir: SANDBOX_WORKSPACE, env: {}, stdin: "", timeoutMs, maxOutputChars,
        }, timeoutMs, files, true);
        return result;
      },
      async read(virtualPath, maxBytes) {
        return (await workspace.read({ ...owner, virtualPath, maxBytes })).bytes;
      },
      write: (virtualPath, bytes) => workspace.write({ ...owner, virtualPath, bytes }),
    }), { minecraft: scope.bind, durationMs: 120_000, writes: true });
  };

  execute(request: SandboxCommandRequest) {
    const durationMs = Math.min(MAX_COMMAND_MS, request.timeoutMs);
    return this.enqueue(request, request.threadFiles ?? [],
      (workspace, files) => workspace.execute(request, durationMs, files), { durationMs, writes: true });
  }

  materializeFiles(request: SandboxFileMaterializeRequest) {
    if (!request.files.length) return Promise.resolve(emptyFiles());
    return this.enqueue(request, request.files, async (_, files) => requestedFileSyncResult(files, request.files));
  }

  stageWorkspaceFile(request: SandboxFileReadRequest) {
    return this.enqueue(request, [], workspace => workspace.stageWorkspaceFile(request));
  }

  readWorkspaceFile(request: SandboxFileReadRequest) {
    return this.enqueue(request, request.threadFiles ?? [], workspace => workspace.read(request), { writes: !!request.preserveSource });
  }

  writeWorkspaceFile(request: SandboxFileWriteRequest) {
    return this.enqueue(request, [], workspace => workspace.write(request), { writes: true });
  }

  readSourceFile(request: SandboxSourceFileReadRequest) {
    if (request.policy?.excludeSandbox) return Promise.reject(new SandboxConsentRequired());
    return this.enqueue(request, [], workspace => workspace.readSource(request), { source: request });
  }

  async dispose() {
    this.shutdown.abort(new Error("Modal runtime is shutting down."));
    for (const state of this.users.values()) {
      await Promise.all(state.queues.values());
      await state.lifecycle;
      await Promise.all(state.active);
      clearInterval(state.heartbeat);
      clearTimeout(state.forget);
      state.machine?.detach();
    }
    this.users.clear();
    this.provider.close();
  }
}

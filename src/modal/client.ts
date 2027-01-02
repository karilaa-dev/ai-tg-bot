import {
  AlreadyExistsError, InternalFailure, ModalClient, NotFoundError, ResourceExhaustedError, TimeoutError,
  type Sandbox, type SandboxCreateParams,
} from "modal";
import type { AppConfig } from "../config.js";
import type { ModalWorkspacesRepo, UserVolume } from "../db/repos/modalWorkspaces.js";
import { SandboxConsentRequired } from "../files/source.js";
import { MODAL_REQUESTS } from "./resources.js";

export const IDLE_MS = 180_000;
export const MAX_LIFETIME_MS = 24 * 60 * 60_000;
export const RUNNER = ["/usr/bin/python3", "-I", "/usr/local/libexec/workspace.py"];
const MACHINE_SETTINGS = {
  runtime: "vm",
  ...MODAL_REQUESTS,
  timeoutMs: MAX_LIFETIME_MS, idleTimeoutMs: IDLE_MS,
  blockNetwork: false, includeOidcIdentityToken: false, workdir: "/",
} satisfies SandboxCreateParams;

export interface RemoteResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

export interface Machine {
  id: string;
  startedAt: number;
  run(argv: string[], timeoutMs: number, input?: Uint8Array): Promise<RemoteResult>;
  stream?(argv: string[], timeoutMs: number): Promise<Omit<import("../codex/rpc.js").StdioProcess, "kill">>;
  running(): Promise<boolean>;
  stop(): Promise<void>;
  detach(): void;
}

export interface Provider {
  connect(userId: number, allowStart: boolean, requiredMs: number): Promise<{ machine: Machine; created: boolean }>;
  close(): void;
}

export function checked(result: RemoteResult): Buffer {
  if (result.exitCode !== 0) throw new Error(result.stderr.trim().slice(-1600) || `Modal command exited with ${result.exitCode}`);
  return result.stdout;
}

// The command router can lose a sandbox after a successful poll. The SDK
// propagates the gRPC ClientError here, reserving NotFoundError for lookups.
export function sandboxGoneAtExecStart(error: unknown): boolean {
  return error instanceof Error && "path" in error && "code" in error
    && error.path === "/modal.task_command_router.TaskCommandRouter/TaskExecStart"
    && error.code === 5 // gRPC NOT_FOUND
    && error.message.includes("Sandbox has already shut down");
}

export class TemporaryAcquisitionError extends Error {}

function temporaryConnectionFailure(error: unknown): boolean {
  if (error instanceof AlreadyExistsError || error instanceof TimeoutError
    || error instanceof ResourceExhaustedError || error instanceof InternalFailure) return true;
  if (!(error instanceof Error) || !("code" in error)) return false;
  if (typeof error.code === "string") return ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED"].includes(error.code);
  // gRPC deadline exceeded, resource exhausted, aborted, internal, unavailable.
  return error.name === "ClientError" && typeof error.code === "number" && [4, 8, 10, 13, 14].includes(error.code);
}

// Only mark named resource lookups and provisioning. connect() also runs
// sync and terminate, whose outcomes are unknown after a transport error.
function acquisitionFailure(error: unknown): never {
  if (temporaryConnectionFailure(error)) {
    throw new TemporaryAcquisitionError("Temporary Modal connection failure.", { cause: error });
  }
  throw error;
}

export async function syncVolume(machine: Machine, mount = "/workspace"): Promise<void> {
  // Volumes v2 support explicit commit through sync on the mountpoint.
  checked(await machine.run(["sync", mount], 120_000));
}

export class SdkMachine implements Machine {
  private detached = false;

  constructor(private readonly sandbox: Sandbox, readonly startedAt: number) {}
  get id() { return this.sandbox.sandboxId; }

  async run(argv: string[], timeoutMs: number, input?: Uint8Array): Promise<RemoteResult> {
    const proc = await this.sandbox.exec(argv, { mode: "binary", timeoutMs: Math.ceil(timeoutMs / 1000) * 1000 });
    async function send(input: Uint8Array) {
      const writer = proc.stdin.getWriter();
      const step = 1024 * 1024;
      try {
        for (let i = 0; i < input.length; i += step) await writer.write(input.subarray(i, i + step));
        await writer.close();
      } catch (error) {
        await proc.closeStdin().catch(() => {});
        throw error;
      } finally {
        writer.releaseLock();
      }
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      proc.stdout.readBytes(), proc.stderr.readText(), proc.wait(), input !== undefined ? send(input) : undefined,
    ]);
    return { stdout: Buffer.from(stdout), stderr, exitCode };
  }

  async stream(argv: string[], timeoutMs: number) {
    return this.sandbox.exec(argv, { mode: "binary", timeoutMs: Math.ceil(timeoutMs / 1000) * 1000 });
  }

  async running() {
    // The runtime can still hold this handle after stop(). The SDK rejects
    // all subsequent polling, so let the caller look up the named VM again.
    if (this.detached) return false;
    try { return await this.sandbox.poll() === null; }
    catch (error) { if (error instanceof NotFoundError) return false; throw error; }
  }

  async stop() {
    if (this.detached) return;
    try { await this.sandbox.terminate({ wait: true }); }
    catch (error) { if (!(error instanceof NotFoundError)) throw error; }
    finally { this.detach(); }
  }

  detach() {
    if (this.detached) return;
    this.detached = true;
    this.sandbox.detach();
  }
}

export function createModalClient(config: AppConfig) {
  return new ModalClient({
    tokenId: config.MODAL_TOKEN_ID, tokenSecret: config.MODAL_TOKEN_SECRET,
    environment: config.MODAL_ENVIRONMENT, timeoutMs: config.MODAL_REQUEST_TIMEOUT_MS,
  });
}

export class ModalProvider implements Provider {
  constructor(
    private readonly config: AppConfig,
    private readonly workspaces: ModalWorkspacesRepo,
    private readonly client = createModalClient(config),
  ) {}

  private async checkDestination() {
    return Promise.all([
      this.client.apps.fromName(this.config.MODAL_APP_NAME), this.client.images.fromId(this.config.MODAL_IMAGE_ID),
    ]);
  }

  async volume(userId: number, create: boolean) {
    const { SANDBOX_DEPLOYMENT_ID: deployment, MODAL_APP_NAME: app } = this.config;
    const row = create
      ? await this.workspaces.reserveVolume(deployment, userId, app)
      : await this.workspaces.getVolume(deployment, userId);
    if (!row?.volume_id && !create) throw new SandboxConsentRequired();
    if (!row || row.app_name !== app) throw new Error("Unexpected Modal app.");
    const volume = await this.client.volumes.fromName(row.volume_name, {
      createIfMissing: row.volume_id === null && create, version: 2,
    }).catch(acquisitionFailure);
    await this.workspaces.bindVolume(row, volume.volumeId);
    return { row, volume };
  }

  private async lookup(row: UserVolume) {
    try { return await this.client.sandboxes.fromName(row.app_name, row.volume_name); }
    catch (error) { if (error instanceof NotFoundError) return undefined; throw error; }
  }

  async connect(userId: number, allowStart: boolean, requiredMs: number) {
    const { MODAL_IMAGE_ID: imageId, MODAL_CPU_LIMIT: cpuLimit, MODAL_MEMORY_LIMIT_MIB: memoryLimitMiB } = this.config;
    // A worker restart can leave a named VM alive with the same image and older limits.
    const { cpu, memoryMiB } = MODAL_REQUESTS;
    const resourceTag = `${cpu * 1000}m-${cpuLimit * 1000}m-${memoryMiB}Mi-${memoryLimitMiB}Mi`;
    const { row, volume } = await this.volume(userId, allowStart);
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await this.lookup(row).catch(acquisitionFailure);
      if (existing) {
        let tags;
        try { tags = await existing.getTags(); }
        catch (error) {
          existing.detach();
          // The idle timer can fire between the name lookup and the tag read.
          if (error instanceof NotFoundError || (error instanceof Error && error.name === "ClientError"
            && "code" in error && error.code === 5)) continue;
          acquisitionFailure(error);
        }
        const startedAt = Number(tags.started);
        if (tags.volume !== volume.volumeId || !Number.isSafeInteger(startedAt) || startedAt <= 0) {
          existing.detach();
          throw new Error("Running Modal VM does not match the expected volume or creation time.");
        }
        const machine = new SdkMachine(existing, startedAt);
        if (tags.image === imageId && tags.resources === resourceTag
          && startedAt + MAX_LIFETIME_MS > Date.now() + requiredMs) {
          return { machine, created: false };
        }
        if (!allowStart) { machine.detach(); throw new SandboxConsentRequired(); }
        // Called under the user's lifecycle lock, after outstanding jobs drain.
        try { await syncVolume(machine); }
        catch (error) { machine.detach(); throw error; }
        await machine.stop();
      }
      if (!allowStart) throw new SandboxConsentRequired();
      const [app, image] = await this.checkDestination().catch(acquisitionFailure);
      const startedAt = Date.now();
      try {
        const sandbox = await this.client.sandboxes.create(app, image, {
          ...MACHINE_SETTINGS, cpuLimit, memoryLimitMiB, name: row.volume_name, volumes: { "/workspace": volume },
          tags: { image: imageId, volume: volume.volumeId, resources: resourceTag, started: String(startedAt) },
        });
        return { machine: new SdkMachine(sandbox, startedAt), created: true };
      } catch (error) {
        // Another worker can win the unique name between lookup and create.
        if (!(error instanceof AlreadyExistsError)) acquisitionFailure(error);
      }
    }
    throw new TemporaryAcquisitionError("The named Modal VM changed during acquisition.");
  }

  close() { this.client.close(); }
}

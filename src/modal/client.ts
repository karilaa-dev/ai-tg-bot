import { AlreadyExistsError, ModalClient, NotFoundError, type Sandbox, type SandboxCreateParams } from "modal";
import type { AppConfig } from "../config.js";
import type { ModalWorkspacesRepo, UserVolume } from "../db/repos/modalWorkspaces.js";
import { SandboxConsentRequired } from "../files/source.js";
import { MODAL_RESOURCES } from "./resources.js";

export const IDLE_MS = 180_000;
export const MAX_LIFETIME_MS = 24 * 60 * 60_000;
export const RUNNER = ["/usr/bin/python3", "-I", "/usr/local/libexec/workspace.py"];
export const MACHINE_SETTINGS = {
  runtime: "vm",
  ...MODAL_RESOURCES,
  timeoutMs: MAX_LIFETIME_MS, idleTimeoutMs: IDLE_MS,
  blockNetwork: false, includeOidcIdentityToken: false, workdir: "/",
} satisfies SandboxCreateParams;

// A worker restart can leave a named VM alive with the same image and older limits.
const { cpu, cpuLimit, memoryMiB, memoryLimitMiB } = MODAL_RESOURCES;
const RESOURCE_TAG = `${cpu * 1000}m-${cpuLimit * 1000}m-${memoryMiB}Mi-${memoryLimitMiB}Mi`;

export interface RemoteResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

export type MachineInput = Uint8Array | ReadableStream<Uint8Array>;

export interface Machine {
  id: string;
  startedAt: number;
  run(argv: string[], timeoutMs: number, input?: MachineInput): Promise<RemoteResult>;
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

export async function syncVolume(machine: Machine): Promise<void> {
  // Volumes v2 support explicit commit through sync on the mountpoint.
  checked(await machine.run(["sync", "/workspace"], 120_000));
}

class SdkMachine implements Machine {
  private detached = false;

  constructor(private readonly sandbox: Sandbox, readonly startedAt: number) {}
  get id() { return this.sandbox.sandboxId; }

  async run(argv: string[], timeoutMs: number, input?: MachineInput): Promise<RemoteResult> {
    const proc = await this.sandbox.exec(argv, { mode: "binary", timeoutMs: Math.ceil(timeoutMs / 1000) * 1000 });
    async function send(input: MachineInput) {
      const writer = proc.stdin.getWriter();
      const step = 1024 * 1024;
      try {
        if (input instanceof Uint8Array) {
          for (let i = 0; i < input.length; i += step) await writer.write(input.subarray(i, i + step));
        } else {
          // Batch small HTTP chunks into bounded writes. The JS SDK makes a
          // separate request per write and waits for the remote offset.
          const buffer = new Uint8Array(step);
          let used = 0;
          for await (const bytes of input) {
            for (let i = 0; i < bytes.length;) {
              const length = Math.min(bytes.length - i, step - used);
              buffer.set(bytes.subarray(i, i + length), used);
              used += length;
              i += length;
              if (used === step) {
                await writer.write(buffer);
                used = 0;
              }
            }
          }
          if (used) await writer.write(buffer.subarray(0, used));
        }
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
  if (!config.MODAL_TOKEN_ID || !config.MODAL_TOKEN_SECRET) throw new Error("Modal credentials are not configured.");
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

  async checkDestination() {
    if (!this.config.MODAL_IMAGE_ID) throw new Error("Missing prebuilt MODAL_IMAGE_ID.");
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
    });
    await this.workspaces.bindVolume(row, volume.volumeId);
    return { row, volume };
  }

  private async lookup(row: UserVolume) {
    try { return await this.client.sandboxes.fromName(row.app_name, row.volume_name); }
    catch (error) { if (error instanceof NotFoundError) return undefined; throw error; }
  }

  async connect(userId: number, allowStart: boolean, requiredMs: number) {
    const imageId = this.config.MODAL_IMAGE_ID;
    if (!imageId) throw new Error("Missing prebuilt MODAL_IMAGE_ID.");
    const { row, volume } = await this.volume(userId, allowStart);
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await this.lookup(row);
      if (existing) {
        const tags = await existing.getTags();
        const startedAt = Number(tags.started);
        if (tags.volume !== volume.volumeId || !Number.isSafeInteger(startedAt) || startedAt <= 0) {
          existing.detach();
          throw new Error("Running Modal VM does not match the expected volume or creation time.");
        }
        const machine = new SdkMachine(existing, startedAt);
        if (tags.image === imageId && tags.resources === RESOURCE_TAG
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
      const [app, image] = await this.checkDestination();
      const startedAt = Date.now();
      try {
        const sandbox = await this.client.sandboxes.create(app, image, {
          ...MACHINE_SETTINGS, name: row.volume_name, volumes: { "/workspace": volume },
          tags: { image: imageId, volume: volume.volumeId, resources: RESOURCE_TAG, started: String(startedAt) },
        });
        return { machine: new SdkMachine(sandbox, startedAt), created: true };
      } catch (error) {
        // Another worker can win the unique name between lookup and create.
        if (!(error instanceof AlreadyExistsError)) throw error;
      }
    }
    throw new Error("Failed to acquire the named Modal VM.");
  }

  close() { this.client.close(); }
}

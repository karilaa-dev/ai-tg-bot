import { readFile } from "node:fs/promises";
import { NotFoundError, SandboxTerminatedError, type Sandbox } from "modal";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { raceWithAbort } from "../files/cancel.js";
import { createModalClient, MAX_LIFETIME_MS, sandboxGoneAtExecStart, SdkMachine, syncVolume } from "../modal/client.js";
import { MODAL_REQUESTS } from "../modal/resources.js";
import { playerRuntime } from "./horizon.js";
import type { ModalWorkspacesRepo } from "../db/repos/modalWorkspaces.js";
import { ModalWorkspace } from "../modal/workspace.js";
import { SANDBOX_TELEGRAM_FILES, SANDBOX_WORKSPACE } from "../sandbox/paths.js";
import { required, type Bot, type MinecraftStore } from "./store.js";
import { runProgram } from "./program.js";
import type { WithMinecraftWorkspace } from "./workspace.js";
import { resolveServer } from "./server.js";

export interface Player {
  run(command: Record<string, unknown>, id?: string): Promise<unknown>;
  setIdleDeadline?(until: number | null): void;
  detach(): void;
  logout(): Promise<void>;
}
const frameSchema = z.object({
  id: z.string().optional(), result: z.unknown().optional(), error: z.string().optional(),
  event: z.enum(["attached", "ready", "chat", "left", "status", "death", "inventory"]).optional(),
  runtime: z.string().optional(), login: z.boolean().optional(), uuid: z.string().nullish(), name: z.string().nullish(), text: z.string().optional(),
  serverWhisperAt: z.number().int().positive().optional(),
  whisper: z.boolean().optional(), authenticated: z.boolean().optional(), reason: z.string().nullish(), eventId: z.string().optional(),
  inventory: z.object({ selected: z.number().int().min(0).max(8), slots: z.array(z.object({
    slot: z.number().int().min(5).max(45), item: z.string().max(160), count: z.number().int(),
    name: z.string().optional(), enchanted: z.boolean().optional(), damage: z.number().int().optional(), maxDamage: z.number().int().optional(),
  })).max(41) }).optional(),
  snapshot: z.object({ position: z.tuple([z.number().int(), z.number().int(), z.number().int()]),
    dimension: z.string().max(256), food: z.number(), health: z.number(), used: z.number() }).nullish(),
  at: z.number().int().optional(),
});
export type Frame = z.infer<typeof frameSchema>;
export interface GameProvider {
  readonly workspace?: WithMinecraftWorkspace;
  open(bot: Bot, token: string | undefined, event: (frame: Frame) => Promise<void>, lost: () => void): Promise<Player>;
  terminate(bot: Bot): Promise<void>;
  close(): void;
}
const relay = ["node", "/opt/horizon/relay.mjs"];
export class PlayerGone extends Error {}
export class PlayerNotReady extends Error {}
export class PlayerActionError extends Error {}
type MinecraftFolder = Awaited<ReturnType<MinecraftStore["workspace"]>>;

export class ModalPlayers implements GameProvider {
  private queue = new Map<number, Promise<void>>();
  constructor(private config: AppConfig, private store: MinecraftStore,
    private volumes: Pick<ModalWorkspacesRepo, "getVolume">, private readonly client = createModalClient(config)) {}

  // A connection must not race a final write from an offline workspace.
  private async ordered<T>(user: number, run: () => Promise<T>): Promise<T> {
    const result = (this.queue.get(user) ?? Promise.resolve()).then(run);
    const tail = result.then(() => {}, () => {});
    this.queue.set(user, tail);
    try { return await result; }
    finally { if (this.queue.get(user) === tail) this.queue.delete(user); }
  }

  // Before the upgrade, a failed first use could leave a reservation
  // without a directory. Probe only that thread on the verified v2 volume.
  private async hasFolder(volumeId: string, path: string) {
    try {
      for await (const page of this.client.cpClient.volumeListFiles2({ volumeId, path, recursive: false, maxEntries: 1 }))
        if (page.entries.length) return true;
      return false;
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof Error && error.name === "ClientError" && "code" in error && error.code === 5)
        return false;
      throw error;
    }
  }

  private async mount(user: number, thread: string, folder: MinecraftFolder) {
    if (!folder.dedicated) {
      const row = await this.volumes.getVolume(this.config.SANDBOX_DEPLOYMENT_ID, user);
      if (row && row.app_name !== this.config.MODAL_APP_NAME) throw new PlayerNotReady();
      if (row?.volume_id) {
        const volume = await this.client.volumes.fromName(row.volume_name, { version: 2 });
        if (volume.volumeId !== row.volume_id) throw new PlayerNotReady();
        const path = "/chats/" + z.uuid().parse(thread);
        // initialize() verifies the original identity marker before first use.
        if (folder.ready || await this.hasFolder(volume.volumeId, path))
          return { ["/workspace" + path]: volume.withMountOptions({ subPath: path }) };
      }
      if (folder.ready) throw new PlayerNotReady();
      await folder.dedicate();
    }
    const volume = await this.client.volumes.fromName("mc-" + folder.id, { version: 2, createIfMissing: !folder.ready });
    return { "/workspace": volume };
  }

  private async create(bot: Bot, folder: MinecraftFolder, session?: string) {
    required(bot);
    const { MINECRAFT_IMAGE_ID, MINECRAFT_IMAGE_ID_FILE, MODAL_APP_NAME } = this.config;
    const imageId = MINECRAFT_IMAGE_ID ?? (MINECRAFT_IMAGE_ID_FILE
      ? (await readFile(MINECRAFT_IMAGE_ID_FILE, "utf8").catch(() => "")).trim() : "");
    if (!/^im-[a-zA-Z0-9_-]+$/.test(imageId)) throw new PlayerNotReady("Missing Minecraft player image");
    const [app, image, volumes] = await Promise.all([
      this.client.apps.fromName(MODAL_APP_NAME), this.client.images.fromId(imageId), this.mount(bot.user, bot.thread, folder),
    ]);
    if (session) await this.checkJoin(bot, session);
    return this.client.sandboxes.create(app, image, {
      runtime: "vm", ...MODAL_REQUESTS, memoryLimitMiB: 1024, cpuLimit: 2, volumes,
      includeOidcIdentityToken: false, timeoutMs: session ? MAX_LIFETIME_MS : 300_000,
      tags: { bot: bot.thread, session: session ?? "offline", runtime: playerRuntime, volume: "mc-" + bot.thread, workspace: folder.id },
      ...(session ? { name: this.name(bot), command: [...relay, String(bot.server.protocol)] }
        : { blockNetwork: true, command: ["sleep", "300"] }),
    });
  }

  readonly workspace: WithMinecraftWorkspace = (scope, operation) => this.ordered(scope.userId, async () => {
    const { userId, threadId, session, signal } = scope;
    signal.throwIfAborted();
    const bot = await this.store.load(userId);
    required(bot);
    if (bot.thread !== threadId || bot.state.session !== session ||
      bot.state.player !== (session ? "online" : "offline")) throw new PlayerGone();
    const deployment = this.config.SANDBOX_DEPLOYMENT_ID;
    const folder = await this.store.workspace(userId, threadId, deployment);
    const vm = session ? await this.existing(bot, "workspace") : await this.create(bot, folder);
    try {
      const machine = new SdkMachine(vm, Date.now());
      const workspace = new ModalWorkspace(machine, {
        workspace_id: folder.id, thread_id: threadId, user_id: userId, deployment_id: deployment, verified_at: folder.ready ? 1 : null,
      }, this.config.MODAL_REQUEST_TIMEOUT_MS, this.config.TELEGRAM_FILE_RESTORE_TIMEOUT_MS);
      const sync = () => syncVolume(machine, folder.dedicated ? "/workspace" : "/workspace/chats/" + threadId);
      if (!folder.ready) {
        await workspace.initialize();
        await sync();
        await folder.initialized();
      }
      signal.throwIfAborted();
      const owner = { userId, threadId, signal };
      try {
        return await operation({
          async execute(command, timeoutMs, maxOutputChars) {
            const { threadFiles: _, ...result } = await workspace.execute({
              ...owner, command: "/bin/bash", args: ["--noprofile", "--norc", "-c", command],
              workingDir: SANDBOX_WORKSPACE, env: {}, stdin: "", timeoutMs, maxOutputChars,
            }, timeoutMs, { directory: SANDBOX_TELEGRAM_FILES, available: 0, files: [] }, true);
            return result;
          },
          read: async (virtualPath, maxBytes) => (await workspace.read({ ...owner, virtualPath, maxBytes })).bytes,
          write: (virtualPath, bytes) => workspace.write({ ...owner, virtualPath, bytes }),
          program: session ? (source, play) => runProgram(machine, threadId, folder.id, source, play, signal) : undefined,
        });
      } finally { await sync(); }
    } finally {
      try { if (!session) await vm.terminate({ wait: true }); }
      finally { vm.detach(); }
    }
  });

  // Modal reserves names atomically. One Java account gets one live player,
  // even if linked twice. Recovery also requires the matching thread and session.
  private name(bot: Bot) { return "mc-" + bot.profile.uuid; }
  private async existing(bot: Bot, operation: "attach" | "workspace" | "terminate") {
    let vm: Sandbox | undefined;
    try {
      vm = await this.client.sandboxes.fromName(this.config.MODAL_APP_NAME, this.name(bot));
      const tags = await vm.getTags();
      if (!bot.state.session || !bot.thread || tags.session !== bot.state.session || tags.bot !== bot.thread) throw new PlayerGone();
      // An incompatible relay cannot be reattached. Stop only the matching
      // session so that its name is free for the next login.
      if (operation === "attach" && tags.runtime !== playerRuntime) {
        await vm.terminate({ wait: true });
        throw new PlayerGone();
      }
      if (operation !== "terminate" && (tags.runtime !== playerRuntime || !bot.state.workspace ||
        tags.workspace !== bot.state.workspace.id)) throw new PlayerGone();
      return vm;
    } catch (error) {
      vm?.detach();
      if (error instanceof NotFoundError || error instanceof SandboxTerminatedError ||
        error instanceof Error && error.name === "ClientError" && "code" in error && error.code === 5) throw new PlayerGone();
      throw error;
    }
  }
  terminate(bot: Bot) {
    // A lookup during creation can miss the VM and leave its name reserved.
    return this.ordered(bot.user, () => this.terminateSession(bot));
  }
  private async terminateSession(bot: Bot) {
    let vm: Sandbox | undefined;
    try {
      vm = await this.existing(bot, "terminate");
      await vm.terminate({ wait: true });
    } catch (error) {
      if (!(error instanceof PlayerGone || error instanceof NotFoundError || error instanceof SandboxTerminatedError)) throw error;
    } finally { vm?.detach(); }
  }
  private async checkJoin(bot: Bot, session: string) {
    const current = await this.store.load(bot.user);
    if (!current?.credential || current.thread !== bot.thread || current.profile.uuid !== bot.profile.uuid ||
      current.server?.address !== bot.server?.address ||
      current.state.session !== session || current.state.player !== "joining") throw new PlayerGone();
  }
  async open(bot: Bot, token: string | undefined, event: (frame: Frame) => Promise<void>, lost: () => void) {
    if (!bot.thread || !bot.server || !bot.state.session) throw new Error("Missing Minecraft player configuration");
    let vm: Sandbox;
    let login: (() => Promise<Record<string, unknown>>) | undefined;
    if (token) {
      const session = bot.state.session;
      const { host, port, socket } = await resolveServer(bot.server.address);
      login = async () => {
        await this.checkJoin(bot, session);
        return { token, name: bot.profile.name, uuid: bot.profile.uuid, host, port, socket };
      };
      const thread = bot.thread;
      vm = await this.ordered(bot.user, async () => {
        await this.checkJoin(bot, session);
        const folder = await this.store.workspace(bot.user, thread, this.config.SANDBOX_DEPLOYMENT_ID);
        return this.create(bot, folder, session);
      });
    } else vm = await this.existing(bot, "attach");
    const process = await vm.exec([...relay, "attach"], { mode: "binary", timeoutMs: MAX_LIFETIME_MS })
      .catch(error => {
        vm.detach();
        if (error instanceof NotFoundError || error instanceof SandboxTerminatedError || sandboxGoneAtExecStart(error)) throw new PlayerGone();
        throw error;
      });
    return connectPlayer(vm, process, bot.profile.uuid, login, event, lost);
  }
  close() { this.client.close(); }
}

export async function connectPlayer(vm: { detach(): void; terminate(options: { wait: true }): Promise<unknown> },
  process: { stdin: WritableStream<Uint8Array>; stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array>; wait(): Promise<unknown> },
  uuid: string, login: (() => Promise<Record<string, unknown>>) | undefined, event: (frame: Frame) => Promise<void>, lost: () => void) {
  const writer = process.stdin.getWriter();
  const send = (v: object) => writer.write(Buffer.from(JSON.stringify(v) + "\n"));
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  const closed = new AbortController();
  let joined = false;
  let idleUntil: number | null | undefined;
  let loggingOut = false;
  let detached = false;
  const ready = Promise.withResolvers<void>();
  function release() {
    if (detached) return;
    detached = true;
    vm.detach();
  }
  function finish(reason: unknown, notify = true) {
    if (closed.signal.aborted) return;
    // Invalidate the owning session before any pending game operation settles.
    if (notify && !loggingOut && (joined || !login && !(reason instanceof PlayerGone))) lost();
    closed.abort(reason);
    ready.reject(reason);
    void writer.close().catch(() => {});
    if (!loggingOut) release();
  }
  const player: Player = {
    async run(command, id = crypto.randomUUID()) {
      closed.signal.throwIfAborted();
      if (pending.has(id)) throw new Error("Duplicate Minecraft action ID");
      const wait = Promise.withResolvers<unknown>();
      pending.set(id, wait);
      const timeout = AbortSignal.timeout(command.op === "cancel" || command.op === "logout" ? 5000 : 85000);
      try {
        const sent = send({ ...command, id }).catch(error => { finish(error); throw error; });
        const [, value] = await raceWithAbort(Promise.all([sent, wait.promise]), AbortSignal.any([closed.signal, timeout]));
        return value;
      } catch (error) {
        if (timeout.aborted) finish(error);
        throw error;
      } finally { pending.delete(id); }
    },
    setIdleDeadline(until) {
      if (closed.signal.aborted || idleUntil === until) return;
      idleUntil = until;
      void send({ idleUntil }).catch(error => finish(error));
    },
    detach() { finish(new Error("Player detached"), false); },
    async logout() {
      loggingOut = true;
      try {
        await player.run({ op: "logout" }).catch(() => {});
        await vm.terminate({ wait: true }).catch(error => {
          if (!(error instanceof NotFoundError || error instanceof SandboxTerminatedError)) throw error;
        });
      } finally {
        player.detach();
        release();
      }
    },
  };
  async function read() {
    let attached = false;
    const decoder = new TextDecoder();
    let partial = "";
    for await (const chunk of process.stdout) {
      partial += decoder.decode(chunk, { stream: true });
      const parts = partial.split("\n");
      partial = parts.pop()!;
      if (partial.length > 2 ** 21) throw new Error("Oversized game response");
      for (const line of parts) {
        if (closed.signal.aborted) return;
        if (line.length > 2 ** 21) throw new Error("Oversized game response");
        const frame = frameSchema.parse(JSON.parse(line));
        // Tags identify the intended build. Require the running image to confirm
        // its protocol before sending credentials or accepting replayed events.
        if (!attached) {
          if (frame.event !== "attached" || frame.runtime !== playerRuntime || frame.login !== !!login) {
            if (login) throw new PlayerNotReady("Incompatible Minecraft player image");
            await vm.terminate({ wait: true });
            throw new PlayerGone();
          }
          attached = true;
          if (!login) continue;
          const payload = await login();
          closed.signal.throwIfAborted();
          login = undefined;
          await send(payload);
        } else if (frame.event === "ready") {
          if (login || frame.uuid !== uuid) throw new PlayerGone("Unexpected player");
          joined = true;
          ready.resolve();
        } else if (frame.event !== "attached") {
          await event(frame);
          if (frame.eventId) await send({ ack: frame.eventId });
          if (frame.event === "left") throw new PlayerGone();
          if (frame.id && !frame.event) {
            const call = pending.get(frame.id);
            if (frame.error) call?.reject(new PlayerActionError(frame.error.slice(0, 320)));
            else call?.resolve(frame.result);
          }
        }
      }
    }
  }
  void process.stderr.pipeTo(new WritableStream()).catch(() => {});
  void process.wait().catch(() => {});
  void read().then(() => finish(new Error("Player unavailable")), error => finish(error));
  try {
    await raceWithAbort(ready.promise, AbortSignal.timeout(100_000));
    closed.signal.throwIfAborted();
    return player;
  } catch (error) { finish(error); throw error; }
}

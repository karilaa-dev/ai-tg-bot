import { readFile } from "node:fs/promises";
import { NotFoundError, SandboxTerminatedError, type Sandbox } from "modal";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { raceWithAbort } from "../files/cancel.js";
import { createModalClient, MAX_LIFETIME_MS, sandboxGoneAtExecStart } from "../modal/client.js";
import { MODAL_REQUESTS } from "../modal/resources.js";
import { playerRuntime } from "./horizon.js";
import type { Bot } from "./store.js";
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
  open(bot: Bot, token: string | undefined, event: (frame: Frame) => Promise<void>, lost: () => void): Promise<Player>;
  terminate(bot: Bot): Promise<void>;
  close(): void;
}
const relay = ["node", "/opt/horizon/relay.mjs"];
export class PlayerGone extends Error {}
export class PlayerNotReady extends Error {}
export class PlayerActionError extends Error {}
export class ModalPlayers implements GameProvider {
  constructor(private config: AppConfig, private readonly client = createModalClient(config)) {}
  // Modal reserves names atomically. One Java account gets one live player,
  // even if linked twice. Recovery also requires the matching thread and session.
  private name(bot: Bot) { return "mc-" + bot.profile.uuid; }
  private async existing(bot: Bot, attach = false) {
    let vm: Sandbox | undefined;
    try {
      vm = await this.client.sandboxes.fromName(this.config.MODAL_APP_NAME, this.name(bot));
      const tags = await vm.getTags();
      if (!bot.state.session || !bot.thread || tags.session !== bot.state.session || tags.bot !== bot.thread) throw new PlayerGone();
      // An incompatible relay cannot be reattached. Stop only the matching
      // session so that its name is free for the next login.
      if (attach && tags.runtime !== playerRuntime) {
        await vm.terminate({ wait: true });
        throw new PlayerGone();
      }
      return vm;
    } catch (error) {
      vm?.detach();
      if (error instanceof NotFoundError || error instanceof SandboxTerminatedError ||
        error instanceof Error && error.name === "ClientError" && "code" in error && error.code === 5) throw new PlayerGone();
      throw error;
    }
  }
  async terminate(bot: Bot) {
    let vm: Sandbox | undefined;
    try {
      vm = await this.existing(bot);
      await vm.terminate({ wait: true });
    } catch (error) {
      if (!(error instanceof PlayerGone || error instanceof NotFoundError || error instanceof SandboxTerminatedError)) throw error;
    } finally { vm?.detach(); }
  }
  async open(bot: Bot, token: string | undefined, event: (frame: Frame) => Promise<void>, lost: () => void) {
    if (!bot.thread || !bot.server || !bot.state.session) throw new Error("Missing Minecraft player configuration");
    let vm: Sandbox;
    let login: Record<string, unknown> | undefined;
    if (token) {
      // Resolve the build only on a new connection. Reattaching a running
      // player never depends on the next image being ready.
      const imageId = this.config.MINECRAFT_IMAGE_ID ?? (this.config.MINECRAFT_IMAGE_ID_FILE
        ? (await readFile(this.config.MINECRAFT_IMAGE_ID_FILE, "utf8").catch(() => "")).trim() : "");
      if (!/^im-[a-zA-Z0-9_-]+$/.test(imageId)) throw new PlayerNotReady("Missing Minecraft player image");
      const { host, port, socket } = await resolveServer(bot.server.address);
      login = { token, name: bot.profile.name, uuid: bot.profile.uuid, host, port, socket };
      const [app, image] = await Promise.all([
        this.client.apps.fromName(this.config.MODAL_APP_NAME), this.client.images.fromId(imageId),
      ]);
      vm = await this.client.sandboxes.create(app, image, {
        name: this.name(bot), runtime: "vm", ...MODAL_REQUESTS, memoryLimitMiB: 1024, cpuLimit: 2,
        timeoutMs: MAX_LIFETIME_MS, includeOidcIdentityToken: false,
        // Billing groups sandbox costs by the volume tag, even for players
        // without a mounted volume.
        tags: { bot: bot.thread, session: bot.state.session, runtime: playerRuntime, volume: "mc-" + bot.thread },
        command: [...relay, String(bot.server.protocol)],
      });
    } else vm = await this.existing(bot, true);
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
  uuid: string, login: Record<string, unknown> | undefined, event: (frame: Frame) => Promise<void>, lost: () => void) {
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
          const payload = login;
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

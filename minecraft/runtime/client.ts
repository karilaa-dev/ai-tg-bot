import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { buildCells } from "../../src/minecraft/builder.js";
import { scriptTimeoutMs } from "../../src/minecraft/horizon.js";
import type { Frame } from "../../src/minecraft/modal.js";
import { HorizonControl, playerInventory } from "./control.js";

const uuid = z.string().regex(/^[0-9a-f]{32}$/);
const name = z.string().regex(/^[a-zA-Z0-9_]{1,16}$/);
const profile = z.object({ name, uuid });
const login = profile.extend({
  token: z.string(), socket: z.string(), host: z.string().max(253).regex(/^[a-z0-9.:-]+$/i), port: z.int().min(1).max(65535),
});
const roster = z.object({ uuid, players: z.array(z.object({ uuid, name: z.string() })) });
const status = z.object({
  server: z.object({ joined: z.literal(true), loaded: z.literal(true), name }),
  dimension: z.string(), player: z.object({
    position: z.tuple([z.number(), z.number(), z.number()]), food: z.number(), health: z.number(),
  }),
});
const disconnected = z.object({ server: z.object({ joined: z.literal(false) }) });
const chat = z.object({
  translation: z.enum(["chat.type.text", "commands.message.display.incoming", "commands.message.display.outgoing"]).optional(),
  peer: z.string().optional(),
  text: z.string(), name: name.nullish(), uuid: uuid.optional(), signed: z.boolean().optional(),
  whisper: z.boolean().optional(), timestamp: z.number().optional(), outgoing: z.boolean().optional(),
});
const action = z.discriminatedUnion("op", [
  z.object({ op: z.literal("script"), script: z.string(), inspection: z.string().optional(), build: buildCells.optional() }),
  z.object({ op: z.literal("say"), text: z.string().min(1).max(240) }),
  z.object({ op: z.literal("whisper"), player: uuid, text: z.string().min(1).max(240) }),
  z.object({ op: z.literal("cancel") }),
]);
type Profile = z.infer<typeof profile>;
type Players = z.infer<typeof roster>["players"];

export function recipient(players: Players, target: string) {
  const matches = players.filter(p => p.uuid === target);
  if (matches.length !== 1 || !name.safeParse(matches[0].name).success ||
    players.filter(p => p.name.toLowerCase() === matches[0].name.toLowerCase()).length !== 1)
    throw new Error("Whisper recipient is not online or ambiguous.");
  return matches[0].name;
}

export function chatEvent(raw: unknown, players: Players, me: string, receivedAt = Date.now()): Frame | undefined {
  const parsed = chat.safeParse(raw);
  if (!parsed.success) return;
  const { text, uuid, name, signed, timestamp, whisper, outgoing } = parsed.data;
  if (!text) return;
  const system: Frame = { event: "chat", text: text.slice(0, 1024) };
  // A converted component has no signature. Only an unambiguous incoming
  // whisper gets separate provenance for the website's per-server opt-in.
  const { translation, peer } = parsed.data;
  if (translation) {
    if (translation === "commands.message.display.outgoing") return;
    const whisper = translation === "commands.message.display.incoming";
    const player = players.find(p => p.name === peer);
    if (player) {
      try {
        recipient(players, player.uuid);
        if (player.uuid === me) return;
        const incoming = whisper && !outgoing && !uuid && !name && signed === undefined && timestamp === undefined;
        return { ...system, uuid: player.uuid, name: player.name, whisper, authenticated: false,
          ...(incoming && { serverWhisperAt: receivedAt }) };
      } catch { /* Missing or ambiguous names stay read-only. */ }
    }
    return { ...system, name: peer?.slice(0, 64), whisper, authenticated: false };
  }
  if (!uuid || !name || (outgoing && uuid !== me)) return system;
  try { if (recipient(players, uuid) !== name) return system; }
  catch { return system; }
  const authenticated = signed === true && !!timestamp && Math.abs(Date.now() - timestamp) < 15_000;
  return { event: "chat", uuid, name, text: text.slice(0, 1024), whisper, authenticated,
    ...(whisper && !outgoing && signed === false && timestamp && Math.abs(Date.now() - timestamp) < 15_000
      ? { serverWhisperAt: timestamp } : {}) };
}

// A session owns exactly one headless client. Only the attach transport can be
// replaced. Keep the token off argv, disk, replayed events and child logs.
export class Client {
  private home = mkdtempSync(join(tmpdir(), "horizon-"));
  private mod = join(this.home, "horizon-mod-data", "toybox_identity");
  private socket = join(this.home, "control");
  private control: HorizonControl;
  private child?: ChildProcess;
  private me?: Profile;
  private playing?: AbortController;
  private stopping?: Promise<void>;
  private polling?: Promise<boolean>;
  private previous = { inventory: "", snapshot: "" };
  private events = 0;
  private closed = false;

  constructor(private bin: string, private emit: (event: Frame) => void, private lost: () => void) {
    mkdirSync(this.mod, { recursive: true });
    this.control = new HorizonControl(join(bin, "horizon-ctl"), this.socket, this.mod);
  }

  async start(raw: unknown, protocol: string, offline: boolean) {
    const { name, uuid, token, socket, host, port } = login.parse(raw);
    const target = /^(?:\[([a-f0-9:]+)\]|([0-9.]+)):(\d+)$/.exec(socket);
    const address = target?.[1] ?? target?.[2];
    if (!target || !address || !isIP(address) || !Number(target[3]) || Number(target[3]) > 65535 || !["778", "779"].includes(protocol))
      throw new Error("Invalid server.");
    if (offline ? address !== "127.0.0.1" || token || name !== "astra" || uuid !== "91f9ab1d66743a86a2f5c4efda3fc91e" : !token)
      throw new Error("Invalid Minecraft session.");
    this.me = { name, uuid };
    const child = this.child = spawn(join(this.bin, "horizon-client"), [
      "--headless", "--control-socket", this.socket, "--game-dir", this.home, "--home", this.home,
      "--resources", join(this.bin, "resources"), "--render-distance", "5", "--server", socket,
      ...(offline ? ["--name", name] : ["--session-stdin"]),
    ], { cwd: this.home, env: { HOME: this.home, HORIZON_SERVER_PROTOCOL: protocol, RAYON_NUM_THREADS: "2",
        TOYBOX_SERVER_HOST: host, TOYBOX_SERVER_PORT: String(port) },
      stdio: ["pipe", "ignore", "ignore"] });
    child.once("error", this.lost);
    child.once("exit", () => { if (!this.closed) this.lost(); });
    child.stdin.on("error", () => {}).end(offline ? "" : JSON.stringify({ name, uuid, access_token: token, user_type: "msa" }));
    const until = Date.now() + 85_000;
    while (!this.closed && Date.now() < until) {
      await delay(250);
      const table = this.roster();
      if (!table?.players.some(p => p.uuid === uuid && p.name === name)) continue;
      if (table.uuid !== uuid) throw new Error("Unexpected login UUID.");
      const [current] = await this.control.check(["status"]);
      if (!status.safeParse(current).success) continue;
      await this.control.stop(); // Confirm the native Baritone hook before announcing ready.
      if (!await this.poll()) throw new Error("Could not read initial player state.");
      void this.observe();
      return uuid;
    }
    throw new Error("Could not verify the joined player.");
  }

  private roster() {
    try { return roster.parse(JSON.parse(readFileSync(join(this.mod, "players.json"), "utf8"))); }
    catch { return; }
  }

  private async observe() {
    let failures = 0;
    while (!this.closed) {
      await delay(1000);
      if (this.closed) break;
      if (await this.poll().catch(() => false)) failures = 0;
      else if (++failures >= 3) return this.lost();
    }
  }

  private poll() {
    return this.polling ??= this.update().finally(() => { this.polling = undefined; });
  }

  private async update() {
    const rows = await this.control.check(["status", "inventory", "events --since " + this.events]).catch(() => undefined);
    if (this.closed || !rows) return false;
    const [raw, items, log] = rows;
    const current = status.safeParse(raw);
    if (!current.success) {
      if (disconnected.safeParse(raw).success) throw new Error("Player disconnected.");
      return false;
    }
    const { server, player, dimension } = current.data;
    const table = this.roster();
    if (server.name !== this.me?.name || (table && table.uuid !== this.me.uuid)) throw new Error("Player changed.");
    if (!table || !Number.isSafeInteger(log?.last) || !Array.isArray(log.events)) return false;
    let inventory;
    try { inventory = playerInventory(items); }
    catch (error) {
      if (error instanceof z.ZodError) return false;
      throw error;
    }
    const snapshot = { position: player.position.map(Math.floor) as [number, number, number], dimension,
      health: player.health, food: player.food, used: inventory.slots.filter(s => s.slot >= 9 && s.slot <= 44).length };
    this.events = Number(log.last);
    if (log.events.some(e => e?.event === "death")) {
      this.emit({ event: "death", snapshot });
      this.previous.inventory = "";
      await this.stop();
      if (player.health <= 0) await this.control.run(["respawn"]);
    }
    if (this.previous.snapshot !== JSON.stringify(snapshot)) {
      this.previous.snapshot = JSON.stringify(snapshot);
      this.emit({ event: "status", snapshot });
    }
    if (this.previous.inventory !== JSON.stringify(inventory)) {
      this.previous.inventory = JSON.stringify(inventory);
      this.emit({ event: "inventory", inventory });
    }
    for (const file of readdirSync(this.mod).filter(f => /^chat-\d+\.json$/.test(f)).sort()) {
      const path = join(this.mod, file);
      const row = chatEvent(JSON.parse(readFileSync(path, "utf8")), table.players, table.uuid, Math.floor(statSync(path).mtimeMs));
      rmSync(path);
      if (row) this.emit(row);
    }
    return true;
  }

  async run(input: unknown) {
    const cmd = action.parse(input);
    if (cmd.op === "cancel") { await this.stop(); return { stopped: true }; }
    if (cmd.op !== "script") {
      if (/^[\s/!#.:]|[\u0000-\u001f\u007f§\u2028\u2029]/.test(cmd.text)) throw new Error("Expected plain chat.");
      const prefix = cmd.op === "whisper" ? "/msg " + recipient(this.roster()?.players ?? [], cmd.player) + " " : "";
      await this.control.check(["chat " + JSON.stringify(prefix + cmd.text)]);
      return { sent: true };
    }
    if (this.playing || this.stopping || this.closed) throw new Error("Player busy.");
    const controller = this.playing = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(scriptTimeoutMs)]);
    try {
      const result = await this.control.play(cmd.script, cmd.inspection, signal, cmd.build);
      if ("cleanupError" in result) {
        // Retry through the full emergency stop. If it also fails, let the
        // relay queue the actual script result before closing the session.
        try { await this.control.stop(); }
        catch { return { ...result, disconnect: true }; }
        return result;
      }
      // An unavailable snapshot can wait for the observer's next poll. The
      // script already ran, and losing its result could cause duplicate work.
      await this.poll();
      controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (!controller.signal.aborted) await this.stop();
      throw error;
    } finally { this.playing = undefined; }
  }

  stop() {
    this.playing?.abort();
    return this.stopping ??= this.control.stop().catch(error => {
      // A broken control channel cannot be allowed to leave movement running.
      this.lost();
      throw error;
    }).finally(() => { this.stopping = undefined; });
  }

  async close() {
    this.closed = true;
    this.playing?.abort();
    const child = this.child;
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      await new Promise<void>(resolve => {
        child.once("exit", () => resolve());
        child.kill();
        setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); }, 2000).unref();
      });
    }
    rmSync(this.home, { recursive: true, force: true });
  }
}

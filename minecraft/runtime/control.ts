import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { scriptLines, scriptTimeoutMs, storageClick } from "../../src/minecraft/horizon.js";

type Row = Record<string, unknown>;
const travel = /^(?:goto |elytra |boat |boats$)/;
const boatScan = z.object({ boats: z.array(z.object({
  id: z.int().positive(), type: z.string().max(96), pos: z.tuple([z.number(), z.number(), z.number()]),
  occupied: z.boolean(), mounted: z.boolean().optional(),
})).max(16) });
const position = z.tuple([z.int(), z.int(), z.int()]);
const slot = z.object({
  slot: z.int(), item: z.string().max(160).nullable(), count: z.int().positive().optional(),
  max_damage: z.int().optional(), durability_left: z.int().optional(), components: z.string().optional(),
});
const inventory = z.object({
  selected: z.int().min(1).max(9), hotbar: z.array(slot), main: z.array(slot), armor: z.array(slot), offhand: slot,
});

function stack(s: z.infer<typeof slot>, index: number) {
  if (!s.item || !s.count) return [];
  const damage = s.max_damage && s.durability_left !== undefined ? s.max_damage - s.durability_left : undefined;
  return [{ slot: index, item: s.item, count: s.count, damage, maxDamage: s.max_damage,
    enchanted: s.components?.includes('"minecraft:enchantments"') }];
}

// The website uses Java inventory menu slots. Leave Horizon's native IDs
// untouched in the script results so Terra can pass them to click-slot.
export function playerInventory(raw: unknown) {
  const { selected, hotbar, main, armor, offhand } = inventory.parse(raw);
  return { selected: selected - 1, slots: [
    ...armor.flatMap(s => stack(s, s.slot - 555)), ...main.flatMap(s => stack(s, s.slot)),
    ...hotbar.flatMap(s => stack(s, s.slot + 36)), ...stack(offhand, 45),
  ] };
}

const container = z.object({ container: position, slots: z.array(slot), carried: z.null() });
export function storageContents(screen: unknown, block: Row, dimension: string) {
  const parsed = container.safeParse(screen);
  if (!parsed.success) return;
  const { container: pos, slots } = parsed.data;
  const contents = slots.filter(s => s.slot >= 300 && s.slot < 354);
  if (block.loaded !== true || typeof block.block !== "string" || !contents.length) return;
  let parts: number[][] | undefined;
  if (contents.length === 54) {
    // A double chest is one physical inventory, even if opened from the other half.
    const state = String(block.state);
    const facing = /facing=(north|south|west|east)/.exec(state)?.[1];
    const type = /type=(left|right)/.exec(state)?.[1];
    if (!facing || !type) return;
    const dx = facing === "north" ? 1 : facing === "south" ? -1 : 0;
    const dz = facing === "east" ? 1 : facing === "west" ? -1 : 0;
    const direction = type === "left" ? 1 : -1;
    parts = [pos, [pos[0] + dx * direction, pos[1], pos[2] + dz * direction]];
  }
  return { dimension, container: { pos, block: block.block, parts }, storageSize: contents.length,
    storage: contents.flatMap(s => stack(s, s.slot - 300)) };
}

function compact(row: Row) {
  // Don't pass dozens of empty slots or unbounded entity and item data to the model.
  const copy = { ...row };
  for (const key of ["hotbar", "main", "armor", "slots"] as const) {
    const values = copy[key];
    if (Array.isArray(values)) copy[key] = values.filter(s => s.item);
  }
  if (Array.isArray(row.entities) && row.entities.length > 40) {
    copy.entities = row.entities.slice(0, 40);
    copy.truncated = true;
  }
  return copy;
}

export class HorizonControl {
  private inspection?: { id: string; menu: string };
  private opened?: number[];
  constructor(private readonly cli: string, private readonly socket: string, private readonly mod: string) {}

  // One native invocation per run of ordinary Horizon commands. No shell, source files,
  // --keep-going, or evaluation of player-supplied code.
  async run(lines: string[], signal?: AbortSignal): Promise<Row[]> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = execFile(this.cli, ["--socket", this.socket, "--timeout", "70", "script"],
        { signal, timeout: signal ? scriptTimeoutMs : 5000, maxBuffer: 2 ** 20, encoding: "utf8" },
        (error, stdout) => {
          try {
            const rows: Row[] = stdout.trimEnd().split("\n").map(line => JSON.parse(line));
            // A native script exits nonzero on a failed command. Keep its
            // successful prefix, but never interpret a torn response as success.
            if (error ? !rows.at(-1)?.error || rows.at(-1)?.line !== rows.length : rows.length !== lines.length)
              throw new Error();
            resolve(rows);
          } catch { reject(new Error("No complete Horizon response. Verify the world before retrying.")); }
        });
      child.stdin!.on("error", () => {}).end(lines.join("\n") + "\n");
    });
  }

  async check(lines: string[], signal?: AbortSignal) {
    const rows = await this.run(lines, signal);
    if (rows.at(-1)?.error) throw new Error("Horizon control failed.");
    return rows;
  }

  // Use private, request-scoped replies. Nothing is routed through game chat.
  private async navigate(channel: "goal" | "boat", goal: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = randomUUID();
    const tmp = join(this.mod, id);
    await writeFile(tmp, id + " " + goal);
    signal.throwIfAborted();
    await rename(tmp, join(this.mod, channel));
    while (true) {
      await delay(75, undefined, { signal });
      const reply = await readFile(join(this.mod, channel === "boat" ? "boat-reply" : "reply"), "utf8").catch(() => "");
      if (reply.startsWith(id + " ")) return reply.slice(id.length + 1);
    }
  }

  async stop() {
    this.inspection = undefined;
    this.opened = undefined;
    const deadline = AbortSignal.timeout(2500);
    const [, goal, boat] = await Promise.all([
      this.check(["stop", "release"]), this.navigate("goal", "stop", deadline), this.navigate("boat", "stop", deadline),
    ]);
    if (goal !== "stopped" || boat !== "stopped") throw new Error("Could not confirm travel stop.");
  }

  private async travel(line: string, signal: AbortSignal): Promise<Row> {
    if (line === "boats") {
      try {
        const reply = await this.navigate("boat", "list", AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        return boatScan.parse(JSON.parse(reply));
      } catch {
        signal.throwIfAborted();
        return { error: "Horizon boat scan failed. Check state before continuing." };
      }
    }
    const [command, seconds] = line.split(" --timeout ");
    const [mode, ...args] = command.split(" ");
    const boat = mode === "boat";
    const payload = mode === "goto" ? [...args.slice(0, 3), args[4] ?? "0"].join(" ") : boat ? args.join(" ") : command;
    const deadline = AbortSignal.timeout(Number(seconds ?? 60) * 1000);
    const status = await this.navigate(boat ? "boat" : "goal", payload, AbortSignal.any([signal, deadline]))
      .catch(error => { if (deadline.aborted && !signal.aborted) return "timed out"; throw error; });
    if (status === "timed out") await this.stop();
    const [state] = await this.check(["state"], signal);
    const position = (state.player as Row | undefined)?.block_pos;
    return status === "arrived" ? { ok: true, via: boat ? "horizon" : "baritone", position }
      : { error: (boat ? "Horizon boat" : "Baritone " + mode) + " " + status + ". Check state before continuing.", position };
  }

  private async execute(lines: string[], signal: AbortSignal) {
    const rows: Row[] = [];
    while (rows.length < lines.length) {
      const start = rows.length;
      let end = start;
      while (end < lines.length && !travel.test(lines[end])) end++;
      if (start === end) rows.push(await this.travel(lines[start], signal));
      else rows.push(...await this.run(lines.slice(start, end), signal));
      const last = rows.at(-1)!;
      if (last.error) {
        last.line = rows.length;
        break;
      }
    }
    return rows;
  }

  async play(script: string, inspection: string | undefined, signal: AbortSignal) {
    const lines = scriptLines(script);
    const seen = this.inspection;
    this.inspection = undefined;
    const clicks = lines.filter(line => line.startsWith("click-slot "));
    if (clicks.length) {
      const [before] = await this.check(["screen"], signal);
      if (before.container || inspection || clicks.some(storageClick)) {
        if (!before.container || !seen || seen.id !== inspection || JSON.stringify(before) !== seen.menu
          || clicks.some((line, i) => !line.endsWith(" shift") || line !== lines[i]) || lines.includes("open-inventory"))
          return { completed: 0, failedLine: 1, results: [], error: "Storage changed or missing inspection. Read screen before shift-clicking." };
      }
    }
    const rows = await this.execute(lines, signal);
    for (const [i, row] of rows.entries()) {
      const line = lines[i];
      if (line.startsWith("interact ")) this.opened = row.error ? undefined : line.split(" ").slice(1, 4).map(Number);
      else if (line === "close" || line === "open-inventory" || /^(?:interact-entity|goto|boat|elytra) /.test(line)) this.opened = undefined;
    }
    const last = rows.at(-1)!;
    const failed = typeof last.error === "string";
    const results = rows.map(compact);
    if (failed) return { results, completed: rows.length - 1, failedLine: rows.length, error: last.error };
    const result = { results, completed: rows.length };
    if (lines.at(-1) !== "screen" || !last.container) return result;
    // Remote double and ender chests use a sentinel instead of a single
    // block position. Bind them to the actual block we just interacted with.
    const coords = position.safeParse(last.container).data;
    if (!coords) return result;
    const virtual = coords[0] === -2147483648;
    const pos = virtual ? this.opened : coords;
    if (!pos) return result;
    // A failed follow-up read must not lose the result of an executed
    // transfer or issue a fresh inspection for unverified storage.
    const observation = await this.check(["block " + pos.join(" "), "state"], signal).catch(() => undefined);
    if (!observation?.[0] || typeof observation[1]?.dimension !== "string") return result;
    const [block, state] = observation;
    const storage = storageContents({ ...last, container: pos }, block, String(state.dimension));
    if (!storage || virtual && !storage.container.parts && block.block !== "minecraft:ender_chest") return result;
    if (virtual) results[results.length - 1].container = pos;
    this.inspection = { id: randomUUID(), menu: JSON.stringify(last) };
    return { ...result, ...storage, inspection: this.inspection.id };
  }
}

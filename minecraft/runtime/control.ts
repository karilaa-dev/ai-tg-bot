import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { checkBuild, type BuildCells } from "../../src/minecraft/builder.js";
import { branches, condition } from "../../src/minecraft/automation.js";
import { baritoneActions, localCommands, nativeGameplay, scriptLines, scriptTimeoutMs, storageClick } from "../../src/minecraft/horizon.js";

type Row = Record<string, unknown>;
const separate = /^(?:if|else|end|goto|elytra|boat|boats|baritone|help|type|type-back|break-visible|place-visible)(?: |$)/;

// The installed reference supplies usage and availability, never permission.
export function gameplayCatalog(reference: string) {
  const commands = new Map<string, string>();
  for (const line of reference.split("\n")) {
    const entry = /^\| `(([a-z-]+)[^`]*)` \| [^|]+ \| ([^|]+)/.exec(line);
    if (!entry) continue;
    const [, usage, verb, description] = entry;
    if (nativeGameplay.has(verb))
      commands.set(verb, usage.replaceAll("\\|", "|") + " — " + description.trim());
  }
  commands.set("effects", "effects");
  commands.set("type", "type TEXT in an open sign, book or station");
  commands.set("type-back", "type-back in an open station");
  return commands;
}
const boatScan = z.object({ boats: z.array(z.object({
  id: z.int().positive(), type: z.string().max(96), pos: z.tuple([z.number(), z.number(), z.number()]),
  occupied: z.boolean(), mounted: z.boolean().optional(),
})).max(16) });
const position = z.tuple([z.int(), z.int(), z.int()]);
const buildReport = z.object({
  status: z.enum(["paused", "elapsed", "inactive", "stalled"]), total: z.int().positive().max(4096),
  matched: z.int().nonnegative(), missing: z.int().nonnegative(), occupied: z.int().nonnegative(), unloaded: z.int().nonnegative(),
  samples: z.array(z.object({ pos: position, wanted: z.string(), found: z.string() })).max(6),
});
const profiles = z.array(z.object({
  id: z.int().nonnegative(), uuid: z.string().regex(/^[0-9a-f]{32}$/), name: z.string().regex(/^[a-zA-Z0-9_]{1,16}$/),
  pos: z.tuple([z.number(), z.number(), z.number()]).optional(),
  yaw: z.number().optional(), pitch: z.number().optional(),
  aim: z.object({ pos: position, face: position }).nullish(),
})).max(40);

// Pick the first feet-level cell ahead that clears the player's 0.6-block
// hitbox, including when their feet straddle a boundary at negative coordinates.
function playerView(profile: z.infer<typeof profiles>[number]) {
  if (!profile.pos || profile.yaw === undefined) return;
  const [x, y, z] = profile.pos;
  const index = ((Math.floor(profile.yaw / 90 + 0.5) % 4) + 4) % 4;
  const [dx, dz] = [[0, 1], [-1, 0], [0, -1], [1, 0]][index];
  const facing = ["south", "west", "north", "east"][index];
  const ahead = (v: number, step: number) => Math.floor(v + step * 0.299999) + step;
  return { pos: profile.pos, yaw: profile.yaw, pitch: profile.pitch, aim: profile.aim, facing,
    front: [ahead(x, dx), Math.floor(y + 0.125), ahead(z, dz)] };
}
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

const container = z.object({ container: position, slots: z.array(slot), carried: slot.omit({ slot: true }).nullable() });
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
    if (Array.isArray(values)) copy[key] = values.filter(s => s.item || s.stack);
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

  private commands?: Map<string, string>;
  catalog() {
    return this.commands ??= gameplayCatalog(execFileSync(this.cli, ["help", "--markdown"], { encoding: "utf8", timeout: 5000 }));
  }

  private help(name?: string): Row {
    if (!name) return { commands: [...new Set([...this.catalog().keys(), ...localCommands.keys()])].sort() };
    const usage = localCommands.get(name) ?? this.catalog().get(name);
    const action = baritoneActions.find(a => a.split(" ")[0] === name);
    if (name === "build") return { usage: "baritone build --for SECONDS (1–60) with mc_play.schematic { id, origin:[x,y,z], box?:{from,to} }. Places into air only. Check matched, missing, occupied and unloaded." };
    if (!usage && action) return { usage: "baritone " + action + " --for SECONDS (1–60)" };
    if (!usage) return { error: "Unknown gameplay command. Use help to list commands." };
    return name === "baritone" ? { usage, actions: baritoneActions } : { usage };
  }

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

  private async identifyPlayers(rows: Row[], signal: AbortSignal) {
    const players = rows.flatMap(row => Array.isArray(row.entities) ? row.entities.slice(0, 40) : [])
      .filter(e => e?.type === "minecraft:player" && Number.isSafeInteger(e.id) && e.id >= 0);
    if (!players.length) return;
    const ids = [...new Set(players.map(e => e.id))].slice(0, 40);
    try {
      const response = await this.navigate("goal", "players " + ids.join(" "), AbortSignal.any([signal, AbortSignal.timeout(2000)]));
      const names = new Map(profiles.parse(JSON.parse(response)).map(p => [p.id, p]));
      for (const entity of players) {
        const profile = names.get(entity.id);
        // The native profile is sampled after the script. Preserve pos and
        // distance from each scan, including multiple scans of one player.
        if (profile) Object.assign(entity, { name: profile.name, uuid: profile.uuid, latestView: playerView(profile) });
      }
    } catch {
      // A missing observation must never erase the result of earlier writes.
      signal.throwIfAborted();
    }
  }

  private async travel(line: string, signal: AbortSignal, build?: BuildCells): Promise<Row> {
    if (line === "boats") {
      try {
        const reply = await this.navigate("boat", "list", AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        return boatScan.parse(JSON.parse(reply));
      } catch {
        signal.throwIfAborted();
        return { error: "Horizon boat scan failed. Check state before continuing." };
      }
    }
    const work = line.startsWith("baritone ");
    const [command, seconds] = line.split(work ? " --for " : " --timeout ");
    const [mode, ...args] = command.split(" ");
    const boat = mode === "boat";
    const building = work && args[0] === "build";
    const payload = building ? "baritone " + seconds + " build " + JSON.stringify(build)
      : work ? ["baritone", seconds, ...args].join(" ")
      : mode === "goto" ? [...args.slice(0, 3), args[4] ?? "0"].join(" ") : boat ? args.join(" ") : command;
    const deadline = AbortSignal.timeout(Number(seconds ?? 60) * 1000 + (work ? 2000 : 0));
    const status = await this.navigate(boat ? "boat" : "goal", payload, AbortSignal.any([signal, deadline]))
      .catch(error => { if (deadline.aborted && !signal.aborted) return "timed out"; throw error; });
    if (status === "timed out") await this.stop();
    const [state] = await this.check(["state"], signal);
    const position = (state.player as Row | undefined)?.block_pos;
    if (building && (status.startsWith("{") || ["inactive", "elapsed", "paused", "stalled", "arrived"].includes(status))) {
      try {
        const result = buildReport.parse(JSON.parse(status));
        if (result.total !== build?.length || result.matched + result.missing + result.occupied + result.unloaded !== result.total)
          throw new Error();
        // A correctly named block with the wrong orientation still needs
        // attention. Restore the requested properties from the trusted slice.
        for (const sample of result.samples) {
          const cell = build.find(([pos]) => pos.every((value, i) => value === sample.pos[i]));
          if (!cell) throw new Error();
          if (!cell[1].startsWith("legacy:")) sample.wanted = cell[1];
        }
        return { via: "baritone", ...result, position };
      } catch {
        return { error: "Incomplete builder report. Check the world before continuing.", position };
      }
    }
    if (work && status === "invalid" && args[0] === "follow" && args[1] === "player")
      return { error: "No matching player in range. Check entities 64 minecraft:player before following by name.", position };
    if (work && (status === "inactive" || status === "elapsed")) return { via: "baritone", status, position };
    // A flight error stops the rest of the script, including any planned
    // state check. Preserve the observation even for a file-backed script.
    const flight = mode === "elytra" ? state.player as Row | undefined : undefined;
    if (status !== "arrived" && (flight?.fall_flying || flight?.on_ground === false))
      return { error: "Baritone elytra " + status + ". Still airborne. Check state and prioritize a safe landing before walking.",
        position, on_ground: flight.on_ground, fall_flying: flight.fall_flying };
    return status === "arrived" ? { ok: true, via: boat ? "horizon" : "baritone", position }
      : { error: (boat ? "Horizon boat" : "Baritone " + (work ? args[0] : mode)) + " " + status + ". Check state before continuing.", position };
  }

  // Inspect before editing. Only skip known failures that precede a write.
  // A lost response, changed aim during mining or rejected placement stops
  // the script exactly as it would for the ordinary break/place commands.
  private async editVisible(line: string, signal: AbortSignal): Promise<Row> {
    const [verb, x, y, z, item, extra] = line.split(" ");
    const pos = [x, y, z].map(Number);
    const coords = [x, y, z].join(" ");
    const mine = verb === "break-visible";
    const expected = mine ? [item, extra].filter(Boolean).join(" ") : "air";
    const check = condition("if block " + coords + " " + expected);
    const [observed] = await this.run([check.command], signal);
    if (observed.error) return observed;
    const match = check.test(observed);
    if (match === undefined) return { pos, error: "Cannot verify the target block." };
    if (!match) return { pos, skipped: true, found: observed.state };
    if (typeof observed.state !== "string" || !/^[a-z0-9_:,=\[\].-]+$/.test(observed.state))
      return { pos, error: "Cannot verify the target state." };
    const guard = " --toybox-state=" + observed.state;
    const changed = { pos, skipped: true, reason: "target changed before edit" };
    if (mine) {
      const [aim, result] = await this.run(["look-at block " + coords, "break " + coords + guard], signal);
      if (aim.error) {
        if (/^(?:no face of block .* is visible from here|block .* out of reach)/.test(String(aim.error)))
          return { pos, skipped: true, reason: "hidden or out of reach" };
        return aim;
      }
      if (result?.error === "Toybox target changed before edit") return changed;
      if (result?.error) return result;
      if (result?.ok !== true) return { pos, error: "Cannot confirm the break. Inspect the block before continuing." };
      return { pos, ok: true, block: result.block, drops: result.drops, left: result.items_left_on_ground };
    }
    const [row] = await this.run(["place " + coords + " --item " + item + (extra ? " --sneak" : "") + guard], signal);
    if (row.error === "Toybox target changed before edit") return changed;
    if (String(row.error).startsWith("no visible face to place "))
      return { pos, skipped: true, reason: "no reachable support" };
    if (!row.error && row.ok !== true) return { pos, error: "Cannot confirm placement. Inspect the block before continuing." };
    return row;
  }

  private async execute(lines: string[], signal: AbortSignal, build?: BuildCells) {
    const rows: Row[] = [];
    const jumps = branches(lines);
    while (rows.length < lines.length) {
      signal.throwIfAborted();
      const start = rows.length;
      let end = start;
      while (end < lines.length && !separate.test(lines[end])) end++;
      const line = lines[start];
      if (end > start) rows.push(...await this.run(lines.slice(start, end).map(l => l.replace(/^horizon /, "")), signal));
      else if (/^(?:break|place)-visible /.test(line)) rows.push(await this.editVisible(line, signal));
      else if (line.startsWith("if ") || line === "else") {
        let take = false;
        if (line.startsWith("if ")) {
          const check = condition(line);
          const [observed] = await this.run([check.command], signal);
          const value = check.test(observed);
          if (value === undefined || observed.error) {
            rows.push({ error: observed.error || "Could not verify condition. Inspect the world.", line: start + 1 });
            break;
          }
          take = value;
          rows.push({ condition: value });
        } else rows.push({ skipped: true });
        if (!take) while (rows.length < jumps.get(start)!) rows.push({ skipped: true });
      } else if (line === "end") rows.push({ end: true });
      else if (line.startsWith("help")) rows.push(this.help(line.split(" ")[1]));
      else if (line.startsWith("type")) {
        const [current] = await this.check(["screen"], signal);
        const editors = line === "type-back" ? ["station"] : ["sign", "book", "station"];
        if (!editors.includes(String(current.screen))) rows.push({ error: "Open a sign, book or station editor first." });
        else rows.push(...await this.run([line === "type-back" ? line : "type " + JSON.stringify(line.slice(5))], signal));
      } else rows.push(await this.travel(line, signal, build));
      const last = rows.at(-1)!;
      if (last.error) {
        last.line = rows.length;
        break;
      }
    }
    return rows;
  }

  async play(script: string, inspection: string | undefined, signal: AbortSignal, build?: BuildCells) {
    const lines = scriptLines(script, this.catalog());
    checkBuild(lines, build);
    const seen = this.inspection;
    this.inspection = undefined;
    const clicks = lines.filter(line => line.startsWith("click-slot "));
    if (clicks.length) {
      const [before] = await this.check(["screen"], signal);
      if (before.container || inspection || clicks.some(storageClick)) {
        if (!before.container || !seen || seen.id !== inspection || JSON.stringify(before) !== seen.menu
          || clicks.some((line, i) => line !== lines[i]) || lines.includes("open-inventory"))
          return { completed: 0, failedLine: 1, results: [], error: "Storage changed or missing inspection. Read screen before clicking, then start with the slot clicks." };
      }
    }
    let rows: Row[];
    let released = true;
    try {
      rows = await this.execute(lines, signal, build);
    } finally {
      // A failed line can skip a matching key-up or mouse-up.
      if (lines.some(l => /^(?:key|mouse|hold) /.test(l))) {
        try { await this.check(["release"], AbortSignal.timeout(2000)); }
        catch { released = false; }
      }
    }
    for (const [i, row] of rows.entries()) {
      const line = lines[i];
      if (row.skipped) continue;
      if (line.startsWith("interact ")) this.opened = row.error ? undefined : line.split(" ").slice(1, 4).map(Number);
      else if (line === "close" || line === "open-inventory" || /^(?:interact-entity|goto|boat|elytra|horizon|baritone|key|mouse|use-item|hold)\b/.test(line)) this.opened = undefined;
    }
    const last = rows.at(-1)!;
    const failed = typeof last.error === "string";
    const results = rows.map(compact);
    await this.identifyPlayers(results, signal);
    const result = failed
      ? { results, completed: rows.length - 1, failedLine: rows.length, error: last.error }
      : { results, completed: rows.length };
    if (!released) return { ...result, cleanupError: "Input release failed. Verify state before continuing. Do not replay completed actions." };
    if (failed) return result;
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

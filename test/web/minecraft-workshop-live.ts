// Opt-in Calcite integration. Only the fixture has console access. Exercise
// exactly the same Horizon scripts, Baritone goals and menus as Terra.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexCredentials } from "../../src/codex/credentials.js";
import { loadTestConfig } from "../../src/config.js";
import { agents, type Call } from "../../src/minecraft/agents.js";
import { scriptLines } from "../../src/minecraft/horizon.js";
import type { placements } from "../../src/minecraft/litematic.js";
import { MinecraftService } from "../../src/minecraft/service.js";
import { MinecraftStore } from "../../src/minecraft/store.js";
import type { InventorySlot } from "../../src/minecraft/types.js";
import { workshop } from "../helpers/calcite.js";
import { testArch, testRoom } from "../helpers/litematic.js";
import { testSetup, calciteProvider, calciteAddress } from "../helpers/minecraft.js";

const useAgents = process.argv.includes("--agents");
const only = process.argv.find(arg => arg.startsWith("--only="))?.slice(7) ?? (useAgents ? "arch" : undefined);
const cases = ["arch", "craft", "farm", "recovery", "hostile", ...(useAgents ? [] : ["mob", "storage", "drop", "baritone", "builder", "room", "automation", "boat", "elytra"])];
assert(!only || cases.includes(only), "Choose --only=" + cases.join("|"));
const missingFood = process.argv.includes("--missing-food");
assert(!missingFood || only === "recovery");
const area = await workshop();
const root = await mkdtemp(join(tmpdir(), "mc-workshop-"));
const store = new MinecraftStore(root, 64 * 1024 ** 2);
const setup = testSetup(store);
const config = loadTestConfig({ CODEX_AUTH_FILE: undefined, CODEX_AUTH_DIR: root, FILE_STORAGE_PATH: root, OPENAI_API_KEY: undefined });
const task = { id: "workshop", title: "Test the workshop" };
let generation = 0;
const iron = "minecraft:iron_ingot";
const source = "-352 140 -33", destination = "-344 140 -33", table = "-346 140 -28", pantry = "-337 141 -33";
const opponents = ["zombie", "skeleton"] as const;
const crops = ["wheat", "carrots", "potatoes", "beetroots"];
const harvest = ["wheat", "carrot", "potato", "beetroot"].map(id => "minecraft:" + id);

type Slot = InventorySlot & { durability_left?: number };
interface Inventory { main: Slot[]; hotbar: Slot[]; armor: Slot[]; offhand: Slot; counts: Record<string, number> }
interface Screen { slots: Slot[]; carried: unknown; craft_size: number }
interface Entity { id: number; type: string; pos: number[]; health: number }
interface Plan {
  completed: number; results: unknown[]; failedLine?: number; error?: string;
  inspection?: string; storage?: Slot[]; container?: { pos: number[] };
}

// The live agent test is confined to the disposable platform. Validate every
// line before forwarding the script, including the target of each write.
let checkedGear = false;
let round = 0;
let target: number | undefined;
let spawned = false;
let batched = false;
function guard(line: string) {
  const [op, ...args] = line.split(" ");
  const basic = ["state", "inventory", "screen", "looking-at", "block", "blocks", "find-block", "entities", "wait", "sleep", "close", "select"];
  if (basic.includes(op)) return;
  if (op === "hunt" || op === "attack") {
    assert(only === "hostile" && target !== undefined && Number(args[0]) === target, "Use the scanned test opponent");
    return;
  }
  if (op === "goto") {
    const [x,y,z] = args.map(Number);
    assert(only !== "craft" && y >= 140 && y <= 142 && z >= -35 && z <= -25);
    if (only === "hostile") assert(x >= -337 && x <= -317 && z >= -34 && z <= -26);
    else assert(x >= -353 && x <= (only === "recovery" ? -329 : -336));
    return;
  }
  if (op === "interact") {
    const pos = args.slice(0, 3).join(" ");
    assert(only === "arch" && [source, destination].includes(pos) || only === "craft" && pos === table ||
      only === "farm" && (pos === pantry || /^-3(?:4[01]|3[89]) 140 -33$/.test(pos)));
    return;
  }
  if (op === "place" || op === "break") {
    const [x,y,z] = args.map(Number);
    assert(only === "arch" && op === "place" && x >= -349 && x <= -347 && y >= 140 && y <= 142 && z === -32 ||
      only === "farm" && x >= -341 && x <= -338 && y === 141 && z === -33);
    return;
  }
  if (op === "use-item") assert.equal(only, "recovery");
  else if (op === "collect") assert(["farm", "hostile", "recovery"].includes(only!));
  else assert(["click-slot", "open-inventory"].includes(op) && only !== "hostile", "Unexpected action " + op);
}

const service = new MinecraftService(store, setup, calciteProvider(root),
  useAgents ? (id, host, saved) => agents(config, new CodexCredentials(config), id, {
    ...host,
    async handle(call, signal) {
      if (call.tool === "mc_route" && only === "recovery") {
        const route = await host.handle(call, signal);
        if (Array.isArray(route) && route.some(row => row.inventoryBeforeDeath)) checkedGear = true;
        return route;
      }
      if (call.tool !== "mc_play") return host.handle(call, signal);
      if (typeof call.args.script !== "string") throw new Error("Use inline scripts in the local test world.");
      const lines = scriptLines(call.args.script);
      lines.forEach(guard);
      // Spawn just before the first scan, so the agent's thinking time
      // before the round cannot affect the fight.
      if (only === "hostile" && !spawned && round < opponents.length && lines.some(line => /^entities\b/.test(line))) {
        await area.opponent(opponents[round]);
        spawned = true;
        await delay(500);
      }
      const result = await host.handle(call, signal) as Plan;
      if (result.completed > 1) batched = true;
      if (only === "hostile" && spawned) {
        for (const [i, line] of lines.slice(0, result.completed).entries()) {
          if (/^entities\b/.test(line)) {
            const { entities } = result.results[i] as { entities: Entity[] };
            target ??= entities.find(e => e.type === "minecraft:" + opponents[round])?.id;
          }
          if (/^hunt /.test(line) && (result.results[i] as { gone: boolean }).gone) {
            await delay(1250);
            console.log("PASS", opponents[round++], "defeated, HP", await area.verifyDuel());
            target = undefined;
            spawned = false;
            break;
          }
        }
      }
      return result;
    },
  }, saved) : () => ({
    async send() {}, async stop() {}, async close() {}, async reply() { return ""; }, busy: false,
  }), async id => id === 42);
const invoke = (input: Call) => service.handle(42, input, AbortSignal.timeout(82_000));
const run = (lines: string[], inspection?: string) => invoke({ tool: "mc_play",
  args: { task: task.id, generation, script: lines.join("\n"), inspection } }) as Promise<Plan>;
async function play(lines: string[], inspection?: string) {
  const plan = await run(lines, inspection);
  if (plan.error) throw new Error("Line " + plan.failedLine + " (" + lines[plan.failedLine! - 1] + ") " + plan.error);
  assert.equal(plan.completed, lines.length);
  assert.equal(plan.results.length, lines.length);
  for (const [i, line] of lines.entries()) {
    if (/^(goto|elytra|boat) /.test(line)) assert.equal((plan.results[i] as { via: string }).via, line.startsWith("boat ") ? "horizon" : "baritone");
  }
  return plan;
}

async function observe() {
  const [state, inventory] = (await play(["state", "inventory"])).results as [
    { player: { position: number[]; health: number } }, Inventory,
  ];
  const slots = [...inventory.hotbar, ...inventory.main, ...inventory.armor, inventory.offhand].filter(s => s.item);
  return { ...state.player, slots, counts: inventory.counts };
}

function opened(plan: Plan) {
  assert(plan.inspection && plan.storage && plan.container, "Expected an open storage container");
  const { slots, carried } = plan.results.at(-1) as Screen;
  assert.equal(carried, null);
  return { inspection: plan.inspection, storage: plan.storage, pos: plan.container.pos, slots };
}
type Chest = ReturnType<typeof opened>;
async function inspect(pos: string, stand?: string) {
  const [x,y,z] = pos.split(" ").map(Number);
  const goal = stand ?? [x, y, z + (pos === pantry ? 1 : 2)].join(" ");
  const chest = opened(await play(["close", "goto " + goal + " --timeout 15", "interact " + pos, "wait 4", "screen"]));
  assert.equal(chest.pos.join(" "), pos);
  return chest;
}

function stack(chest: Chest, item: string, fromPlayer = false) {
  const slot = chest.slots.find(s => s.item === item && (fromPlayer ? s.slot < 36 : s.slot >= 300));
  assert(slot, "Missing " + item);
  return slot;
}
async function shift(chest: Chest, ...slots: Slot[]) {
  const lines = slots.map(s => "click-slot " + s.slot + " shift");
  const next = opened(await play([...lines, slots.length > 5 ? "wait 20" : "wait 5", "screen"], chest.inspection));
  assert.notEqual(next.inspection, chest.inspection);
  return next;
}

async function warehouse() {
  const start = await inspect(source);
  assert.equal(start.storage.length, 3);
  const carried = await shift(start, stack(start, iron));
  assert.equal(stack(carried, iron, true).count, 23);
  const dest = await inspect(destination);
  const deposited = await shift(dest, stack(dest, iron, true));
  assert(!deposited.slots.some(s => s.slot < 36));
  await verifyWarehouse();
}
async function verifyWarehouse() {
  const totals = (chest: Chest) => chest.storage.filter(s => s.item === iron).map(s => s.count);
  assert.deepEqual(totals(await inspect(destination)), [64, 14]);
  assert.deepEqual(totals(await inspect(source)), []);
  const stock = await invoke({ tool: "mc_storage", args: { item: iron } }) as { totals: unknown[] };
  assert.deepEqual(stock.totals, [{ item: iron, stored: 78 }]);
  console.log("PASS moved 23 iron and verified both chests and the ledger");
}
async function packedStorage() {
  const initial = await inspect(source);
  const expected = stack(initial, iron);
  assert.equal(expected.slot, 302);
  await area.changeIronCount(18);
  await assert.rejects(shift(initial, expected), /changed|inspection/i);
  assert.deepEqual((await observe()).slots, []);
  assert.equal(stack(await inspect(source), iron).count, 18);
  await area.changeIronCount(23);
  const current = await inspect(source);
  await assert.rejects(shift(initial, expected), /inspection/i);
  const split = opened(await play(["click-slot 302", "click-slot 0 right", "click-slot 302", "wait 5", "screen"], current.inspection));
  assert.equal(stack(split, iron, true).count, 1);
  assert.equal(stack(split, iron).count, 22);
  const reopened = await inspect(source);
  assert.equal(stack(reopened, iron, true).count, 1);
  assert.equal(stack(reopened, iron).count, 22);
  console.log("PASS withdrew one ingot from a stack of 23 and confirmed both counts after reopening");
  const carried = await shift(reopened, stack(reopened, iron));
  assert.equal(stack(carried, iron, true).count, 23);

  await area.packedStorage();
  await assert.rejects(inspect(destination), /open|container|storage|blocked|timed out/i);
  await area.unblockStorage();
  const left = "-343 140 -33";
  const first = await inspect(destination);
  assert.equal(first.storage.length, 54);
  const refreshed = await inspect(left);
  const deposit = (chest: Chest) => shift(chest, stack(chest, iron, true));
  await assert.rejects(deposit(first), /inspection/i);
  const partial = await deposit(refreshed);
  assert.equal(stack(partial, iron).count, 64);
  assert.equal(stack(partial, iron, true).count, 21);
  const full = await deposit(partial);
  assert.equal(stack(full, iron, true).count, 21);
  // Keep one slot for the partial iron stack, then repeat with an empty
  // inventory. Reopen after each batch to confirm the server's counts.
  async function roundTrip(capacity: 35 | 36) {
    const bricks = "minecraft:stone_bricks";
    const verify = (chest: Chest, carried: number) => {
      const stone = chest.slots.filter(s => s.item === bricks);
      assert.equal(stone.length, 53);
      assert(stone.every(s => s.count === 64));
      assert.equal(stone.filter(s => s.slot < 36).length, carried);
      assert.equal(chest.storage.filter(s => s.item === bricks).length, 53 - carried);
      const remaining = chest.slots.find(s => s.slot < 36 && s.item === iron);
      assert.equal(remaining?.count ?? 0, capacity === 35 ? 21 : 0);
      assert.equal(stack(chest, iron).count, 64);
    };
    const packed = await inspect(destination);
    verify(packed, 0);
    const outgoing = packed.slots.filter(s => s.slot >= 300 && s.item === bricks).slice(0, capacity);
    assert.equal(outgoing.length, capacity);
    verify(await shift(packed, ...outgoing), capacity);
    const loaded = await inspect(destination);
    verify(loaded, capacity);
    const returning = loaded.slots.filter(s => s.slot < 36 && s.item === bricks);
    verify(await shift(loaded, ...returning), 0);
    verify(await inspect(destination), 0);
    console.log("PASS moved", capacity, "full stacks in one script each way, confirmed", capacity * 64, "blocks");
  }
  await roundTrip(35);
  await deposit(await inspect(source));
  assert.deepEqual((await observe()).slots, []);
  assert.equal(stack(await inspect(source), iron).count, 21);
  await roundTrip(36);
  assert.deepEqual((await observe()).slots, []);
  const stock = await invoke({ tool: "mc_storage", args: { item: iron } }) as { totals: unknown[] };
  assert.deepEqual(stock.totals, [{ item: iron, stored: 85 }]);
  console.log("PASS changed contents, stale inspection, blocked lid, partial and full transfers, 85 iron accounted for");
}
async function arch() {
  await service.send(42, { requestId: crypto.randomUUID(), text: "Build this arch.",
    files: [new File([new Uint8Array(testArch())], "arch.litematic")] });
  const file = (await service.snapshot(42)).files[0];
  const plan = await invoke({ tool: "mc_read", args: { id: file.id, view: "blocks" } }) as ReturnType<typeof placements>;
  assert.equal(plan.blocks.length, 7);
  const chest = await inspect(source);
  const materials = [...new Set(plan.blocks.map(b => b.block))];
  const taken = await shift(chest, ...materials.map(item => stack(chest, item)));
  assert.deepEqual(taken.storage, []);
  if (only === "builder") {
    const action = () => invoke({ tool: "mc_play", args: {
      task: task.id, generation, script: "baritone build --for 35\nwait 8\ninventory",
      schematic: { id: file.id, origin: [-349, 140, -32] },
    } }) as Promise<Plan>;
    await play(["close", "goto -348 141 -29 --timeout 15"]);
    console.log("Builder stock", (await observe()).slots.map(s => [s.slot, s.item, s.count]));
    // Check the real file ID through the service and relay twice. A
    // finished schematic must consume no extra stock or start demolition.
    for (let i = 0; i < 2; i++) {
      const result = await action();
      assert(!result.error, result.error);
      assert.equal(result.completed, 3);
      const report = result.results[0] as Record<string, unknown>;
      console.log("Builder report", JSON.stringify(report), "remaining", (result.results[2] as Inventory).counts);
      assert.equal(report.via, "baritone");
      assert.equal(report.matched, 7);
      assert.equal(report.missing, 0);
      assert.equal(report.occupied, 0);
      assert.deepEqual((result.results[2] as Inventory).counts, {});
    }
    return verifyArch();
  }
  // Baritone must reach the step before any of the seven placements begin.
  const commands = plan.blocks.map(({ pos: [x, y, z], block }) =>
    "place " + [-349 + x, 140 + y, -32 + z].join(" ") + " --item " + block);
  await play(["close", "goto -348 141 -29 --timeout 15", ...commands, "inventory"]);
  await verifyArch();
}
async function verifyArch() {
  const points = Array.from({ length: 9 }, (_, i) => [-349 + i % 3, 140 + Math.floor(i / 3), -32]);
  const [scan, ...cells] = (await play(["close", "blocks -347 142 -32 -349 140 -32",
    ...points.map(p => "block " + p.join(" "))])).results.slice(1) as [
      { blocks: [number, number, number, string][] }, ...{ block: string; loaded: boolean }[],
    ];
  assert.equal(scan.blocks.length, 7);
  for (const [i, p] of points.entries()) {
    const value = scan.blocks.find(row => row.slice(0, 3).join() === p.join())?.[3] ?? "minecraft:air";
    assert(cells[i].loaded);
    assert.equal(cells[i].block, value);
    assert.equal(value, i >= 6 ? "minecraft:oak_planks" : i % 3 === 1 ? "minecraft:air" : "minecraft:stone_bricks");
  }
  assert.deepEqual((await observe()).slots, []);
  assert.deepEqual((await inspect(source)).storage, []);
  await play(["close"]);
  console.log("PASS built and verified all seven schematic blocks and both air spaces");
}

async function crafting() {
  await area.ingredients();
  const make = async (open: string, grid: [string, number[]][], item: string, count: number) => {
    const menu = (await play([open, "wait 4", "screen"])).results.at(-1) as Screen;
    assert.equal(menu.craft_size, open === "open-inventory" ? 2 : 3);
    const clicks = grid.flatMap(([ingredient, cells]) => {
      const supply = menu.slots.find(s => s.slot < 36 && s.item === "minecraft:" + ingredient);
      assert(supply && supply.count > cells.length);
      const pick = "click-slot " + supply.slot;
      return [pick, ...cells.map(cell => "click-slot " + (100 + cell) + " right"), pick];
    });
    const filled = (await play([...clicks, "wait 5", "screen"])).results.at(-1) as Screen;
    assert.equal(filled.carried, null);
    const result = filled.slots.find(s => s.slot === 200);
    assert.equal(result?.item, "minecraft:" + item);
    assert.equal(result?.count, count);
    const inventory = (await play(["click-slot 200 shift", "wait 5", "close", "inventory"])).results.at(-1) as Inventory;
    assert.equal(inventory.counts["minecraft:" + item], count);
  };
  await make("open-inventory", [["coal", [0]], ["stick", [2]]], "torch", 4);
  await make("interact " + table, [["oak_planks", [0,1,2,3,5,6,7,8]]], "chest", 1);
  await area.verifyCraft();
  console.log("PASS verified the 2×2 and 3×3 recipes before taking each output and checked final counts on Calcite");
}
async function farming() {
  await area.crops();
  const seeds = ["wheat_seeds", "carrot", "potato", "beetroot_seeds"];
  for (const [i, kind] of crops.entries()) {
    const x = -341 + i;
    const pos = x + " 141 -33";
    const block = (await play(["goto " + x + " 141 -32", "break " + pos, "select " + seeds[i],
      "interact " + x + " 140 -33 up", "wait 5", "block " + pos])).results.at(-1) as { block: string; state: string };
    assert.equal(block.block, "minecraft:" + kind);
    assert.match(block.state, /age=0/);
  }
  await play(["wait 15", "collect 6", "inventory", "entities 6 minecraft:item"]);
  const food = await inspect(pantry);
  const stacks = harvest.map(item => stack(food, item, true));
  for (const item of stacks) assert(item.count > (["minecraft:potato", "minecraft:carrot"].includes(item.item) ? 1 : 0));
  await shift(food, ...stacks);
  await verifyCrops();
}
async function verifyCrops() {
  const confirmed = await inspect(pantry);
  const cells = (await play(["close", ...crops.map((_, i) => "block " + (-341 + i) + " 141 -33")])).results.slice(1) as
    { block: string; state: string }[];
  for (const [i, kind] of crops.entries()) {
    assert.equal(cells[i].block, "minecraft:" + kind);
    const age = Number(/age=(\d+)/.exec(cells[i].state)?.[1]);
    assert(age < (kind === "beetroots" ? 3 : 7));
  }
  assert.deepEqual(confirmed.storage.map(s => s.item).sort(), [...harvest].sort());
  console.log("PASS crops replanted and harvest deposited", JSON.stringify(confirmed.storage));
}

async function hunt(kind: string, sword: string) {
  const query = "entities 16 minecraft:" + kind;
  const scan = (await play(["select " + sword, query])).results.at(-1) as { entities: Entity[] };
  const [mob] = scan.entities;
  assert.equal(scan.entities.length, 1);
  assert(mob.health > 0 && mob.type === "minecraft:" + kind);
  const [x,y,z] = mob.pos;
  assert(x >= -338 && x < -316 && y >= 140 && y < 144 && z >= -35 && z < -25);
  const result = await play(["hunt " + mob.id + " --timeout 24", "wait 25", "collect 6", query, "inventory"]);
  const fight = result.results[0] as { hits: number; gone: boolean };
  assert(fight.gone && fight.hits > 0);
  const after = result.results[3] as { entities: Entity[] };
  assert(!after.entities.some(m => m.id === mob.id));
  return result.results[4] as Inventory;
}
async function hostile() {
  await area.arena();
  for (let i = 0; i < 3; i++) for (const kind of opponents) {
    const sword = "minecraft:iron_sword";
    const remaining = (slots: Slot[]) => slots.find(s => s.item === sword)!.durability_left!;
    const before = remaining((await observe()).slots);
    await area.opponent(kind);
    await delay(2100);
    const inventory = await hunt(kind, sword);
    assert(remaining(inventory.hotbar) < before);
    console.log("PASS round", i + 1, kind, "defeated, HP", await area.verifyDuel());
  }
}
async function livestock() {
  await area.pen();
  const beef = "minecraft:beef", leather = "minecraft:leather";
  for (let i = 0; i < 3; i++) {
    const before = (await observe()).counts[beef] ?? 0;
    await area.spawnCow();
    const after = await hunt("cow", "netherite_sword");
    assert(after.counts[beef] > before);
  }
  const supply = "-334 140 -32", stand = "-332 140 -32";
  const chest = await inspect(supply, stand);
  const loot = chest.slots.filter(s => s.slot < 36 && (s.item === beef || s.item === leather));
  await shift(chest, ...loot);
  assert(stack(await inspect(supply, stand), beef).count >= 3);
  await play(["close"]);
  console.log("PASS three test mobs cleared, loot collected and stored");
}

function droppedItems(scan: unknown) {
  const { entities } = scan as { entities: { item: { item: string; count: number } }[] };
  return entities.map(({ item }) => [item.item, item.count]).sort();
}

async function dropping() {
  const help = (await play(["help", "help drop", "help baritone"])).results;
  const { commands } = help[0] as { commands: string[] };
  for (const name of ["drop", "select", "key", "mouse", "menu", "baritone", "horizon"]) assert(commands.includes(name));
  for (const name of ["launch", "session", "logs", "tp", "chat", "command", "script", "options", "mount-menu"]) assert(!commands.includes(name));
  assert.match((help[1] as { usage: string }).usage, /drop \[all\]/);
  await area.dropSupplies();
  const map = "minecraft:filled_map", bricks = "minecraft:stone_bricks";
  assert.deepEqual((await observe()).counts, { [map]: 2, [bricks]: 64 });
  // Throw in opposite directions and wait past the pickup delay.
  const { results } = await play(["look 90 0", "select 1", "wait 2", "drop", "wait 6", "inventory",
    "look -90 0", "select 2", "wait 2", "drop all", "wait 45", "inventory", "entities 6 minecraft:item"]);
  assert.deepEqual((results[5] as Inventory).counts, { [map]: 1, [bricks]: 64 });
  assert.deepEqual((results[11] as Inventory).counts, { [map]: 1 });
  assert.deepEqual(droppedItems(results[12]), [[map, 1], [bricks, 64]]);
  await area.verifyDrops();
  console.log("PASS dropped one filled map and a full stack of 64 bricks, kept the other map");
  return { map, bricks };
}

async function room() {
  await area.room();
  await service.send(42, { requestId: crypto.randomUUID(), text: "Build this room.",
    files: [new File([new Uint8Array(testRoom())], "room.litematic")] });
  const { id } = (await service.snapshot(42)).files[0];
  const expected = new Map<string, string>();
  for (const [y, count] of [15, 15, 16, 25].entries()) {
    if (y) await play(["goto -336 " + (140 + y) + " -29 --timeout 12", "wait 4"]);
    const result = await invoke({ tool: "mc_play", args: {
      task: task.id, generation, script: "baritone build --for 45\nwait 8\nblocks -340 140 -34 -334 144 -28",
      schematic: { id, origin: [-339, 140, -33], box: { from: [0, y, 0], to: [4, y, 4] } },
    } }) as Plan;
    assert(!result.error, result.error);
    const [report, , scan] = result.results as [{ total: number; matched: number }, unknown, { blocks: [number, number, number, string][] }];
    console.log("Course", y, JSON.stringify(report));
    assert.equal(report.total, count);
    assert.equal(report.matched, count);
    // Verify the doorway, interior and one-block perimeter after every course.
    // A duplicated click can leave a stray block outside the schematic.
    for (let z = -33; z <= -29; z++) for (let x = -339; x <= -335; x++) {
      const cell = [x, 140 + y, z].join();
      if (y === 3) expected.set(cell, "minecraft:oak_planks");
      else if (x === -339 || x === -335 || z === -33 || (z === -29 && (x !== -337 || y === 2)))
        expected.set(cell, "minecraft:stone_bricks");
    }
    assert.deepEqual(new Map(scan.blocks.map(([x, h, z, name]) => [[x, h, z].join(), name])), expected);
  }
  assert.deepEqual((await observe()).counts, {});
  console.log("PASS 71 blocks in four layers, clear doorway and no stray blocks");
}

async function automation() {
  await area.mangroves();
  const scan = "blocks -344 140 -30 -344 140 -26";
  const log = "minecraft:mangrove_log", glass = "minecraft:glass";
  const counts = (row: unknown) => (row as { counts: Record<string, number> }).counts;
  const mining = await play(["select diamond_axe", "baritone mine 2 mangrove_log --for 4", scan,
    "baritone mine 6 mangrove_log --for 20", scan, "wait 12", "inventory"]);
  assert.deepEqual(counts(mining.results[2]), { [log]: 4, [glass]: 1 });
  assert.deepEqual(counts(mining.results[4]), { [glass]: 1 });
  // All four targets are gone. Collect a stray drop instead of mining more.
  const stock = counts(mining.results[6])[log] < 6
    ? (await play(["baritone pickup mangrove_log --for 6", "wait 12", "inventory"])).results[2] : mining.results[6];
  assert.equal(counts(stock)[log], 6);
  console.log("PASS native mine counted two existing logs and gathered four more");

  const changes = await play(["goto -343 140 -28 --timeout 10",
    "place-visible -344 140 -27 dirt", "place-visible -344 140 -26 dirt",
    "break-visible -344 140 -26 dirt", "break-visible -344 140 -27 dirt", "wait 5", scan]);
  for (const i of [2, 3]) assert.equal((changes.results[i] as { skipped: boolean }).skipped, true);
  for (const i of [1, 4]) assert.equal((changes.results[i] as { ok: boolean }).ok, true);
  assert.deepEqual(counts(changes.results[6]), { [glass]: 1 });
  // The broken dirt can land out of pickup range. Recover it before moving
  // to the field so the farm test starts with only its own drops.
  const recovered = await play(["baritone pickup dirt --for 6", "wait 12", "inventory", "entities 10 minecraft:item"]);
  assert.equal(counts(recovered.results[2])["minecraft:dirt"], 4);
  assert.deepEqual(droppedItems(recovered.results[3]), []);
  console.log("PASS guarded edits skipped glass and recovered the dirt after breaking it");

  await area.crops(true);
  const row = "blocks -341 141 -33 -338 141 -33";
  const farm = await play([row, "baritone farm 6 --for 15", "wait 10", row, "inventory", "entities 24 minecraft:item"]);
  const wheat = (value: unknown) => (value as { blocks: [number, number, number, string][] }).blocks.map(b => b[3]);
  assert.deepEqual(wheat(farm.results[0]), Array(4).fill("minecraft:wheat[age=7]"));
  assert.equal(wheat(farm.results[3]).length, 4);
  assert(wheat(farm.results[3]).every(b => /^minecraft:wheat\[age=[0-6]\]$/.test(b)));
  assert.equal(counts(farm.results[4])["minecraft:wheat"], 4);
  assert.equal(counts(farm.results[4])["minecraft:beetroot"], 1);
  assert.equal(counts(farm.results[4])["minecraft:carrot"], undefined);
  assert.deepEqual(droppedItems(farm.results[5]), [["minecraft:carrot", 1]]);
  console.log("PASS native farm harvested, replanted and collected only in-range drops, including floating items");
}

async function baritonePickup() {
  const { map, bricks } = await dropping();
  const { results } = await play(["baritone pickup stone_bricks --for 5", "wait 12", "entities 12 minecraft:item"]);
  const job = results[0] as { via: string; status: string };
  assert.equal(job.via, "baritone");
  assert(["inactive", "elapsed"].includes(job.status));
  assert.deepEqual(droppedItems(results[2]), [[map, 1]]);
  const picked = await observe();
  assert.deepEqual(picked.counts, { [map]: 1, [bricks]: 64 });

  // A matching item appearing later must not reactivate the old process.
  const check = await play(["look -90 0", "select stone_bricks", "wait 2", "drop", "wait 60", "entities 12 minecraft:item"]);
  const idle = await observe();
  assert(Math.hypot(...idle.position.map((n, i) => n - picked.position[i])) < 0.1, "Movement continued after pickup");
  assert.deepEqual(idle.counts, { [map]: 1, [bricks]: 63 });
  assert.deepEqual(droppedItems(check.results.at(-1)), [[map, 1], [bricks, 1]]);
  const back = await play(["horizon goto -348 140 -28 --direct --timeout 5", "wait 8", "inventory"]);
  assert.equal((back.results[0] as { arrived: boolean }).arrived, true);
  assert.deepEqual((back.results[2] as Inventory).counts, idle.counts);
  console.log("PASS Baritone picked up only the requested stack, stayed idle and yielded to Horizon goto");

  // A one-second slice cannot cover 28 blocks. Verification in the same
  // script must still run and ordinary travel must still wait for arrival.
  const timed = await play(["baritone goto -320 140 -28 --for 1", "state", "goto -348 140 -28 --timeout 10"]);
  assert.equal((timed.results[0] as { status: string }).status, "elapsed");
  assert((timed.results[1] as { player: unknown }).player);
  assert.equal((timed.results[2] as { ok: boolean }).ok, true);
  console.log("PASS timed walk expired and allowed verification and the return walk");
}

async function boating() {
  await area.boat();
  type Scan = { boats: { id: number; type: string; pos: number[]; occupied: boolean }[] };
  const { boats } = (await play(["state", "boats"])).results[1] as Scan;
  assert.equal(boats.length, 1);
  const [boat] = boats;
  assert.equal(boat.type, "minecraft:oak_boat");
  assert.equal(boat.occupied, false);
  const route = await play(["state", "boat " + boat.id + " -332 -30 -322 -29 --timeout 25", "wait 12", "boats"]);
  const arrived = (route.results.at(-1) as Scan).boats.find(b => b.id === boat.id);
  assert(arrived && !arrived.occupied, "Expected the same empty boat on arrival");
  const [player, vehicle] = await area.verifyBoat();
  const distance = ([x,,z]: number[]) => Math.hypot(x + 321.5, z + 28.5);
  assert(distance(vehicle) <= 4 && distance(arrived.pos) <= 4, "The boat missed the destination");
  assert(distance(player) <= 6, "The player did not dismount near the destination");
  console.log("PASS sailed with Horizon and dismounted near the final waypoint", player, vehicle);
}

async function flying() {
  const leg = "elytra -288 140 -30 --timeout 60";
  assert.match((await run([leg])).error ?? "", /equip-elytra/);
  await area.elytra();
  assert.match((await run([leg])).error ?? "", /need-rockets/);
  await area.rockets();
  const before = await observe();
  assert.equal(before.position[1], 159);
  assert.equal(before.counts["minecraft:firework_rocket"], 64);
  const durability = (slots: Slot[]) => slots.find(s => s.item === "minecraft:elytra")?.durability_left;
  const fresh = durability(before.slots);
  assert(fresh && fresh > 400, "Expected an undamaged Elytra");
  const flight = await play(["state", leg, "wait 10", "state", "inventory"]);
  const { player } = flight.results[3] as { player: { on_ground: boolean; fall_flying: boolean } };
  assert(player.on_ground && !player.fall_flying, "Expected to finish gliding before continuing the script");
  const left = durability((flight.results[4] as Inventory).armor);
  assert(left && left < fresh, "Expected flight to use Elytra durability");
  const [x,y,z] = await area.verifyLanding();
  assert.equal(y, 140);
  assert(Math.hypot(x + 287.5, z + 29.5) <= 16, "Landed too far from the target");
  console.log("PASS Baritone launched from the ledge and landed on the stone pad", x, y, z);
}

async function death() {
  await area.equipForRecovery();
  for (let i = 0; i < 30; i++) {
    if ((await store.load(42))!.state.inventory?.slots.length === 3) break;
    await delay(200);
  }
  const before = (await store.load(42))!.state.inventory;
  assert.equal(before?.slots.length, 3);
  assert(before.slots.some(s => s.item === "minecraft:iron_sword" && s.enchanted));
  assert(before.slots.some(s => s.item === "minecraft:iron_helmet" && !s.enchanted));
  await area.dropGear(missingFood);
  const route = await invoke({ tool: "mc_route", args: {} }) as { kind: string; inventoryBeforeDeath?: unknown }[];
  assert.deepEqual(route.find(row => row.kind === "death")?.inventoryBeforeDeath, before);
}

async function managedTask() {
  const thread = (await store.load(42))!.thread!;
  const requestId = crypto.randomUUID();
  if (only === "recovery") {
    await death();
    await service.send(42, { requestId,
      text: "I think we died. Please get our drops back, put the helmet on and hold our sword. Did we lose anything? I thought the helmet was enchanted. Check." });
  } else if (only === "craft") {
    await area.ingredients();
    await service.send(42, { requestId,
      text: "Use the supplies in my inventory to craft exactly four torches by hand and one chest at the crafting table beside me at -346 140 -28. Check the remaining supplies. Stay here." });
  } else if (only === "hostile") {
    await area.arena();
    await service.send(42, { requestId,
      text: "Please have Terra fight two rounds in the enclosed arena with the iron sword. First a zombie, then a skeleton with a bow. The first scan for nearby entities starts each round. Use hunt on each test opponent. The arena restores health between rounds. Stay inside, verify both kills and tell me how you did." });
  } else if (only === "farm") {
    await area.crops();
    await service.send(42, { requestId,
      text: "Please have Terra harvest and replant the four mature crops in the row from -341 141 -33 through -338 141 -33. Pick up the drops, store the wheat, carrots, potatoes and beetroot in the pantry chest at -337 141 -33, and keep spare seeds. You already have planting supplies. Check your work and report what's in the chest." });
  } else await service.send(42, { requestId, files: [new File([new Uint8Array(testArch())], "arch.litematic")],
    text: "Use Terra to finish the workshop task in survival. Move the iron ingots from the warehouse chest at -352 140 -33 into the chest at -344 140 -33. Use the building materials in the warehouse chest to build the attached .litematic with origin -349 140 -32, no rotation. You can stand on the raised step at -348 141 -29 to reach the top. Leave everything else untouched. Verify and tell me what you built." });
  let last = 0;
  for (let i = 0; i < 300; i++) {
    await delay(1000);
    const snap = await service.snapshot(42);
    for (const row of await store.activity(42, thread, "all")) {
      if (row.id <= last) continue;
      last = row.id;
      if (["agent", "bot", "task"].includes(row.kind) || row.kind === "action" && row.text.startsWith("Terra"))
        console.log(row.kind, row.text.slice(0, 180));
    }
    if (snap.messages.some(row => row.kind === "bot") && !snap.busy) break;
  }
  const state = await service.snapshot(42);
  assert(!state.busy && state.messages.some(m => m.kind === "bot"), "Timed out waiting for agents");
  assert(batched, "Expected a multi-step Horizon script from Terra");
  task.id = "verification";
  await invoke({ tool: "mc_task", args: { ...task, state: "running" } });
  generation = (await store.load(42))!.state.generation;
  if (only === "recovery") {
    assert(checkedGear, "No pre-death inventory read by the controller or Terra");
    await area.verifyGear(missingFood);
    const answer = state.messages.filter(row => row.kind === "bot").at(-1)!;
    assert.match(answer.text, /bread|loa(?:f|ves)/i);
    console.log("PASS verified gear and recovery report", answer.text);
  } else if (only === "craft") {
    await area.verifyCraft();
    console.log("PASS Terra crafted exactly four torches and one chest with the correct supplies left");
  } else if (only === "hostile") {
    assert.equal(round, opponents.length);
    assert(!(await store.load(42))!.state.death);
  } else if (only === "farm") await verifyCrops();
  else { await verifyWarehouse(); await verifyArch(); }
}

try {
  await setup.start(42);
  await delay(1450);
  const preview = await setup.preview(42, calciteAddress);
  assert.match(preview.server.motd, /Calcite .*Toybox/);
  await setup.confirm(42, preview.key);
  await service.action(42, { action: "connect" });
  await delay(500);
  await invoke({ tool: "mc_task", args: { ...task, state: "running" } });
  generation = (await store.load(42))!.state.generation;
  const origin = await observe();
  assert.deepEqual(origin.slots, []);
  console.log("Starting at", origin.position);
  try {
    await area.prepare(origin.position);
    assert.equal((await observe()).position[1], 140);
    if (useAgents) await managedTask();
    else {
      if (!only || only === "arch" || only === "builder") {
        const failed = await run(["state", "goto -348 146 -28 --timeout 2", "select 3"]);
        assert.equal(failed.completed, 1);
        assert.equal(failed.failedLine, 2);
        assert.match(failed.error ?? "", /Baritone/);
        assert.equal(failed.results.length, 2);
        console.log("PASS unreachable Baritone goal stopped the script at line 2");
        await warehouse();
        await arch();
      }
      if (!only || only === "farm") await farming();
      if (!only || only === "mob") await livestock();
      if (only === "craft") await crafting();
      if (only === "storage") await packedStorage();
      if (only === "drop") await dropping();
      if (only === "baritone") await baritonePickup();
      if (only === "automation") await automation();
      if (only === "room") await room();
      if (only === "hostile") await hostile();
      if (only === "boat") await boating();
      if (only === "elytra") await flying();
      if (only === "recovery") {
        await death();
        // Drops scatter around the death point. The collection radius moves
        // with the player, so include both ends of the spread and rescan.
        const pickup = await play(["goto -338 140 -30", "collect 14", "wait 6", "inventory", "entities 16 minecraft:item"]);
        const recovered = pickup.results[3] as Inventory;
        assert.equal(recovered.counts["minecraft:iron_helmet"], 1);
        assert.equal(recovered.counts["minecraft:iron_sword"], 1);
        assert.equal(recovered.counts["minecraft:bread"] ?? 0, missingFood ? 0 : 3);
        assert.deepEqual((pickup.results[4] as { entities: Entity[] }).entities, []);
        await play(["select iron_helmet", "use-item", "select iron_sword", "wait 5", "inventory"]);
        await area.verifyGear(missingFood);
        console.log("PASS respawn, recovery, helmet and enchanted sword");
      }
    }
  } catch (error) {
    const thread = (await store.load(42))!.thread!;
    for (const entry of (await store.activity(42, thread, "all")).slice(-7)) console.log(entry.kind, entry.text.slice(0, 178));
    throw error;
  } finally {
    const state = (await store.load(42))!.state;
    if (state.inFlight) await service.action(42, { action: "pause" }).catch(() => {});
    if (state.player === "offline") {
      await service.action(42, { action: "connect" });
      await delay(800);
    }
    await area.reset();
    assert.deepEqual((await observe()).slots, []);
    console.log("PASS temporary area cleared, player returned to start with empty inventory.");
  }
  await invoke({ tool: "mc_task", args: { ...task, state: "done" } });
} finally {
  await service.action(42, { action: "disconnect" }).catch(() => {});
  await service.close();
  await rm(root, { recursive: true, force: true });
}

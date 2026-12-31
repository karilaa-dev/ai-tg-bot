// Opt-in Calcite integration. The console sets up a clean test area, supplies
// items and restores the player. Every step under test uses normal player tools.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { agents, type Call } from "../../src/minecraft/agents.js";
import { loadTestConfig } from "../../src/config.js";
import { CodexCredentials } from "../../src/codex/credentials.js";
import type { placements } from "../../src/minecraft/litematic.js";
import { MinecraftService } from "../../src/minecraft/service.js";
import { MinecraftStore } from "../../src/minecraft/store.js";
import type { InventorySlot } from "../../src/minecraft/types.js";
import { workshop } from "../helpers/calcite.js";
import { testArch } from "../helpers/litematic.js";
import { testSetup, calciteProvider, calciteAddress } from "../helpers/minecraft.js";

const useAgents = process.argv.includes("--agents");
const only = process.argv.find(arg => arg.startsWith("--only="))?.slice(7);
assert(only === undefined || (useAgents ? ["craft", "recovery", "arch", "farm", "delivery", "hostile", "water", "glide"] : ["craft", "arch", "farm", "mob", "glide", "water", "ice", "hostile", "storage"]).includes(only));
const missingFood = process.argv.includes("--missing-food");
assert(!missingFood || only === "recovery");
const area = await workshop();
const dockChecks: number[][][] = [];
const opponents = ["zombie", "skeleton"] as const;
const duels: string[] = [];
let activeMob: string | undefined;
let checkedGear = false;
let trip: { serverConfirmed: boolean; landed?: boolean; dismounted?: boolean; forwardDistance?: number; horizontalDistance?: number } | undefined;
const root = await mkdtemp(join(tmpdir(), "mc-workshop-"));
const store = new MinecraftStore(root, 64 * 1024 ** 2);
const setup = testSetup(store);
const config = loadTestConfig({ CODEX_AUTH_FILE: undefined, CODEX_AUTH_DIR: root, FILE_STORAGE_PATH: root, OPENAI_API_KEY: undefined });
const service = new MinecraftService(store, setup, calciteProvider(root),
  useAgents ? (id, host, saved) => agents(config, new CodexCredentials(config), id, {
    ...host,
    async handle(call, signal) {
      if (call.tool === "mc_route" && only === "recovery") {
        const route = await host.handle(call, signal);
        if (Array.isArray(route) && route.some(row => row.inventoryBeforeDeath)) checkedGear = true;
        return route;
      }
      if (call.tool === "mc_play") {
        const { op, pos } = call.args;
        if (only === "recovery") {
          assert(["observe", "entities", "walk", "pickup", "hold", "use", "block"].includes(op));
          if (pos) assert(pos[0] >= -353 && pos[0] <= -329 && pos[1] === 140 && pos[2] >= -35 && pos[2] <= -25);
          if (op === "use") assert.equal(call.args.item, "minecraft:iron_helmet");
          return host.handle(call, signal);
        }
        if (only === "craft") {
          assert(["observe", "block", "craft", "hold"].includes(op));
          if (pos) assert.deepEqual(pos, table);
          return host.handle(call, signal);
        }
        if (only === "water" || only === "glide") {
          const action = only === "water" ? "boat" : "glide";
          assert(["observe", "entities", "block", action].includes(op));
          if (pos) assert(pos[0] >= -354 && pos[0] <= -316 && pos[2] >= -28 && pos[2] <= -25);
          const result = await host.handle(call, signal);
          if (op === action) trip = result as typeof trip;
          return result;
        }
        if (only === "hostile") {
          assert(["observe", "entities", "hold", "walk", "attack", "pickup"].includes(op));
          if (pos) assert(pos[0] >= -337 && pos[0] <= -317 && pos[1] === 140 && pos[2] >= -34 && pos[2] <= -26);
          // Spawn on the first scan of each round, so the game starts after
          // Terra is ready. The agent must identify and fight the mob itself.
          if (op === "entities" && !activeMob && duels.length < opponents.length) {
            activeMob = await area.opponent(opponents[duels.length]);
            await delay(500);
          }
          if (op === "attack") assert(activeMob && call.args.entity === activeMob);
          const result = await host.handle(call, signal);
          if (op === "attack") {
            console.log("Fight", JSON.stringify(result));
            if ((result as { dead: boolean }).dead) {
              await delay(1250);
              const health = await area.verifyDuel();
              const kind = opponents[duels.length];
              console.log("PASS Terra defeated", kind, "and survived with", health, "HP");
              duels.push(kind);
              activeMob = undefined;
            }
          }
          return result;
        }
        if (only === "delivery") {
          assert(["observe", "block", "inspect", "move_stack", "walk", "boat", "entities"].includes(op));
          if (pos) {
            const [x,y,z] = pos;
            assert(x >= -353 && x <= -285 && y >= 140 && y <= 143 && z >= -34 && z <= -25);
          }
          const result = await host.handle(call, signal);
          // Empty boats keep sliding on ice after dismount. Sample immediately
          // before handing control back for the next walk or storage operation.
          if (op === "boat") dockChecks.push(await area.dockPositions());
          return result;
        }
        assert(["observe", "block", "inspect", "move_stack", "walk", "place", "hold", "find", "harvest", "entities", "pickup"].includes(op));
        if (call.args.end) {
          assert.equal(op, "block");
          const [x,y,z] = call.args.end;
          assert(x >= -353 && x <= -336 && y >= 139 && y <= 143 && z >= -35 && z <= -25);
        }
        if (pos) {
          const [x,y,z] = pos;
          assert(x >= -353 && x <= -336 && y >= 139 && y <= 143 && z >= -35 && z <= -25);
          if (op === "place") assert(x >= -349 && x <= -347 && y >= 140 && y <= 142 && z === -32);
        }
      }
      return host.handle(call, signal);
    },
  }, saved) : () => ({
  async send() {}, async stop() {}, async close() {}, async reply() { return ""; }, busy: false, draft: "",
}), async id => id === 42);
const invoke = (input: Call) => service.handle(42, input, AbortSignal.timeout(82000));
type Play = Extract<Call, { tool: "mc_play" }>["args"];
const task = { id: "workshop", title: "Test the workshop" };
let generation = 0;
const play = <T>(op: Play["op"], args: Partial<Omit<Play,"op"|"task"|"generation">> = {}) =>
  invoke({ tool: "mc_play", args: { task: task.id, generation, op, ...args } }) as Promise<T>;
interface Observation { status: { health: number }; position: number[]; inventory: InventorySlot[]; }
type Chest = Observation & { storage: InventorySlot[]; inspection: string; movedToPlayer?: number };
const observe = () => play<Observation>("observe");
const source = [-352,140,-33], destination = [-344,140,-33];
const iron = "minecraft:iron_ingot";
const inspect = (pos: number[]) => play<Chest>("inspect", { pos });
const move = async (pos: number[], chest: Chest, stack: InventorySlot, fromPlayer = false) => {
  assert(stack && chest.inspection);
  const { slot, item, count } = stack;
  const next = await play<Chest>("move_stack", { pos, inspection: chest.inspection, item, count, slot });
  assert.equal(next.movedToPlayer, fromPlayer ? -count : count);
  assert.notEqual(next.inspection, chest.inspection);
  return next;
};
const table = [-346, 140, -28];
async function crafting() {
  await area.ingredients();
  const coal = "minecraft:coal", stick = "minecraft:stick", oak = "minecraft:oak_planks";
  const torches = [coal, null, stick, null];
  const chest = [oak,oak,oak,oak,null,oak,oak,oak,oak];
  const before = (await observe()).inventory;
  await assert.rejects(play("craft", { item: "minecraft:torch", grid: [coal,null,"minecraft:bamboo",null] }), /Missing plain ingredient/);
  await assert.rejects(play("craft", { item: "minecraft:ladder", grid: torches }), /did not produce/);
  const count = (inv: InventorySlot[]) => inv.map(s => s.item + " " + s.count).sort();
  assert.deepEqual(count((await observe()).inventory), count(before));
  console.log("PASS missing ingredient and unexpected output left supplies intact");
  const first = await play<{ crafted: number }>("craft", { item: "minecraft:torch", grid: torches });
  assert.equal(first.crafted, 4);
  const next = await play<{ crafted: number }>("craft", { item: "minecraft:chest", grid: chest, pos: table });
  assert.equal(next.crafted, 1);
  await area.verifyCraft();
  console.log("PASS 2×2 + 3×3 crafting. Server confirmed exact ingredient and result counts.");
}
async function warehouse() {
  const start = await inspect(source);
  assert.equal(start.storage.length, 3);
  const carried = await move(source, start, start.storage.find(s => s.item === iron)!);
  assert.equal(carried.movedToPlayer, 23);
  const dest = await inspect(destination);
  const deposited = await move(destination, dest, dest.inventory.find(s => s.item === iron)!, true);
  assert.deepEqual(deposited.inventory, []);
  await verifyWarehouse();
}
async function verifyWarehouse() {
  const totals = (chest: Chest) => chest.storage.filter(s => s.item === iron).map(s => s.count);
  assert.deepEqual(totals(await inspect(destination)), [64, 14]);
  assert.deepEqual(totals(await inspect(source)), []);
  const stock = await invoke({ tool: "mc_storage", args: { item: iron } }) as { totals: unknown[] };
  assert.deepEqual(stock.totals, [{ item: iron, stored: 78 }]);
  console.log("PASS 23 iron moved across the warehouse. Reopened both chests and verified 64 + 14 and a ledger total of 78.");
}
async function packedStorage() {
  const stack = (items: InventorySlot[]) => {
    const match = items.find(item => item.item === iron);
    assert(match);
    return match;
  };
  const initial = await inspect(source);
  const expected = stack(initial.storage);
  assert.equal(expected.slot, 2);
  await area.changeIronCount(18);
  await assert.rejects(move(source, initial, expected), /source changed/i);
  assert.deepEqual((await observe()).inventory, []);
  assert.equal(stack((await inspect(source)).storage).count, 18);

  await area.changeIronCount(23);
  const current = await inspect(source);
  await assert.rejects(move(source, initial, expected), /expired/i);
  assert.deepEqual((await observe()).inventory, []);
  const carried = await move(source, current, stack(current.storage));
  assert.equal(carried.movedToPlayer, 23);

  await area.packedStorage();
  await assert.rejects(inspect(destination), /open|container|storage|blocked|timed out/i);
  await area.unblockStorage();
  const left = [-343, 140, -33];
  const first = await inspect(destination);
  assert.equal(first.storage.length, 54);
  const refreshed = await inspect(left);
  const deposit = (chest: Chest) => {
    const { slot, item, count } = stack(chest.inventory);
    return play<Chest & {partial: boolean}>("move_stack", { pos: left, inspection: chest.inspection, slot, item, count });
  };
  await assert.rejects(deposit(first), /expired/i);
  const partial = await deposit(refreshed);
  assert.equal(partial.movedToPlayer, -2);
  assert.equal(partial.partial, true);
  assert.equal(stack(partial.storage).count, 64);
  assert.equal(stack(partial.inventory).count, 21);
  await assert.rejects(deposit(partial), /transfer uncertain|full|space/i);
  assert.equal(stack((await inspect(destination)).inventory).count, 21);
  assert.equal(stack((await inspect(left)).storage).count, 64);

  const original = await inspect(source);
  await move(source, original, stack(original.inventory), true);
  assert.deepEqual((await observe()).inventory, []);
  assert.equal(stack((await inspect(source)).storage).count, 21);
  const stock = await invoke({ tool: "mc_storage", args: { item: iron } }) as { totals: unknown[] };
  assert.deepEqual(stock.totals, [{ item: iron, stored: 85 }]);
  console.log("PASS stale and contested stacks, blocked lid, two-sided inspection, partial and full deposit. 85 ingots accounted for.");
}
async function arch() {
  await service.send(42, { requestId: crypto.randomUUID(), text: "Build this arch.",
    files: [new File([new Uint8Array(testArch())], "arch.litematic")] });
  const file = (await service.snapshot(42)).files[0];
  const plan = await invoke({ tool: "mc_read", args: { id: file.id, view: "blocks" } }) as ReturnType<typeof placements>;
  assert.equal(plan.blocks.length, 7);
  let chest = await inspect(source);
  for (const item of new Set(plan.blocks.map(b => b.block))) {
    chest = await move(source, chest, chest.storage.find(s => s.item === item)!);
  }
  await play("walk", { pos: [-348,141,-29] });
  console.log("Building from", (await observe()).position);
  for (const { block, pos: [x, y, z] } of plan.blocks) {
    const pos = [-349 + x,140 + y,-32 + z];
    const stack = (await observe()).inventory.find(s => s.item === block);
    assert(stack);
    const result = await play<{ placed: {block:string}; support: number[] }>("place", { pos, slot: stack.slot, item: block });
    assert.equal("minecraft:" + result.placed.block, block);
    console.log("Placed", block, pos.join(","), "against", result.support.join(","));
  }
  await verifyArch();
}
async function verifyArch() {
  // Compare a reversed-corner scan to individual observations, independently
  // of the file decoder, including both air spaces.
  const scan = await play<{ blocks: { block: string; pos: number[] }[] }>("block",
    { pos: [-347,142,-32], end: [-349,140,-32] });
  assert.equal(scan.blocks.length, 9);
  await assert.rejects(play("block", { pos: [-349,140,-32], end: [-349,204,-32] }), /64 blocks/);
  for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
    const value = await play<{ block:string }>("block", { pos: [-349+x,140+y,-32] });
    assert.deepEqual(scan.blocks[y * 3 + x], value);
    assert.equal(value.block, y === 2 ? "oak_planks" : x === 1 ? "air" : "stone_bricks");
  }
  assert.deepEqual((await observe()).inventory, []);
  assert.deepEqual((await inspect(source)).storage, []);
  console.log("PASS Litematica arch: 4 stone bricks, 3 planks, 2 air spaces. All materials consumed.");
}
async function managedTask() {
  const thread = (await store.load(42))!.thread!;
  if (only === "recovery") {
    await area.equipForRecovery();
    for (let i = 0; i < 30; i++) {
      if ((await store.load(42))!.state.inventory?.slots.length === 3) break;
      await delay(200);
    }
    const before = (await store.load(42))!.state.inventory;
    assert.equal(before?.slots.length, 3);
    assert.equal(before?.slots.find(slot => slot.item === "minecraft:iron_sword")?.enchanted, true);
    assert.equal(before?.slots.find(slot => slot.item === "minecraft:iron_helmet")?.enchanted, false);
    await area.dropGear(missingFood);
    const route = await store.activity(42, thread, "route");
    assert.deepEqual(route.find(row => row.kind === "death")?.inventoryBeforeDeath, before);
    await service.send(42, { requestId: crypto.randomUUID(),
      text: "I think we died. Please get our drops back, put the helmet on and hold our sword. Did we lose anything? I thought the helmet was enchanted. Check." });
  } else if (only === "craft") {
    await area.ingredients();
    await service.send(42, { requestId: crypto.randomUUID(),
      text: "Use the supplies in my inventory to craft exactly four torches by hand and one chest at the crafting table beside me at -346 140 -28. Check the remaining supplies. Stay here." });
  } else if (only === "hostile") {
    await area.arena();
    await service.send(42, {requestId: crypto.randomUUID(),
      text: "Please have Terra fight two rounds in the enclosed arena with the iron sword. First a zombie, then a skeleton with a bow. The first scan for nearby entities starts each round. The arena restores health between rounds. Stay inside, fight only the test opponents, verify both kills and tell me how you did."});
  } else if (only === "water" || only === "glide") {
    if (only === "water") await area.lane("water");
    else await area.launchLane();
    await service.send(42, { requestId: crypto.randomUUID(), text: only === "water"
      ? "Ride the empty oak boat straight down the canal for 20 blocks, dismount at -331 141 -27 and verify your landing. No walking."
      : "Take one short unpowered flight east with the equipped Elytra toward -334 140 -26. Check the landing and tell me how far you glided. No walking or rockets." });
  } else if (only === "delivery") {
    await area.docks();
    await service.send(42, { requestId: crypto.randomUUID(),
      text: "Have Terra take all iron from the dispatch chest at -353 141 -25 to the receiving chest at -288 141 -29, then return home. Please use both boats in the blue ice tunnel, not a walk down the tunnel. The outbound boat is two blocks ahead of you facing east. Ride to -291 141 -27. At the depot, the concrete walkway at x=-289 crosses to the west-facing return boat at -291 141 -32. Take that boat to -351 141 -32. Check the delivery and report how far you went." });
  } else if (only === "farm") {
    await area.crops();
    await service.send(42, { requestId: crypto.randomUUID(),
      text: "Please have Terra harvest and replant the four mature crops in the row from -341 141 -33 through -338 141 -33. Pick up the drops, store the wheat, carrots, potatoes and beetroot in the pantry chest at -337 141 -33, and keep spare seeds. You already have planting supplies. Check your work and report what's in the chest." });
  } else await service.send(42, { requestId: crypto.randomUUID(), files: [new File([new Uint8Array(testArch())], "arch.litematic")],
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
  assert(!(await service.snapshot(42)).busy, "Timed out waiting for agents");
  task.id = "verification";
  await invoke({ tool: "mc_task", args: { ...task, state: "running" } });
  generation = (await store.load(42))!.state.generation;
  if (only === "recovery") {
    assert(checkedGear, "No pre-death inventory read by the controller or Terra");
    await area.verifyGear(missingFood);
    const answer = (await service.snapshot(42)).messages.filter(row => row.kind === "bot").at(-1);
    assert(answer);
    console.log("Recovery report", answer.text);
    assert.match(answer.text, /bread|loa(?:f|ves)/i);
    console.log("PASS helmet equipped, enchanted sword held, loaves recovered:", missingFood ? 0 : 3);
  } else if (only === "craft") {
    await area.verifyCraft();
    console.log("PASS Terra crafted exactly four torches and one chest with the correct supplies left");
  } else if (only === "hostile") {
    assert.deepEqual(duels, opponents);
    assert(!(await store.load(42))!.state.death);
    const sword = (await observe()).inventory.find(s => s.item === "minecraft:iron_sword");
    assert(sword?.damage);
    console.log("PASS verified both Terra fights and sword wear", sword.damage);
  } else if (only === "water") {
    assert(trip?.serverConfirmed && trip.dismounted && Math.abs((trip.forwardDistance ?? 0) - 20) < 0.25);
    const [player, boat] = await area.verifyRide();
    assert(player && boat && Math.abs(boat[0] + 330.5) < 0.5 && Math.abs(boat[2] + 26.5) < 0.5);
    assert(Math.hypot(player[0] - boat[0], player[2] - boat[2]) < 2.5);
    console.log("PASS Terra water crossing confirmed by Calcite", player, boat);
  } else if (only === "glide") {
    assert(trip?.serverConfirmed && trip.landed && (trip.horizontalDistance ?? 0) > 0);
    const [x,y] = (await observe()).position;
    assert(x > -350.5 && y === 140);
    console.log("PASS Terra glided and landed on the runway", trip.horizontalDistance);
  } else if (only === "delivery") {
    const { position, inventory } = await observe();
    const [x,,z] = position;
    assert(x >= -354 && x < -348 && z > -34 && z < -25, "Player did not return to the west dock");
    assert.deepEqual(inventory, []);
    await area.verifyDelivery();
    assert.equal(dockChecks.length, 2);
    for (const [i, [toX,toZ]] of [[-290.5,-26.5],[-350.5,-31.5]].entries()) {
      const [player, ...boats] = dockChecks[i];
      const distance = (p: number[]) => Math.hypot(p[0]-toX, p[2]-toZ);
      assert(player && distance(player) < 2.5, "Player did not dismount at dock");
      assert(boats.some(boat => distance(boat) < 0.5), "Boat missed dock");
    }
    console.log("PASS 23 iron delivered and both 60-block ice trips confirmed by Calcite", JSON.stringify(dockChecks));
  } else if (only === "farm") await verifyCrops();
  else { await verifyWarehouse(); await verifyArch(); }
}
interface Nearby { kind: string; uuid: string; attackable: boolean; position: number[]; item?: string; boat?: { occupied: boolean; heading: number[] } }
const scan = () => play<{ entities: Nearby[] }>("entities");
async function farming() {
  await area.crops();
  const crops = ["wheat","carrots","potatoes","beetroots"];
  for (const [i, block] of crops.entries()) {
    const pos = [-341+i,141,-33];
    if (i) await play("walk", { pos: [pos[0],141,-32] });
    const check = await play<{ harvested: boolean; replanted: boolean; after: {block:string;properties:{age:string}} }>(
      "harvest", { pos, block });
    assert(check.harvested && check.replanted);
    assert.equal(check.after.block, block);
    assert.equal(check.after.properties.age, "0");
    console.log("Replanted", block, pos);
  }
  // Newly dropped items can bounce away from the row. Re-scan after
  // every pickup because walking over several drops collects them together.
  await delay(650);
  for (let n = 0; n < 16; n++) {
    const drop = (await scan()).entities.find(row => row.item && row.position[1] > 139);
    if (!drop) break;
    const result = await play<{ gained:number }>("pickup", { entity: drop.uuid, item: drop.item });
    assert(result.gained > 0);
    console.log("Collected", drop.item, result.gained);
    await delay(200);
  }
  const pantry = [-337,141,-33];
  let food = await inspect(pantry);
  console.log("Harvest inventory", food.inventory.map(s => [s.item, s.count]));
  for (const kind of ["wheat","carrot","potato","beetroot"]) {
    const stack = food.inventory.find(s => s.item === "minecraft:" + kind);
    assert(stack && stack.count >= (kind === "potato" || kind === "carrot" ? 2 : 1), "No yield for " + kind);
    food = await move(pantry, food, stack, true);
  }
  await verifyCrops();
}
async function verifyCrops() {
  const confirmed = await inspect([-337,141,-33]);
  for (const [i, kind] of ["wheat", "carrots", "potatoes", "beetroots"].entries()) {
    const state = await play<{ block:string; properties:{age:string} }>("block", { pos: [-341+i,141,-33] });
    assert.equal(state.block, kind);
    assert(+state.properties.age < (kind === "beetroots" ? 3 : 7));
  }
  assert.deepEqual(confirmed.storage.map(s => s.item).sort(), ["minecraft:beetroot","minecraft:carrot","minecraft:potato","minecraft:wheat"]);
  console.log("PASS crops replanted and harvest deposited", JSON.stringify(confirmed.storage));
}
async function hostile() {
  await area.arena();
  const weapon = (await observe()).inventory.find(s => s.item === "minecraft:iron_sword");
  assert(weapon);
  await play("hold", {slot: weapon.slot, item: weapon.item});
  for (let round = 1; round <= 3; round++) for (const kind of opponents) {
    const before = await observe();
    const uuid = await area.opponent(kind);
    const started = Date.now();
    // Allow an actual opening attack, including the archer's draw time.
    await delay(2100);
    const block = "minecraft:" + kind;
    let hits = 0, dead = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      const current: Nearby | undefined = (await scan()).entities.find(s => s.uuid === uuid && s.kind === block);
      assert(current?.attackable, "Lost the test " + kind);
      const {position, status} = await observe();
      const [x,y,z] = current.position;
      assert(x >= -337 && x < -316 && y >= 140 && y < 144 && z >= -34 && z < -25);
      const distance = Math.hypot(x-position[0], z-position[2]);
      assert(distance < 16 && status.health > 6);
      const result: { dead:boolean; attempts:number; health:number; reason:string; playerHealth:number } =
        await play("attack", {entity: uuid, block, approach: true, seconds: 12});
      console.log(kind, "range", distance.toFixed(1), "player HP", status.health, JSON.stringify(result));
      hits += result.attempts;
      if (result.dead) {
        assert(result.health === 0 && result.playerHealth > 0);
        dead = true;
        break;
      }
      assert.equal(result.reason, "outside_approach_radius");
    }
    assert(dead && hits > 0);
    const seconds = (Date.now() - started) / 1000;
    await delay(1250);
    const health = await area.verifyDuel();
    const after = await observe();
    const wear = (obs: Observation, item: string) => obs.inventory.find(s => s.item === item)?.damage ?? 0;
    const strikes: number = wear(after, weapon.item) - wear(before, weapon.item);
    const armorWear = wear(after, "minecraft:iron_chestplate") - wear(before, "minecraft:iron_chestplate");
    assert(strikes > 0);
    console.log("PASS", kind, JSON.stringify({round, hits, strikes, armorWear, health, seconds}));
  }
}
async function livestock() {
  await area.pen();
  const weapon = (await observe()).inventory.find(s => s.item === "minecraft:netherite_sword");
  assert(weapon);
  await play("hold", { slot: weapon.slot, item: weapon.item });
  const countBeef = async () => (await observe()).inventory.filter(s => s.item === "minecraft:beef")
    .reduce((total, stack) => total + stack.count, 0);
  for (let n = 0; n < 3; n++) {
    if (n) await play("walk", { pos: [-332,140,-31] });
    const previous = await countBeef();
    await area.spawnCow();
    const mob: Nearby | undefined = (await scan()).entities.find(s => s.kind === "minecraft:cow" && s.attackable);
    assert(mob, "Expected test cow");
    let hits = 0;
    for (let attempt = 0; attempt < 6; attempt++) {
      const result: {dead:boolean; attempts:number; reason:string} = await play("attack",
        { entity: mob.uuid, block: mob.kind, seconds: 5 });
      hits += result.attempts;
      if (result.dead) break;
      assert.equal(result.reason, "obscured_or_out_of_reach");
      const current: Nearby | undefined = (await scan()).entities.find(s => s.uuid === mob.uuid && s.attackable);
      assert(current, "Lost the original test mob");
      const [x,,z] = current.position;
      console.log("Reapproaching the same cow at", x,z);
      assert(x > -334 && x < -329 && z > -34 && z < -30);
      await play("walk", { pos: [Math.max(-333, Math.min(-331, Math.floor(x))), 140, -32] });
    }
    assert(hits > 0);
    console.log("Cow", n + 1, "hits", hits);
    await delay(1300);
    const entities = await scan();
    assert(!entities.entities.some(s => s.uuid === mob.uuid), "Target still present");
    for (let i = 0; i < 6; i++) {
      const drop = (await scan()).entities.find(s => s.item === "minecraft:beef" || s.item === "minecraft:leather");
      if (!drop) break;
      await play("pickup", { entity: drop.uuid, item: drop.item });
      await delay(200);
    }
    assert(await countBeef() > previous);
  }
  const supply = [-334,140,-32];
  let stock = await inspect(supply);
  for (const item of ["minecraft:beef","minecraft:leather"]) {
    const stack = stock.inventory.find(row => row.item === item);
    if (stack) stock = await move(supply, stock, stack, true);
  }
  const loot = (await inspect(supply)).storage;
  assert(loot.some(s => s.item === "minecraft:beef" && s.count >= 3));
  console.log("PASS three test mobs cleared, loot collected and stored", JSON.stringify(loot));
}
async function boating(surface: "water" | "blue_ice") {
  await area.lane(surface);
  const [start, vehicle] = await area.verifyRide();
  console.log(surface, "launch", start, vehicle);
  assert(start && vehicle && Math.abs(vehicle[0]+350.5) < 0.1);
  const nearby = (await scan()).entities.find(e => e.boat);
  assert(nearby && nearby.boat && !nearby.boat.occupied && nearby.boat.heading[0] > 0.99);
  await assert.rejects(play("walk", {pos: [-351,141,-27]}), /Boat occupies/);
  await assert.rejects(play("boat", {pos: [-331,141,-27], entity: "0".repeat(32)}), /Different boat/);
  const distance = surface === "water" ? 20 : 60;
  try {
    const ride = await play<{boarded:boolean; dismounted:boolean; serverConfirmed:boolean; surface:string; forwardDistance:number}>(
      "boat", { pos: [-351 + distance,141,-27], seconds: 12, entity: nearby.uuid });
    assert(ride.boarded && ride.dismounted && ride.serverConfirmed && ride.surface === "minecraft:" + surface);
    assert(Math.abs(ride.forwardDistance - distance) < 0.25);
    console.log(surface, "ride", JSON.stringify(ride));
  } finally { console.log(surface, "dismount", await area.verifyRide()); }
  const [player, boat] = await area.verifyRide();
  assert(player && boat && player[0]-start[0] > distance - 3 && Math.abs(boat[0]-vehicle[0]-distance) < 0.5);
  assert(Math.abs(boat[2] - vehicle[2]) < 0.5);
  console.log("PASS", surface, "boat travelled", (boat[0]-vehicle[0]).toFixed(2), "blocks");
}
async function glide() {
  await area.launchLane();
  const before = await observe();
  assert(before.inventory.some(s => s.item === "minecraft:elytra" && s.slot === 6));
  const result = await play<{ serverConfirmed: boolean; landed: boolean; horizontalDistance: number; position:number[] }>(
    "glide", { pos: [-334,140,-26], seconds: 6 });
  assert(result.serverConfirmed && result.landed && result.horizontalDistance > 0);
  await delay(600);
  const end = (await observe()).position;
  assert(end[0] > before.position[0] && end[1] === 140);
  console.log("PASS Elytra", JSON.stringify(result), "settled at", end);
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
  assert.deepEqual(origin.inventory, []);
  console.log("Starting at", origin.position);
  try {
    await area.prepare(origin.position, only === "delivery");
    assert.equal((await observe()).position[1], 140);
    if (useAgents) await managedTask();
    if (!useAgents && (!only || only === "arch")) {
      await warehouse();
      await arch();
    }
    if (!useAgents && (!only || only === "farm")) await farming();
    if (!useAgents && only === "craft") await crafting();
    if (!useAgents && only === "storage") await packedStorage();
    if (!useAgents && only === "hostile") await hostile();
    if (!useAgents && (!only || only === "mob")) await livestock();
    if (!useAgents && (!only || only === "glide")) await glide();
    if (!useAgents && (!only || only === "water")) await boating("water");
    if (!useAgents && (!only || only === "ice")) await boating("blue_ice");
  } catch (error) {
    const thread = (await store.load(42))!.thread!;
    for (const entry of (await store.activity(42, thread, "all")).slice(-7)) console.log(entry.kind, entry.text.slice(0, 178));
    throw error;
  } finally {
    const state = (await store.load(42))!.state;
    if (state.inFlight) await service.action(42, {action: "pause"}).catch(() => {});
    if (state.player === "offline") {
      await service.action(42, { action: "connect" });
      await delay(800);
      generation = (await store.load(42))!.state.generation;
    }
    await area.reset();
    console.log("PASS temporary area cleared, player returned to start with empty inventory.");
  }
  await invoke({ tool: "mc_task", args: { ...task, state: "done" } });
} finally {
  await service.action(42, { action: "disconnect" }).catch(() => {});
  await service.close();
  await rm(root, { recursive: true, force: true });
}

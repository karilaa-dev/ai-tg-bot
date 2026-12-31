// Local integration fixture only. The game player never receives console access.
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function workshop() {
  const root = process.env.CALCITE_TEST_ROOT;
  if (!root || !process.argv.includes("--live")) throw new Error("Choose a disposable Calcite world with CALCITE_TEST_ROOT and pass --live.");
  const fifo = join(root, "console");
  assert((await stat(fifo)).isFIFO());
  const output = join(root, "logs/latest.log");
  // Delimit one console batch with 'list'. Do not echo unrelated server logs.
  async function run(...lines: string[]) {
    const size = (await stat(output)).size;
    const handle = await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    try { await handle.writeFile([...lines, "list", ""].join("\n")); }
    finally { await handle.close(); }
    for (let i = 0; i < 60; i++) {
      await delay(50);
      const file = await open(output, "r");
      try {
        const { buffer, bytesRead } = await file.read(Buffer.alloc(65536), 0, 65536, size);
        const reply = buffer.subarray(0, bytesRead).toString();
        if (/There are \d+ of a max/.test(reply)) return reply;
      } finally { await file.close(); }
    }
    throw new Error("No Calcite acknowledgement");
  }
  const positions = (reply: string) => [...reply.matchAll(/entity data: \[([-\d.]+)d, ([-\d.]+)d, ([-\d.]+)d\]/g)]
    .map(match => match.slice(1).map(Number));
  const cube = "-354 139 -36 -278 146 -24";
  const floor = "-354 139 -36 -278 139 -24";
  const canal = "-352 140 -28 -279 140 -26";
  const fixtureTag = "toybox_test_" + crypto.randomUUID().replaceAll("-", "");
  const entities = "@e[tag=" + fixtureTag + "]";
  const loose = "x=-354,y=139,z=-36,dx=76,dy=7,dz=12";
  const compareAir = "execute if blocks " + cube + " -354 310 -36 all run difficulty";
  assert.match(await run(), /There are 0 of a max/);
  let home: number[] | undefined;
  let arena = false;
  let recovery = false;
  const arenaBounds = "x=-338,y=140,z=-35,dx=22,dy=4,dz=10";
  const opponent = "@e[tag=" + fixtureTag + ",limit=1]";
  const armor = { head: "iron_helmet", chest: "iron_chestplate", legs: "iron_leggings", feet: "iron_boots" };
  return {
    async prepare(position: number[], delivery = false) {
      assert(position.length === 3 && position.every(Number.isFinite));
      assert(Math.abs(position[0] + 348) < 5 && position[1] === 70 && Math.abs(position[2] + 30) < 5);
      const check = await run("execute if entity @a[name=astra,gamemode=creative] run difficulty", compareAir);
      assert.match(check, /There are 1 of a max of 2 players online: astra/);
      assert.equal(check.match(/The difficulty is/g)?.length, 2, "Need creative astra and a clear test area");
      home = position;
      await run("fill " + floor + " minecraft:light_blue_concrete keep",
        ...(delivery ? [] : ["setblock -348 140 -29 minecraft:smooth_stone keep",
        'setblock -352 140 -33 minecraft:chest[facing=south]{Items:[{Slot:0b,id:"minecraft:stone_bricks",count:4},{Slot:1b,id:"minecraft:oak_planks",count:3},{Slot:2b,id:"minecraft:iron_ingot",count:23}]} keep',
        'setblock -344 140 -33 minecraft:chest[facing=south]{Items:[{Slot:0b,id:"minecraft:iron_ingot",count:55}]} keep']),
        "tp astra -347.5 140 -27.5", "gamemode survival astra");
      await delay(550);
    },
    async equipForRecovery() {
      assert(home);
      const properties = await readFile(join(root!, "server.properties"), "utf8");
      for (const value of ["hardcore=false", "online-mode=false", "server-ip=127.0.0.1",
        "server-port=" + (process.env.CALCITE_TEST_PORT ?? 25565)]) assert(properties.split(/\r?\n/).includes(value));
      assert.match(await run("gamerule keep_inventory"), /keep_inventory is currently set to false/);
      recovery = true;
      await run("tp astra -337.5 140 -29.5", "item replace entity astra armor.head with minecraft:iron_helmet",
        "give astra minecraft:iron_sword[enchantments={unbreaking:1}]", "give astra minecraft:bread 3");
    },
    async dropGear(missingFood: boolean) {
      assert(home && recovery);
      const check = await run("data get entity astra Inventory", "data get entity astra equipment.head");
      assert.match(check, /There are 1 of a max of 2 players online: astra/);
      assert.match(check, /iron_helmet/);
      assert.match(check, /unbreaking/);
      assert.match(await run("kill @a[name=astra,gamemode=survival," + loose + "]"), /Killed astra/i);
      for (let i = 0; i < 30; i++) {
        await delay(200);
        const respawn = await run("data get entity astra Health", "data get entity astra Inventory");
        if (/entity data: 20\.0f/.test(respawn) && /entity data: \[\]/.test(respawn)) {
          if (missingFood) {
            // Remove exactly the bread dropped on this test platform.
            const selector = '@e[type=item,' + loose + ',nbt={Item:{id:"minecraft:bread"}},limit=1]';
            assert.match(await run("kill " + selector), /Killed .*bread/i);
          }
          // Return the respawned player to the far end of the elevated arena.
          await run("tp astra -347.5 140 -29.5");
          await delay(500);
          return;
        }
      }
      throw new Error("No respawn after test death");
    },
    async verifyGear(missingFood: boolean) {
      assert(recovery);
      const check = await run("data get entity astra equipment.head", "data get entity astra SelectedItem",
        "data get entity astra Inventory", "execute unless entity @e[type=item," + loose + "] run difficulty");
      assert.match(check, /iron_helmet/);
      assert.match(check, /iron_sword/);
      assert.match(check, /unbreaking/);
      if (missingFood) assert.doesNotMatch(check, /minecraft:bread/);
      else assert.match(await run("clear astra minecraft:bread 0"), /Found 3 matching item/);
      assert.match(check, /The difficulty is/);
    },
    async ingredients() {
      await run("setblock -346 140 -28 minecraft:crafting_table keep",
        "give astra minecraft:coal 3", "give astra minecraft:stick 3", "give astra minecraft:oak_planks 12");
      await delay(350);
    },
    async verifyCraft() {
      for (const [item, count] of [["coal", 2], ["stick", 2], ["torch", 4], ["oak_planks", 4], ["chest", 1]]) {
        // 'clear ... 0' only counts matching items.
        assert.match(await run("clear astra minecraft:" + item + " 0"), new RegExp("Found " + count + " matching item"), "Unexpected " + item + " count");
      }
    },
    async changeIronCount(count: 18 | 23) {
      assert(home);
      await run("item replace block -352 140 -33 container.2 with iron_ingot " + count);
      await delay(200);
    },
    async packedStorage() {
      assert(home);
      // The left half faces south and joins the right half to its west.
      const chest = (x: number, side: "left" | "right") => {
        const items = Array.from({ length: 27 }, (_, i) =>
          i === 0 && side === "right" ? '{Slot:0b,id:"minecraft:iron_ingot",count:62}'
            : '{Slot:' + i + 'b,id:"minecraft:stone_bricks",count:64}');
        return `setblock ${x} 140 -33 chest[facing=south,type=${side}]{Items:[${items.join(",")}]}`;
      };
      await run("setblock -344 140 -33 air", chest(-344, "right"), chest(-343, "left"),
        "setblock -344 141 -33 stone keep");
      await delay(350);
    },
    async unblockStorage() {
      assert(home);
      await run("setblock -344 141 -33 air");
      await delay(200);
    },
    async launchLane() {
      assert(home);
      await run("tp astra -350.5 140 -25.5", "item replace entity astra armor.chest with minecraft:elytra");
      await delay(450);
    },
    async crops() {
      assert(home);
      await run("fill -342 140 -35 -337 140 -32 glowstone keep",
        "setblock -340 140 -34 water", "fill -341 140 -33 -338 140 -33 farmland[moisture=7]",
        "setblock -341 141 -33 wheat[age=7]", "setblock -340 141 -33 carrots[age=7]",
        "setblock -339 141 -33 potatoes[age=7]", "setblock -338 141 -33 beetroots[age=3]",
        "setblock -337 141 -33 chest[facing=south] keep", "setblock -340 141 -35 sea_lantern keep",
        "tp astra -340.5 141 -31.5",
        ...["wheat_seeds","carrot","potato","beetroot_seeds"].map(item => "give astra " + item + " 2"));
      await delay(750);
    },
    async arena() {
      assert(home);
      const initial = await run("difficulty");
      assert.match(initial, /The difficulty is Peaceful/);
      assert.match(initial, /There are 1 of a max of 2 players online: astra/);
      // A sealed, lit room keeps daylight off both opponents and contains arrows.
      await run("fill -338 140 -35 -316 144 -25 stone_bricks hollow",
        "fill -338 144 -35 -316 144 -25 sea_lantern",
        "tp astra -334.5 140 -29.5 -90 0",
        ...Object.entries(armor).map(([slot, item]) => "item replace entity astra armor." + slot + " with " + item),
        "give astra iron_sword 1");
      await delay(500);
      arena = true;
      assert.match(await run("difficulty normal", "difficulty"), /The difficulty is Normal/);
    },
    async opponent(kind: "zombie" | "skeleton") {
      assert(arena);
      assert.match(await run("execute unless entity " + entities + " run difficulty"), /The difficulty is Normal/);
      await run("tp astra -334.5 140 -29.5 -90 0",
        "effect give astra instant_health 1 3 true", "effect give astra saturation 1 0 true");
      await delay(1150);
      const gear = kind === "skeleton" ? 'equipment:{mainhand:{id:"minecraft:bow",count:1}}' : 'IsBaby:0b';
      const reply = await run('summon ' + kind + ' -324.5 140 -29.5 {' + gear + ',Tags:["' + fixtureTag + '"]}',
        "data get entity " + opponent + " Health", "data get entity " + opponent + " equipment",
        "data get entity " + opponent + " UUID");
      assert.match(reply, /entity data: 20.0f/);
      if (kind === "skeleton") assert.match(reply, /minecraft:bow/);
      const id = reply.match(/entity data: \[I; ([-\d, ]+)\]/);
      assert(id, "Expected the server UUID");
      return id[1].split(",").map(part => (Number(part) >>> 0).toString(16).padStart(8, "0")).join("");
    },
    async verifyDuel() {
      assert(arena);
      const reply = await run("execute unless entity " + entities +
        " if entity @a[name=astra,gamemode=survival," + arenaBounds + "] run difficulty", "data get entity astra Health");
      assert.match(reply, /The difficulty is Normal/, "Mob still alive or player no longer in the arena");
      const health = Number(reply.match(/astra has the following entity data: ([\d.]+)f/)?.[1]);
      assert(health > 0, "Player must survive");
      return health;
    },
    async pen() {
      assert(home);
      await run("fill -335 140 -35 -329 140 -30 oak_fence keep", "fill -334 140 -34 -330 140 -31 air",
        "setblock -332 140 -34 oak_fence", "setblock -334 141 -32 glass",
        "tp astra -331.5 140 -30.5", "give astra netherite_sword 1",
        "setblock -334 140 -32 minecraft:chest[facing=east] keep");
      await delay(500);
    },
    async spawnCow() {
      assert(home);
      await run('summon cow -331.5 140 -32.5 {PersistenceRequired:1b,Tags:["' + fixtureTag + '"]}');
      await delay(720);
    },
    async lane(surface: "water" | "blue_ice") {
      assert(home);
      await run("ride astra dismount", "kill " + entities,
        "fill -353 140 -29 -278 140 -25 light_blue_concrete keep",
        // Keep the open channel liquid in cold biomes, without changing any gamerules.
        "fill -352 139 -28 -279 139 -26 sea_lantern",
        ...(surface === "blue_ice" ? ["fill -353 141 -29 -278 143 -29 glass keep",
          "fill -353 141 -25 -278 143 -25 glass keep","fill -353 144 -29 -278 144 -25 sea_lantern keep"] : []),
        "fill " + canal + " " + surface,
        "tp astra -352.5 141 -26.5 -90 0",
        'summon oak_boat -350.5 141 -26.5 {Rotation:[-90.0f,0.0f],Tags:["' + fixtureTag + '"]}');
      await delay(1150);
    },
    async docks() {
      assert(home);
      await this.lane("blue_ice");
      await run("fill -353 140 -34 -278 140 -30 light_blue_concrete keep",
        "fill -352 140 -33 -279 140 -31 blue_ice", "fill -353 141 -34 -278 143 -34 glass",
        "fill -353 144 -34 -278 144 -30 sea_lantern", "fill -292 141 -29 -286 143 -29 air",
        "fill -289 140 -33 -286 140 -26 light_blue_concrete",
        "setblock -288 141 -29 chest[facing=south]",
        'setblock -353 141 -25 chest[facing=north]{Items:[{Slot:0b,id:"minecraft:iron_ingot",count:23}]}',
        'summon oak_boat -290.5 141 -31.5 {Rotation:[90.0f,0.0f],Tags:["' + fixtureTag + '"]}');
      await delay(800);
    },
    async dockPositions() {
      assert(home);
      return positions(await run("data get entity astra Pos",
        "execute as @e[type=oak_boat,tag=" + fixtureTag + "] run data get entity @s Pos"));
    },
    async verifyDelivery() {
      assert(home);
      const reply = await run("data get block -353 141 -25 Items", "data get block -288 141 -29 Items");
      assert.match(reply, /-353, 141, -25[^\n]*\[\]/);
      assert.match(reply, /-288, 141, -29[^\n]*minecraft:iron_ingot/);
      assert.match(reply, /-288, 141, -29[^\n]*count: 23/);
    },
    async verifyRide() {
      assert(home);
      const reply = await run("data get entity astra Pos",
        "data get entity @e[type=oak_boat,tag=" + fixtureTag + ",limit=1] Pos");
      return positions(reply);
    },
    async reset() {
      if (!home) return;
      if (arena) {
        const result = await run("difficulty peaceful", "difficulty",
          "kill @e[type=arrow," + arenaBounds + "]",
          "effect give astra instant_health 1 3 true", "effect give astra saturation 1 0 true");
        assert.match(result, /The difficulty is Peaceful/);
        console.log("Restored Peaceful difficulty");
      }
      assert.match(await run(), /There are 1 of a max of 2 players online: astra/, "Reconnect the test player before removing the floor");
      // Only remove the materials supplied by this fixture, inside the area
      // checked empty before the run. Do not clear the rest of the world.
      await run("ride astra dismount", "gamemode creative astra", "tp astra " + home.join(" "),
        ...["coal", "stick", "torch", "chest", "elytra", "iron_ingot", "stone_bricks", "oak_planks", "wheat_seeds", "wheat", "carrot", "potato",
          "beetroot_seeds", "beetroot", "poisonous_potato", "netherite_sword", "beef", "leather",
          ...(recovery ? ["iron_helmet", "iron_sword", "bread"] : []),
          ...(arena ? [...Object.values(armor), "iron_sword", "rotten_flesh", "bone", "bow", "arrow", "iron_shovel"] : [])].map(item => "clear astra minecraft:" + item),
        "kill " + entities,
        "fill " + canal + " air replace water", "setblock -340 140 -34 air",
        "fill " + cube + " air",
        "kill @e[type=item," + loose + "]", "kill @e[type=experience_orb," + loose + "]");
      await delay(500);
      const restored = await run(compareAir, "data get entity astra Pos", "data get entity astra Inventory");
      assert.match(restored, /The difficulty is/, "Check for leftover test blocks");
      assert.deepEqual(positions(restored), [home]);
      assert.match(restored, /astra has the following entity data: \[\]/, "Check player inventory");
    },
  };
}

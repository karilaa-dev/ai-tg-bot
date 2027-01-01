import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { materials, placementFile, placements, type BlockBox } from "../../src/minecraft/litematic.js";
import { prepareBuild } from "../../src/minecraft/builder.js";
import { alternateArch, region, schematic, signEntity, testArch, testRoom } from "../helpers/litematic.js";

const air = { name: "minecraft:air" };
const stone = { name: "minecraft:stone" };
const stair = { name: "minecraft:oak_stairs", properties: { facing: "south", half: "top" } };

it("reads the seven non-air blocks of the Calcite arch in build order", () => {
  const data = testArch();
  expect(materials(data).counts).toEqual({ "minecraft:stone_bricks": 4, "minecraft:oak_planks": 3 });
  const result = placements(data);
  expect(result.total).toBe(7);
  expect(result.regions).toBe(1);
  expect(result.next).toBeUndefined();
  expect(result.blocks).toEqual([
    { pos: [0, 0, 0], block: "minecraft:stone_bricks" },
    { pos: [2, 0, 0], block: "minecraft:stone_bricks" },
    { pos: [0, 1, 0], block: "minecraft:stone_bricks" },
    { pos: [2, 1, 0], block: "minecraft:stone_bricks" },
    { pos: [0, 2, 0], block: "minecraft:oak_planks" },
    { pos: [1, 2, 0], block: "minecraft:oak_planks" },
    { pos: [2, 2, 0], block: "minecraft:oak_planks" },
  ]);
});

it("keeps a stable world origin when a room exceeds one page and is built by layer", () => {
  const room = testRoom();
  expect(placements(room)).toMatchObject({ total: 71, next: 64 });
  const origin: [number, number, number] = [30, 70, -10];
  const cells = [15, 15, 16, 25].flatMap((count, y) => {
    const page = placementFile(room, 0, { from: [0, y, 0], to: [4, y, 4] });
    const batch = prepareBuild(page, origin);
    expect(batch).toHaveLength(count);
    expect(batch.every(([pos]) => pos[1] === 70 + y)).toBe(true);
    return batch;
  });
  expect(cells).toEqual(prepareBuild(placementFile(room, 0), origin));
  expect(cells.at(-1)).toEqual([[34, 73, -6], "minecraft:oak_planks"]);
});

it("reads reversed axes from the minimum corner and preserves block states across multiple regions", () => {
  const data = schematic([
    region("reversed", [8, -1, 12], [-2, -2, -2], [air, stone, stair], [0b10_00_00_01_00_01_00_01n]),
    region("other", [5, 0, -4], [3, 1, 1], [air, { name: "minecraft:cave_air" }, { name: "minecraft:void_air" }, stair],
      [0b11_10_01n]),
  ]);
  const first = placements(data, 0, 3);
  expect(first).toEqual({ regions: 2, total: 5, next: 3, blocks: [
    { pos: [7, -2, 11], block: stone.name },
    { pos: [7, -2, 12], block: stone.name },
    { pos: [7, -1, 11], block: stone.name },
  ] });
  const last = placements(data, first.next, 3);
  expect(last.next).toBeUndefined();
  expect(last.blocks).toEqual([
    { pos: [8, -1, 12], block: stair.name, properties: stair.properties },
    { pos: [7, 0, -4], block: stair.name, properties: stair.properties },
  ]);
  expect(placements(data, 5).blocks).toEqual([]);
  expect(materials(data).counts).toEqual({ [stone.name]: 3, [stair.name]: 2 });
});

it("decodes a three-bit palette index spanning two NBT longs", () => {
  const data = schematic([region("split", [22, 6, 0], [-23, 1, 1],
    [air, stone, stair, { name: "minecraft:gravel" }, { name: "minecraft:sand" }], [(1n << 63n) | 2n, 1n | (4n << 2n)])]);
  expect(placements(data).blocks).toEqual([
    { pos: [0, 6, 0], block: stair.name, properties: stair.properties },
    { pos: [21, 6, 0], block: "minecraft:gravel" },
    { pos: [22, 6, 0], block: "minecraft:sand" },
  ]);
});

it("bounds page size and verifies the entire schematic even on a partial read", () => {
  const many = region("long", [0, 0, 0], [65, 1, 1], [air, stone], [0x5555555555555555n, 0x5555555555555555n, 1n]);
  const data = schematic([many]);
  const page = placements(data);
  expect(page.blocks).toHaveLength(64);
  expect(page.next).toBe(64);
  expect(placements(data, page.next).blocks).toEqual([{ pos: [64, 0, 0], block: stone.name }]);
  for (const [offset, limit] of [[-1, 1], [0.5, 1], [0, 65], [0, 0], [1, NaN]]) {
    expect(() => placements(data, offset, limit)).toThrow();
  }
  for (const bad of [
    region("missing", undefined, [1, 1, 1], [air, stone], [1n]),
    region("empty", [0, 0, 0], [0, 1, 1], [air, stone], []),
    region("index", [0, 0, 0], [1, 1, 1], [air, stone], [3n]),
    region("truncated", [0, 0, 0], [33, 1, 1], [air, stone], [1n]),
    region("invalid", [0, 0, 0], [1, 1, 1], [air, { name: stone.name, properties: { facing: "invalid value" } }], [1n]),
  ]) expect(() => placements(schematic([many, bad]))).toThrow();
});

it("rejects a double with the same size as the expected long array", () => {
  const bytes = gunzipSync(testArch());
  const at = bytes.indexOf("BlockStates");
  expect(bytes[at - 3]).toBe(12);
  bytes[at - 3] = 6;
  expect(() => placements(gzipSync(Buffer.concat([bytes.subarray(0, at + 11), bytes.subarray(at + 15)])))).toThrow();
});

it("pages only the requested room, including reverse corners and literal sign text", () => {
  const sign = { name: "minecraft:spruce_wall_sign" };
  const text = JSON.stringify({ text: "Top ", extra: [{ text: "floor", clickEvent: { action: "run_command", value: "secret" } }] });
  const file = schematic([
    region("hall", [4, 5, 6], [-3, 1, 1], [air, stone, sign], [0b01_10_01n],
      [signEntity([1, 0, 0], [text, "Boxes", "", "Привет"], ['"Back"']), signEntity([2, 0, 0], ["wrong"], [])]),
    region("roof", [3, 6, 6], [1, 1, 1], [air, stone], [1n]),
  ]);
  const box: BlockBox = { from: [4, 5, 7], to: [3, 5, 6] };
  const result = placements(file, 0, 1, box);
  expect(result).toEqual({ total: 2, next: 1, regions: 2, blocks: [{
    pos: [3, 5, 6], block: sign.name, sign: { front: ["Top floor", "Boxes", "", "Привет"], back: ["Back"] },
  }] });
  expect(placements(file, result.next, 1, box).blocks).toEqual([{ block: stone.name, pos: [4, 5, 6] }]);
  expect(placements(file, 0, 64, { from: [7, 6, 5], to: [7, 6, 5] }).total).toBe(0);
  expect(materials(file).counts).toEqual({ [stone.name]: 3, [sign.name]: 1 });
});

it("keeps large pages out of context while preserving the same cursor for workspace processing", () => {
  const file = schematic([region("big", [0, 0, 0], [4097, 1, 1], [air, stone],
    [...Array(128).fill(0x5555555555555555n), 1n])]);
  expect(placements(file).next).toBe(64);
  const saved = placementFile(file, 0);
  expect(saved.next).toBe(4096);
  expect(saved.blocks).toHaveLength(4096);
  expect(placementFile(file, saved.next!).blocks).toEqual([{ pos: [4096, 0, 0], block: stone.name }]);
});

it.each(["sponge2", "sponge3", "structure", "palettes", "legacy"] as const)("normalizes %s and rejects invalid data before gameplay", format => {
  const result = placementFile(alternateArch(format), 0);
  expect(result.total).toBe(2);
  expect(result.blocks.map(b => b.pos)).toEqual([[0, 0, 0], [2, 0, 0]]);
  const cells = prepareBuild(result, [-10, 60, 90]);
  const states = format.startsWith("sponge") ? ["minecraft:oak_log[axis=y]", "minecraft:oak_log[axis=y]"]
    : format === "structure" || format === "palettes" ? ["minecraft:stone", "minecraft:stone"] : ["legacy:1", "legacy:3"];
  expect(cells).toEqual([[[-10, 60, 90], states[0]], [[-8, 60, 90], states[1]]]);
  expect(() => placements(alternateArch(format, true))).toThrow();
});

it.each(["sponge2", "sponge3"] as const)("uses the signed %s offset for scans, boxes and builds", format => {
  const file = alternateArch(format, false, [-3, 1, 4]);
  expect(placements(file).blocks.map(b => b.pos)).toEqual([[-3, 1, 4], [-1, 1, 4]]);
  const selected = placementFile(file, 0, { from: [-1, 1, 4], to: [-1, 1, 4] });
  expect(prepareBuild(selected, [10, 60, 20])).toEqual([[[9, 61, 24], "minecraft:oak_log[axis=y]"]]);
  expect(() => placements(alternateArch(format, false, [2, 3]))).toThrow();
});

it("refuses unsafe or ambiguous schematic selections without leaking tile payloads into a build", () => {
  const point = (x: number, block = "minecraft:stone") => ({ pos: [x, 0, 0] as [number, number, number], block });
  const origin: [number, number, number] = [0, 60, 0];
  for (const blocks of [[], [point(0), point(0)], [point(1), point(141)], [point(30_000_000)],
    [point(0, "minecraft:stone; command")], [point(0, "unknown:blocks")]])
    expect(() => prepareBuild({ blocks }, origin)).toThrow();
  expect(() => prepareBuild({ blocks: [point(0)], next: 1 }, origin)).toThrow();
  const name = "minecraft:oak_sign";
  const file = schematic([region("sign", [0, 1, 0], [1, 1, 1], [air, { name }], [1n],
    [signEntity([0, 0, 0], ["hello"], [])])]);
  expect(prepareBuild(placements(file), origin)).toEqual([[[0, 61, 0], name]]);
});

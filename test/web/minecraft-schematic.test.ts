import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { materials, placements } from "../../src/minecraft/litematic.js";
import { region, schematic, testArch } from "../helpers/litematic.js";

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

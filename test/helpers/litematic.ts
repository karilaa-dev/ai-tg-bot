import { gzipSync } from "node:zlib";

// Tiny NBT writer for fixtures. A packed word is given explicitly so these
// examples do not depend on the bit decoder under test.
function int(n: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32BE(n);
  return bytes;
}
function long(n: bigint) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(n);
  return bytes;
}
function string(s: string) {
  const bytes = Buffer.from(s);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(bytes.length);
  return Buffer.concat([size, bytes]);
}
const end = Buffer.of(0);
const tag = (type: number, name: string, ...data: Buffer[]) => Buffer.concat([Buffer.of(type), string(name), ...data]);
const compound = (name: string, ...parts: Buffer[]) => tag(10, name, ...parts, end);
const numberTag = (name: string, n: number) => tag(3, name, int(n));
type Vec = [number, number, number];
const vector = (name: string, [x, y, z]: Vec) => compound(name, numberTag("x", x), numberTag("y", y), numberTag("z", z));
const list = (name: string, ...items: Buffer[]) => tag(9, name, Buffer.of(10), int(items.length), ...items);

type State = { name: string; properties?: Record<string, string> };
export function signEntity([x, y, z]: Vec, front: string[], back: string[]) {
  const side = (name: string, rows: string[]) => compound(name,
    tag(9, "messages", Buffer.of(8), int(rows.length), ...rows.map(string)));
  return Buffer.concat([numberTag("x", x), numberTag("y", y), numberTag("z", z),
    side("front_text", front), side("back_text", back), end]);
}

export function region(name: string, pos: Vec | undefined, size: Vec, palette: State[], words: bigint[], tiles: Buffer[] = []) {
  const items = palette.map(({ name, properties }) => Buffer.concat([
    tag(8, "Name", string(name)),
    ...(properties ? [compound("Properties", ...Object.entries(properties).map(([k, v]) => tag(8, k, string(v))))] : []),
    end,
  ]));
  return compound(name, ...(pos ? [vector("Position", pos)] : []), vector("Size", size), list("BlockStatePalette", ...items),
    tag(12, "BlockStates", int(words.length), ...words.map(long)), list("Entities"), list("TileEntities", ...tiles),
    list("PendingBlockTicks"), list("PendingFluidTicks"));
}

export function schematic(regions: Buffer[], metadata?: Buffer) {
  return gzipSync(compound("", numberTag("Version", 6), numberTag("SubVersion", 1), numberTag("MinecraftDataVersion", 5141),
    ...(metadata ? [metadata] : []), compound("Regions", ...regions)));
}

/** Seven blocks. The origin is the bottom of the left pillar, extending toward +X. */
export function testArch(): Buffer {
  const size: Vec = [3, 3, 1];
  const timestamp = long(1_798_675_200_000n);
  const metadata = compound("Metadata", tag(8, "Name", string("Calcite arch")), tag(8, "Author", string("Toybox")),
    tag(8, "Description", string("Stone brick pillars with an oak lintel")), vector("EnclosingSize", size),
    numberTag("RegionCount", 1), numberTag("TotalBlocks", 7), numberTag("TotalVolume", 9),
    tag(4, "TimeCreated", timestamp), tag(4, "TimeModified", timestamp), tag(11, "PreviewImageData", int(0)));
  // Three rows, encoded bottom up in pairs of bits. The first X position occupies the low pair.
  const states = [0b10_10_10_01_00_01_01_00_01n];
  const palette = ["minecraft:air", "minecraft:stone_bricks", "minecraft:oak_planks"].map(name => ({ name }));
  return schematic([region("Arch", [0, 0, 0], size, palette, states)], metadata);
}

/** Hollow 5×5, two-block doorway facing south, flat oak roof. */
export function testRoom() {
  const palette = ["minecraft:air", "minecraft:stone_bricks", "minecraft:oak_planks"].map(name => ({ name }));
  return schematic([0, 1, 2, 3].map(y => {
    let word = 0n;
    for (let z = 0; z < 5; z++) for (let x = 0; x < 5; x++) {
      const door = z === 4 && x === 2 && y < 2;
      const wall = (x === 0 || z === 0 || x === 4 || z === 4) && !door;
      word |= (y === 3 ? 2n : wall ? 1n : 0n) << BigInt(2 * (z * 5 + x));
    }
    return region("Course" + y, [0, y, 0], [5, 1, 5], palette, [word]);
  }));
}

export function alternateArch(format: "sponge2" | "sponge3" | "structure" | "palettes" | "legacy", corrupt = false, offset?: number[]) {
  const short = (key: string, value: number) => tag(2, key, int(value).subarray(2));
  const bytes = (key: string, values: number[]) => tag(7, key, int(values.length), Buffer.from(values));
  const point = (key: string, v: Vec) => tag(9, key, Buffer.of(3), int(3), ...v.map(int));
  const dims = [short("Width", 3), short("Height", 1), short("Length", 1)];
  if (format === "legacy") return gzipSync(compound("", ...dims, tag(8, "Materials", string("Alpha")),
    bytes("Blocks", [1, 0, 3]), bytes("AddBlocks", [corrupt ? 16 : 0, 0])));
  if (offset) dims.push(tag(11, "Offset", int(offset.length), ...offset.map(int)));
  if (format === "structure" || format === "palettes") {
    const block = (id: string) => Buffer.concat([tag(8, "Name", string("minecraft:" + id)), end]);
    const variant = (...items: Buffer[]) => Buffer.concat([Buffer.of(10), int(items.length), ...items]);
    const entry = (x: number) => Buffer.concat([point("pos", [x, 0, 0]), numberTag("state", corrupt ? 1 : 0), end]);
    return compound("", point("size", [3, 1, 1]),
      format === "structure" ? list("palette", block("stone"))
        : tag(9, "palettes", Buffer.of(9), int(2), variant(block("stone")), variant(block("dirt"), block("sand"))),
      list("blocks", entry(corrupt && format === "structure" ? 3 : 2), entry(0)));
  }
  const palette = compound("Palette", numberTag("minecraft:air", 0), numberTag("minecraft:oak_log[axis=y]", 1));
  const data = bytes(format === "sponge2" ? "BlockData" : "Data", corrupt ? [1, 0, 128] : [1, 0, 1]);
  return format === "sponge2" ? gzipSync(compound("Schematic", ...dims, palette, data))
    : gzipSync(compound("", compound("Schematic", ...dims, compound("Blocks", palette, data))));
}

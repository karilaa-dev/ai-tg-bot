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
export function region(name: string, pos: Vec | undefined, size: Vec, palette: State[], words: bigint[]) {
  const items = palette.map(({ name, properties }) => Buffer.concat([
    tag(8, "Name", string(name)),
    ...(properties ? [compound("Properties", ...Object.entries(properties).map(([k, v]) => tag(8, k, string(v))))] : []),
    end,
  ]));
  return compound(name, ...(pos ? [vector("Position", pos)] : []), vector("Size", size), list("BlockStatePalette", ...items),
    tag(12, "BlockStates", int(words.length), ...words.map(long)), list("Entities"), list("TileEntities"),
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

import { gunzipSync } from "node:zlib";

// Bound expansion, nesting and iteration before
// walking an uploaded file. Skip unrelated entity data and never execute it.
type Tag = null | string | number | Buffer | Tag[] | { [key: string]: Tag };
const invalid = () => new Error("Invalid or oversized Litematica schematic");
class Reader {
  offset = 0;
  remaining = 300_000;
  constructor(readonly bytes: Buffer) {}
  take(n: number) {
    if (n < 0 || this.offset + n > this.bytes.length) throw invalid();
    this.offset += n;
    return this.bytes.subarray(this.offset - n, this.offset);
  }
  string() { return this.take(this.take(2).readUInt16BE()).toString(); }
  tag(kind: number, depth = 0): Tag {
    if (--this.remaining < 0 || depth > 40) throw invalid();
    switch (kind) {
      // Keep only TAG_Int as a number and TAG_Long_Array as a buffer. A
      // different tag with the same byte length cannot stand in for BlockStates.
      case 1: this.take(1); return null;
      case 2: this.take(2); return null;
      case 3: return this.take(4).readInt32BE();
      case 4: case 6: this.take(8); return null;
      case 5: this.take(4); return null;
      case 7: case 11: this.take(this.take(4).readInt32BE() * (kind === 11 ? 4 : 1)); return null;
      case 12: return this.take(this.take(4).readInt32BE() * 8);
      case 8: return this.string();
      case 9: {
        const type = this.take(1)[0];
        const count = this.take(4).readInt32BE();
        if (count < 0 || count > this.remaining) throw invalid();
        return Array.from({ length: count }, () => this.tag(type, depth + 1));
      }
      case 10: {
        const obj = Object.create(null);
        for (;;) {
          const type = this.take(1)[0];
          if (!type) return obj;
          const key = this.string();
          if (Object.hasOwn(obj, key)) throw invalid();
          obj[key] = this.tag(type, depth + 1);
        }
      }
      default: throw invalid();
    }
  }
}
function compound(value: Tag) {
  if (!value || typeof value !== "object" || Buffer.isBuffer(value) || Array.isArray(value)) throw invalid();
  return value;
}
type Vec = [number, number, number];
type State = { block: string; properties?: Record<string, string> };
type Placement = State & { pos: Vec };

function vector(tag: Tag): Vec {
  const { x, y, z } = compound(tag);
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") throw invalid();
  return [x, y, z];
}

function blockState(item: Tag): State | null {
  const { Name: block, Properties: raw } = compound(item);
  if (typeof block !== "string" || !/^[a-z0-9_.-]{1,64}:[a-z0-9_./-]{1,150}$/.test(block)) throw invalid();
  if (/^minecraft:(air|cave_air|void_air)$/.test(block)) return null;
  if (raw === undefined) return { block };
  const properties = compound(raw);
  const entries = Object.entries(properties);
  if (entries.length > 32) throw invalid();
  for (const [key, value] of entries) {
    if (!/^[a-z0-9_]{1,64}$/.test(key) || typeof value !== "string" || !/^[a-z0-9_-]{1,64}$/.test(value)) throw invalid();
  }
  return { block, properties: properties as Record<string, string> };
}

const maxVolume = 8_000_000;
function decode(bytes: Buffer, page?: { offset: number; limit: number }) {
  const nbt = new Reader(gunzipSync(bytes, { maxOutputLength: 32 * 1024 ** 2 }));
  if (nbt.take(1)[0] !== 10) throw invalid();
  nbt.string();
  const regions = Object.values(compound(compound(nbt.tag(10)).Regions));
  if (!regions.length || regions.length > 1024 || nbt.offset !== nbt.bytes.length) throw invalid();
  const counts = new Map<string, number>();
  const blocks: Placement[] = [];
  let cells = 0, total = 0;
  for (const value of regions) {
    const region = compound(value);
    const size = vector(region.Size);
    const [width, height, depth] = size.map(Math.abs);
    const volume = width * height * depth;
    if (!volume || (cells += volume) > maxVolume) throw invalid();
    // Negative extents include the anchor. Storage always starts at the
    // minimum corner and runs in increasing X, then Z, then Y order.
    const origin = page ? vector(region.Position) : [0, 0, 0];
    const [x, y, z] = origin.map((base, axis) => base + Math.min(0, size[axis] + 1));
    const array = region.BlockStates;
    if (!Array.isArray(region.BlockStatePalette) || !Buffer.isBuffer(array)) throw invalid();
    const palette = region.BlockStatePalette.map(blockState);
    const bits = Math.max(2, Math.ceil(Math.log2(palette.length)));
    if (!palette.length || palette.length > 65536 || array.length !== Math.ceil(bits * volume / 64) * 8) throw invalid();
    // The NBT longs are big endian. Palette indices run from the low bits
    // upward across word boundaries, with no padding between values.
    let available = 0, pool = 0, offset = 0;
    const totals = new Uint32Array(palette.length);
    const radix = 2 ** bits;
    for (let i = 0; i < volume; i++) {
      if (available < bits) {
        pool += array.readUInt32BE(offset ^ 4) * 2 ** available;
        offset += 4;
        available += 32;
      }
      const index = pool % radix;
      if (index >= palette.length) throw invalid();
      pool = Math.floor(pool / radix);
      available -= bits;
      const state = palette[index];
      if (!state) continue;
      if (page && total >= page.offset && blocks.length < page.limit) {
        const pos: Vec = [x + i % width, y + Math.floor(i / (width * depth)), z + Math.floor(i / width) % depth];
        blocks.push({ pos, ...state });
      }
      totals[index]++;
      total++;
    }
    palette.forEach((state, i) => {
      if (state && totals[i]) counts.set(state.block, (counts.get(state.block) ?? 0) + totals[i]);
    });
  }
  return { regions: regions.length, counts, blocks, total };
}

export function materials(bytes: Buffer) {
  const { regions, counts } = decode(bytes);
  return { regions, counts: Object.fromEntries(counts),
    note: "Block counts by ID across regions. Overlaps, double blocks and block-to-item conversions need review." };
}

/** Offset counts non-air states across all regions. Coordinates are relative to the schematic origin. */
export function placements(bytes: Buffer, offset = 0, limit = 64) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > maxVolume ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw invalid();
  const { regions, blocks, total } = decode(bytes, { offset, limit });
  const next = offset + blocks.length;
  return { regions, blocks, total, next: next < total ? next : undefined };
}

import { gunzipSync } from "node:zlib";

// Bound expansion, nesting and iteration before
// walking an uploaded file. Skip unrelated entity data and never execute it.
type Tag = null | string | number | Uint8Array | Tag[] | { [key: string]: Tag };
const invalid = () => new Error("Invalid or oversized Minecraft schematic");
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
      // Keep the byte and long arrays distinct. A tag with the same
      // byte length must never stand in for a packed BlockStates array.
      case 1: this.take(1); return null;
      case 2: return this.take(2).readInt16BE();
      case 3: return this.take(4).readInt32BE();
      case 4: case 6: this.take(8); return null;
      case 5: this.take(4); return null;
      case 7: {
        const data = this.take(this.take(4).readInt32BE());
        return new Uint8Array(data.buffer, data.byteOffset, data.length);
      }
      case 11: {
        // Sponge Offset is a signed TAG_Int_Array. Skip large unrelated
        // arrays (for example preview pixels) without expanding them.
        const data = this.take(this.take(4).readInt32BE() * 4);
        return data.length === 12 ? [data.readInt32BE(0), data.readInt32BE(4), data.readInt32BE(8)] : null;
      }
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
  if (!value || typeof value !== "object" || value instanceof Uint8Array || Array.isArray(value)) throw invalid();
  return value;
}
type Vec = [number, number, number];
type State = { block: string; properties?: Record<string, string> };
type Sign = { front?: string[]; back?: string[] };
type Placement = State & { pos: Vec; sign?: Sign };
export type BlockBox = { from: Vec; to: Vec };

function plainText(value: unknown, depth = 0): string {
  if (depth > 8) return "";
  if (typeof value === "string") return value.slice(0, 200);
  if (Array.isArray(value)) return value.slice(0, 32).map(x => plainText(x, depth + 1)).join("").slice(0, 200);
  if (!value || typeof value !== "object") return "";
  const { text, extra } = value as { text?: unknown; extra?: unknown };
  // Only literal text is useful here. Discard all actions, selectors,
  // click/hover events, NBT lookups and formatting instructions.
  return ((typeof text === "string" ? text : "") + plainText(extra, depth + 1)).slice(0, 200);
}

function signLine(raw: Tag) {
  // Older schematics encode JSON components as NBT strings. Recent ones
  // store the components directly, including plain string lines.
  let value: unknown = raw;
  if (typeof raw === "string" && /^\s*[{"\[]/.test(raw)) {
    try { value = JSON.parse(raw); } catch { /* A plain-text line. */ }
  }
  return plainText(value).replace(/[\u0000-\u001f\u007f]/g, " ");
}

function signTexts(tag: Tag) {
  const signs = new Map<string, Sign>();
  if (!Array.isArray(tag)) return signs;
  for (const entry of tag) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry instanceof Uint8Array) continue;
    const { x, y, z } = entry;
    if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") continue;
    const side = (raw: Tag) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw instanceof Uint8Array || !Array.isArray(raw.messages)) return;
      return raw.messages.slice(0, 4).map(signLine);
    };
    const front = side(entry.front_text) ?? (entry.Text1 !== undefined
      ? [1, 2, 3, 4].map(i => signLine(entry["Text" + i])) : undefined);
    const back = side(entry.back_text);
    if (front || back) signs.set([x, y, z].join(","), { front, back });
  }
  return signs;
}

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
// All supported formats enter the same bounded placement iterator. No raw
// NBT reaches the game, including nested inventory and command block data.
type Region = {
  origin: Vec; size: Vec; palette: (State | null)[]; index: (i: number) => number; tiles?: Tag;
};
function volumeOf([w, h, d]: Vec) {
  if (w <= 0 || h <= 0 || d <= 0 || w * h * d > maxVolume) throw invalid();
  return w * h * d;
}

function litematic(value: Tag, needPosition: boolean): Region {
  const region = compound(value);
  const size = vector(region.Size);
  const extent: Vec = [Math.abs(size[0]), Math.abs(size[1]), Math.abs(size[2])];
  const volume = volumeOf(extent);
  // Negative extents include the anchor. Storage starts at the minimum corner.
  const origin: Vec = needPosition ? vector(region.Position) : [0, 0, 0];
  for (let i = 0; i < 3; i++) origin[i] += Math.min(0, size[i] + 1);
  const array = region.BlockStates;
  if (!Array.isArray(region.BlockStatePalette) || !Buffer.isBuffer(array)) throw invalid();
  const palette = region.BlockStatePalette.map(blockState);
  const bits = Math.max(2, Math.ceil(Math.log2(palette.length)));
  if (!palette.length || palette.length > 65536 || array.length !== Math.ceil(bits * volume / 64) * 8) throw invalid();
  // Big-endian NBT longs with indices packed from the low bit across words.
  let available = 0, pool = 0, offset = 0;
  const radix = 2 ** bits;
  return { origin, size: extent, palette, tiles: region.TileEntities, index() {
    if (available < bits) {
      pool += array.readUInt32BE(offset ^ 4) * 2 ** available;
      offset += 4;
      available += 32;
    }
    const index = pool % radix;
    pool = Math.floor(pool / radix);
    available -= bits;
    return index;
  } };
}

function bytesOf(tag: Tag) {
  if (!(tag instanceof Uint8Array) || Buffer.isBuffer(tag)) throw invalid();
  return tag;
}

function triple(tag: Tag): Vec {
  if (!Array.isArray(tag) || tag.length !== 3 || !tag.every(n => typeof n === "number")) throw invalid();
  return [tag[0], tag[1], tag[2]];
}

function structure(root: Record<string, Tag>): Region {
  // Vanilla structure NBT is sparse. Keep absent positions separate from
  // palette entry zero, which need not be air.
  const size = triple(root.size);
  const volume = volumeOf(size);
  // Always use variant zero so scanning, material counts and building agree.
  const selected = Array.isArray(root.palettes) ? root.palettes[0] : root.palette;
  if (!Array.isArray(selected) || !Array.isArray(root.blocks) || !selected.length || selected.length > 65535) throw invalid();
  const palette = [null, ...selected.map(blockState)];
  const indexes = new Uint16Array(volume);
  for (const value of root.blocks) {
    const { pos, state } = compound(value);
    const xyz = triple(pos);
    if (xyz.some((n, i) => n < 0 || n >= size[i]) || typeof state !== "number" || state < 0 || state >= selected.length) throw invalid();
    const i = (xyz[1] * size[2] + xyz[2]) * size[0] + xyz[0];
    if (indexes[i]) throw invalid();
    indexes[i] = state + 1;
  }
  return { origin: [0, 0, 0], size, palette, index: i => indexes[i] };
}

function worldEdit(root: Record<string, Tag>): Region {
  const body = root.Schematic === undefined ? root : compound(root.Schematic);
  const size = triple([body.Width, body.Height, body.Length]);
  const volume = volumeOf(size);
  if (body.Materials === "Alpha") {
    // MCEdit uses pre-flattening numeric IDs. The pinned Baritone port
    // resolves them through its own table and ignores legacy metadata.
    const data = bytesOf(body.Blocks), high = body.AddBlocks === undefined ? undefined : bytesOf(body.AddBlocks);
    if (data.length !== volume || (high && high.length !== Math.ceil(volume / 2))) throw invalid();
    const palette = Array.from({ length: 256 }, (_, id) => id ? { block: "legacy:" + id } : null);
    if (high?.some(n => !!n)) throw invalid(); // No ID above 255 is mapped by this player.
    return { origin: [0, 0, 0], size, palette, index: i => data[i] };
  }
  // Sponge v2 and v3 store one unsigned VarInt per cell in X-Z-Y order.
  const blocks = body.Blocks === undefined ? body : compound(body.Blocks);
  const data = bytesOf(body.Blocks === undefined ? blocks.BlockData : blocks.Data);
  const entries = Object.entries(compound(blocks.Palette));
  if (!entries.length || entries.length > 65536) throw invalid();
  const palette = new Array<State | null>(entries.length);
  for (const [spec, id] of entries) {
    if (typeof id !== "number" || id < 0 || id >= entries.length || id in palette) throw invalid();
    const match = /^([^\[]+)(?:\[([a-z0-9_=,-]+)\])?$/.exec(spec);
    if (!match) throw invalid();
    const properties: Record<string, string> = Object.create(null);
    if (match[2]) for (const pair of match[2].split(",")) {
      const parts = pair.split("=");
      if (parts.length !== 2 || parts[0] in properties) throw invalid();
      properties[parts[0]] = parts[1];
    }
    palette[id] = blockState(match[2] ? { Name: match[1], Properties: properties } : { Name: match[1] });
  }
  const origin: Vec = body.Offset === undefined ? [0, 0, 0] : triple(body.Offset);
  let offset = 0;
  return { origin, size, palette, index(i) {
    let index = 0;
    for (let shift = 0; shift <= 14 && offset < data.length; shift += 7) {
      const byte = data[offset++];
      index |= (byte & 127) << shift;
      if (byte < 128) {
        if (i + 1 === volume && offset !== data.length) throw invalid();
        return index;
      }
    }
    throw invalid();
  } };
}

function decode(bytes: Buffer, page?: { offset: number; limit: number; box?: BlockBox }) {
  const maxOutputLength = 32 * 1024 ** 2;
  const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength }) : bytes;
  if (raw.length > maxOutputLength) throw invalid();
  const nbt = new Reader(raw);
  if (nbt.take(1)[0] !== 10) throw invalid();
  nbt.string();
  const root = compound(nbt.tag(10));
  if (nbt.offset !== nbt.bytes.length) throw invalid();
  const parts = root.Regions === undefined ? undefined : Object.values(compound(root.Regions));
  if (parts && (!parts.length || parts.length > 1024)) throw invalid();
  const regions = parts ? parts.map(r => litematic(r, !!page)) : [root.size !== undefined ? structure(root) : worldEdit(root)];
  const counts = new Map<string, number>();
  const blocks: Placement[] = [];
  let cells = 0, total = 0;
  const box = page?.box;
  const bounds = box && box.from.map((a, i) => [Math.min(a, box.to[i]), Math.max(a, box.to[i])]);
  for (const region of regions) {
    const { origin: [x, y, z], size: [width, , depth], palette } = region;
    const volume = volumeOf(region.size);
    if ((cells += volume) > maxVolume) throw invalid();
    const signs = page && region.tiles ? signTexts(region.tiles) : undefined;
    const totals = new Uint32Array(palette.length);
    for (let i = 0; i < volume; i++) {
      const index = region.index(i);
      if (index >= palette.length) throw invalid();
      const state = palette[index];
      if (!state) continue;
      const include = page && total >= page.offset && blocks.length < page.limit;
      if (bounds || include) {
        const dx = i % width, dy = Math.floor(i / (width * depth)), dz = Math.floor(i / width) % depth;
        const pos: Vec = [x + dx, y + dy, z + dz];
        if (bounds && (pos[0] < bounds[0][0] || pos[0] > bounds[0][1] || pos[1] < bounds[1][0]
            || pos[1] > bounds[1][1] || pos[2] < bounds[2][0] || pos[2] > bounds[2][1])) continue;
        if (include) {
          const sign = state.block.endsWith("_sign") && signs?.get([dx, dy, dz].join(","));
          blocks.push({ pos, ...state, ...(sign && { sign }) });
        }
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
    note: [...counts.keys()].some(id => id.startsWith("legacy:"))
      ? "MCEdit numeric block IDs use Baritone’s legacy table. Data values are ignored. Convert detailed variants to a modern format first."
      : "Block counts by ID across regions. Overlaps, double blocks and block-to-item conversions need review." };
}

/** Offset counts non-air states across all regions. Coordinates are relative to the schematic origin. */
export function placements(bytes: Buffer, offset = 0, limit = 64, box?: BlockBox) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > maxVolume ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > 64) throw invalid();
  return page(bytes, offset, limit, box);
}

// Larger pages go straight to the shared workspace and never into the prompt.
export function placementFile(bytes: Buffer, offset: number, box?: BlockBox) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > maxVolume) throw invalid();
  return page(bytes, offset, 4096, box);
}

function page(bytes: Buffer, offset: number, limit: number, box?: BlockBox) {
  const { regions, blocks, total } = decode(bytes, { offset, limit, box });
  const next = offset + blocks.length;
  return { regions, blocks, total, next: next < total ? next : undefined };
}

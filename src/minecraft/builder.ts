import { z } from "zod";

const point = z.tuple([z.int(), z.int(), z.int()]);
export const blockBox = z.strictObject({ from: point, to: point });
export const schematic = z.strictObject({ id: z.uuid(), origin: point, box: blockBox.optional() });
const state = /^(?:legacy:[1-9][0-9]{0,3}|minecraft:[a-z0-9_]+(?:\[[a-z0-9_]+=[a-z0-9_-]+(?:,[a-z0-9_]+=[a-z0-9_-]+)*\])?)$/;
export const buildCells = z.array(z.tuple([point, z.string().max(1024).regex(state)])).min(1).max(4096);
export type BuildCells = z.infer<typeof buildCells>;
type Placement = { pos: [number, number, number]; block: string; properties?: Record<string, string> };

// Each action gets an immutable slice. The client never resolves an upload
// ID or receives a user path, a raw NBT tree or an executable command.
export function prepareBuild(page: { blocks: Placement[]; next?: number }, origin: Placement["pos"]): BuildCells {
  if (page.next !== undefined || page.blocks.length > 4096)
    throw new Error("Select a smaller schematic box of up to 4096 non-air blocks.");
  if (!page.blocks.length) throw new Error("No non-air blocks in that selection.");
  const seen = new Set<string>(), low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  const cells: BuildCells = page.blocks.map(({ pos, block, properties }) => {
    const world: Placement["pos"] = [pos[0] + origin[0], pos[1] + origin[1], pos[2] + origin[2]];
    for (let i = 0; i < 3; i++) {
      const n = world[i];
      if (!Number.isSafeInteger(n) || (i === 1 ? n < -2048 || n > 2047 : Math.abs(n) > 29_999_984))
        throw new Error("Schematic extends outside the world.");
      low[i] = Math.min(low[i], n);
      high[i] = Math.max(high[i], n);
    }
    const key = world.join(",");
    if (seen.has(key)) throw new Error("Overlapping schematic regions. Resolve the overlap before building.");
    seen.add(key);
    const props = Object.entries(properties ?? {}).map(([k, v]) => k + "=" + v);
    return [world, props.length ? block + "[" + props.join(",") + "]" : block];
  });
  const size = high.map((n, i) => n - low[i] + 1);
  if (size.some(n => n > 128) || size[0] * size[1] * size[2] > 65536 || JSON.stringify(cells).length > 524288)
    throw new Error("Select a smaller room or layer. Limit the box to 128 per axis and 65536 cells.");
  if (!buildCells.safeParse(cells).success) throw new Error("Unsupported block in this part of the schematic.");
  return cells;
}

export function checkBuild(lines: string[], cells?: BuildCells) {
  if (lines.filter(line => line.startsWith("baritone build ")).length !== (cells ? 1 : 0))
    throw new Error("Use exactly one baritone build --for SECONDS with a schematic {id,origin,box?} in mc_play.");
}

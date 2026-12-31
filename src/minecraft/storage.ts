import { sql } from "drizzle-orm";
import { z } from "zod";
import { queryOne, type SqlExecutor } from "../db/sql.js";
import type { Entry } from "./store.js";
import type { materials } from "./litematic.js";

// Each row is the latest observation of a physical container. The events table
// retains earlier reads, attempts and outcomes. Missing slots represent an
// interrupted or unsuccessful check, distinct from a verified empty container.
export const storageSchema = sql`create table if not exists minecraft_storage (
  thread_id text not null references toybox_threads(id), dimension text not null, pos text not null,
  other_pos text, block text, at_ms integer not null, action_id text not null, task text, slots text,
  primary key(thread_id, dimension, pos)
)`;

const position = z.tuple([z.int(), z.int(), z.int()]);
export const storageObservation = z.object({
  dimension: z.string().min(1).max(256),
  container: z.object({ pos: position, block: z.string().min(1).max(160), parts: z.array(position).min(1).max(2).optional() }),
  storageSize: z.int().min(1).max(54).optional(),
  storage: z.array(z.object({
    slot: z.int().min(0).max(53), item: z.string().min(1).max(160), count: z.int().positive().max(999),
    name: z.string().max(256).optional(), damage: z.int().optional(), enchanted: z.boolean().optional(),
  })).max(54),
});
type Change = Pick<Entry, "task" | "storageIntent" | "result"> & { at: number; actionId: string; dimension?: string };
export async function recordStorage(db: SqlExecutor, thread: string, change: Change) {
  const { actionId, at, task, storageIntent } = change;
  if (storageIntent?.op === "move_stack") {
    // A click through another ender chest can change the same inventory, even
    // across dimensions. An unknown target may be one, so invalidate up front.
    await db.execute(sql`update minecraft_storage set slots = null
      where thread_id = ${thread} and block in ('ender_chest','minecraft:ender_chest')
        and not exists (select 1 from minecraft_storage where thread_id = ${thread}
          and dimension = ${change.dimension ?? null}
          and (pos = ${storageIntent.pos.join(",")} or other_pos = ${storageIntent.pos.join(",")})
          and block not in ('ender_chest','minecraft:ender_chest'))`);
  }
  if (storageIntent && change.dimension) {
    // Invalidate before dispatch. An uncertain click or a failed open must
    // never make the previous contents look freshly verified.
    const pos = storageIntent.pos.join(",");
    const updated = await queryOne(db, sql`update minecraft_storage set slots = null,
      at_ms = ${at}, action_id = ${actionId}, task = ${task ?? null}
      where thread_id = ${thread} and dimension = ${change.dimension} and (pos = ${pos} or other_pos = ${pos})
      returning pos`);
    // A generic interaction may open a crafting table. Only erase an
    // existing observation until the returned screen confirms it is storage.
    if (!updated && storageIntent.op !== "interact") await db.execute(sql`insert into minecraft_storage(thread_id,dimension,pos,at_ms,action_id,task)
      values(${thread},${change.dimension},${pos},${at},${actionId},${task ?? null})`);
    return;
  }
  const parsed = storageObservation.safeParse(change.result);
  if (!parsed.success) return;
  const { container, storage, storageSize, dimension } = parsed.data;
  if (new Set(storage.map(s => s.slot)).size !== storage.length || storage.some(s => s.slot >= (storageSize ?? 54))) return;
  const [pos, other] = (container.parts ?? [container.pos]).map(part => part.join(",")).sort();
  if (container.pos.join(",") !== pos && container.pos.join(",") !== other) return;
  // Both halves of a double chest share one menu. Every ender chest also
  // opens the same personal inventory across all dimensions.
  const ender = container.block.replace(/^minecraft:/, "") === "ender_chest";
  const previous = await queryOne<{ task: string | null }>(db, sql`select task from minecraft_storage
    where thread_id = ${thread} and action_id = ${actionId}`);
  await db.execute(sql`delete from minecraft_storage where thread_id = ${thread} and (
    action_id = ${actionId} or (dimension = ${dimension} and (pos in (${pos},${other ?? null})
      or other_pos in (${pos},${other ?? null}))) or (${ender ? 1 : 0} and block in ('ender_chest','minecraft:ender_chest')))`);
  await db.execute(sql`insert into minecraft_storage(thread_id,dimension,pos,other_pos,block,at_ms,action_id,task,slots)
    values(${thread},${dimension},${pos},${other ?? null},${container.block},${at},${actionId},
      ${previous?.task ?? task ?? null},${JSON.stringify(storage)})`);
}

export interface StorageQuery {
  view?: "totals" | "containers"; offset?: number; item?: string; dimension?: string; task?: string; schematic?: string;
}

export async function storageReport(db: SqlExecutor, thread: string, query: StorageQuery, build?: ReturnType<typeof materials>) {
  const { offset = 0, item, dimension, task } = query;
  const where = sql`thread_id = ${thread} ${task ? sql`and task = ${task}` : sql``}
    ${dimension ? sql`and dimension = ${dimension}` : sql``}`;
  return db.transaction(async tx => {
    const coverage = await queryOne(tx, sql`select count(slots) as verified, count(*) - count(slots) as unverified,
      min(case when slots is not null then at_ms end) as oldestMs, max(case when slots is not null then at_ms end) as newestMs
      from minecraft_storage where ${where}`);
    const note = "Latest observations only. Unknown or unchecked containers and player inventory are excluded. Reinspect before moving items.";
    if (query.view === "containers") {
      const rows = await tx.query<{ dimension: string; pos: string; other_pos: string | null; at_ms: number;
        task: string | null; block: string | null; slots: string | null }>(sql`select dimension,pos,other_pos,at_ms,task,block,slots
        from minecraft_storage where ${where}
        ${item ? sql`and exists (select 1 from json_each(slots) where json_extract(value,'$.item') = ${item})` : sql``}
        order by at_ms desc, dimension, pos limit 9 offset ${offset}`);
      return { coverage, note, next: rows.length > 8 ? offset + 8 : undefined,
        containers: rows.slice(0,8).map(row => ({
          dimension: row.dimension, pos: row.pos.split(",").map(Number), other: row.other_pos?.split(",").map(Number),
          at: row.at_ms, task: row.task, block: row.block, slots: row.slots ? JSON.parse(row.slots) : null,
        })) };
    }
    const totals = await tx.query<{ item: string; stored: number }>(sql`select json_extract(value,'$.item') as item,
      sum(json_extract(value,'$.count')) as stored from minecraft_storage, json_each(slots)
      where ${where} group by item order by item`);
    const available = new Map(totals.map(row => [row.item, row.stored]));
    const ids = item ? [item] : [...new Set([...Object.keys(build?.counts ?? {}), ...available.keys()])];
    return { coverage, note, schematic: build && { regions: build.regions, note: build.note,
      comparison: "Raw matching IDs only. Review block-to-item conversions before treating a difference as a shortage." },
      next: ids.length > offset + 100 ? offset + 100 : undefined,
      totals: ids.slice(offset, offset + 100).map(id => {
        const stored = available.get(id) ?? 0;
        const blocks = build?.counts[id] ?? 0;
        return build ? { item: id, stored, blocks, difference: blocks - stored } : { item: id, stored };
      }) };
  });
}

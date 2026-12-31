import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { notebookRecall, notebookSchemas, notebookTool, readNotebook } from "../../src/minecraft/notebook.js";
import { MinecraftStore, required } from "../../src/minecraft/store.js";

const profile = { name: "Builder", uuid: "a".repeat(32) };
const server = { address: "world.test", motd: "Test server", version: "26.4.1", protocol: 779 };
const signal = new AbortController().signal;
const place = { name: "North dock", note: "Spare boats under stairs", dimension: "overworld", position: [-83, 64, 14] };
let store: MinecraftStore;

async function bot(user = 42) {
  const owner = await store.load(user);
  required(owner);
  return owner;
}
async function setup(user: number) {
  await store.link(user, profile, "fixture");
  await store.confirm(user, profile.uuid, server);
}
beforeEach(async () => {
  store = new MinecraftStore(await mkdtemp(join(tmpdir(), "mc-notebook-")), 1_000);
  await setup(42);
});
afterEach(async () => {
  await store.close();
  await rm(store.root, { recursive: true, force: true });
});

async function locations(input: z.infer<typeof notebookSchemas.mc_locations>) {
  return notebookTool(await store.database(42), await bot(), { tool: "mc_locations", args: notebookSchemas.mc_locations.parse(input) }, signal);
}
async function journal(input: z.infer<typeof notebookSchemas.mc_journal>) {
  return notebookTool(await store.database(42), await bot(), { tool: "mc_journal", args: notebookSchemas.mc_journal.parse(input) }, signal);
}
async function read(user = 42) { return readNotebook(await store.database(user), await bot(user)); }

it("persists named places and Markdown privately per player and server across restarts", async () => {
  const db = await store.database(42);
  const original = await bot();
  expect(await notebookRecall(db, original)).toBeUndefined();
  await locations({ action: "save", ...place });
  await journal({ action: "append", text: "## House\nThe spruce gate leads home." });
  const snapshot = await read();
  expect(snapshot.locations).toMatchObject([{ ...place, dimension: "minecraft:overworld", revision: 1 }]);
  expect(await notebookRecall(db, original)).toMatchObject({
    recentLocations: [{ name: place.name, note: place.note }], journalTail: snapshot.journal.text,
  });
  await setup(43);
  expect(await read(43)).toEqual({ locations: [], journal: { text: "", revision: 0 } });
  const swap = (address: string) => db.execute(sql`update minecraft_bots set server=json_set(server,'$.address',${address})`);
  await swap("world.test:25565");
  expect(await read()).toEqual({ locations: [], journal: { text: "", revision: 0 } });
  expect(await notebookRecall(db, await bot())).toBeUndefined();
  await expect(readNotebook(db, original)).rejects.toThrow(/changed/);
  await expect(notebookRecall(db, original)).rejects.toThrow(/changed/);
  await expect(notebookTool(db, original, { tool: "mc_journal", args: { action: "append", text: "Stale" } }, signal))
    .rejects.toThrow(/changed/);
  await journal({ action: "append", text: "Another world" });
  await swap(server.address.toUpperCase());
  await store.close();
  store = new MinecraftStore(store.root, 1_000);
  expect(await read()).toEqual(snapshot);
});

it("saves the current player position only from this live session, or explicit coordinates offline", async () => {
  const here = { action: "save", name: "Dock" } as const;
  await expect(locations(here)).rejects.toThrow(/current/);
  await expect(locations({ ...here, position: place.position })).rejects.toThrow(/dimension/);
  await store.change(42, ({ state }) => {
    state.player = "online";
    state.session = crypto.randomUUID();
    state.started = 100;
    state.last = { position: [0, 70, -9], dimension: "minecraft:the_nether", health: 20, food: 19, used: 2, at: 90 };
  });
  await expect(locations(here)).rejects.toThrow(/current/);
  await store.change(42, ({ state }) => { state.last!.at = 120; });
  expect(await locations(here)).toMatchObject({ name: "Dock", position: [0, 70, -9], dimension: "minecraft:the_nether" });
  await store.change(42, ({ state }) => { state.death = state.last; });
  await expect(locations({ ...here, name: "Elsewhere" })).rejects.toThrow(/current/);
});

it("matches names and notes in any case, pages results, and checks revisions for updates and deletes", async () => {
  await locations({ action: "save", ...place, name: "Причал", note: "Лодки у сходів" });
  await expect(locations({ action: "save", ...place, dimension: "minecraft:overworld", name: "причал" })).rejects.toThrow(/already/);
  await locations({ action: "save", ...place, dimension: "the_nether", name: "Причал" });
  expect(await locations({ action: "list", query: "ЛОДКИ", dimension: "overworld" }))
    .toMatchObject({ locations: [{ name: "Причал" }] });
  const [saved] = (await read()).locations;
  const edit = { id: saved.id, revision: saved.revision };
  expect(await locations({ action: "update", ...edit, note: "Boats moved" })).toMatchObject({ ...saved, at: expect.any(Number), revision: 2, note: "Boats moved" });
  await expect(locations({ action: "delete", ...edit })).rejects.toThrow(/changed/);
  await expect(locations({ action: "update", ...edit, note: "Outdated" })).rejects.toThrow(/changed/);
  await locations({ action: "delete", ...edit, revision: 2 });
  for (let i = 0; i < 16; i++) await locations({ action: "save", ...place, name: "Beacon " + i });
  expect(await locations({ action: "list" })).toMatchObject({ next: 16 });
  expect(await locations({ action: "list", offset: 16 })).toMatchObject({ locations: [expect.objectContaining({ name: expect.any(String) })] });
  expect((await notebookRecall(await store.database(42), await bot()))?.recentLocations).toHaveLength(4);
});

it("serializes concurrent journal appends and requires a unique match and current revision for edits", async () => {
  const first = "Oak chest by the dock.";
  const second = "Spruce chest by the entrance.";
  await Promise.all([journal({ action: "append", text: first }), journal({ action: "append", text: second })]);
  const { text, revision } = (await read()).journal;
  expect(revision).toBe(2);
  expect(text.split("\n\n").sort()).toEqual([first, second]);
  await expect(journal({ action: "edit", revision, find: "chest", text: "barrel" })).rejects.toThrow(/exactly once/);
  await expect(journal({ action: "edit", revision, find: "Missing", text: "" })).rejects.toThrow(/exactly once/);
  await expect(journal({ action: "edit", revision: 1, find: "Oak", text: "Stone" })).rejects.toThrow(/changed/);
  const update = { action: "edit", revision, find: "Oak", text: "Birch" } as const;
  const results = await Promise.allSettled([journal(update), journal(update)]);
  expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(await journal({ action: "read" })).toMatchObject({ text: text.replace("Oak", "Birch"), revision: 3 });
});

it("limits turn context and journal pages, preserves Unicode and never silently truncates a write", async () => {
  const text = "a".repeat(7_997);
  await journal({ action: "append", text });
  await journal({ action: "append", text: "🌽" + text });
  expect(await journal({ action: "read" })).toMatchObject({ text: text + "\n\n", next: 7_999 });
  expect(await journal({ action: "read", offset: 7_999, revision: 2 })).toMatchObject({ text: "🌽" + text });
  await expect(journal({ action: "read", offset: 8_000 })).rejects.toThrow(/offset/);
  expect((await notebookRecall(await store.database(42), await bot()))?.journalTail).toHaveLength(480);
  for (let i = 0; i < 6; i++) await journal({ action: "append", text });
  await expect(journal({ action: "append", text })).rejects.toThrow(/full/);
  expect((await read()).journal.revision).toBe(8);
  expect(() => notebookSchemas.mc_journal.parse({ action: "append", text: "x".repeat(8001) })).toThrow();
});

it("does not allow account selection, invalid coordinates or writes after cancellation", async () => {
  for (const schema of Object.values(notebookSchemas))
    expect(z.toJSONSchema(schema, { io: "input" })).toMatchObject({ type: "object", additionalProperties: false });
  for (const patch of [{ server: "another.test" }, { name: "  " }, { note: "n".repeat(601) }, { position: [1, 2] },
    { dimension: "Bad dimension" }, { position: [0, 2, 30_000_001] }, { position: [1, 2, 3.5] }])
    expect(notebookSchemas.mc_locations.safeParse({ action: "save", ...place, ...patch }).success).toBe(false);
  const db = await store.database(42);
  const before = await bot();
  await expect(notebookTool(db, before, { tool: "mc_locations", args: { action: "save", ...place } }, AbortSignal.abort()))
    .rejects.toThrow();
  const uuid = "b".repeat(32);
  await db.execute(sql`update minecraft_bots set uuid=${uuid},profile=json_set(profile,'$.uuid',${uuid})`);
  await expect(notebookTool(db, before, { tool: "mc_locations", args: { action: "save", ...place } }, signal)).rejects.toThrow(/changed/);
  expect((await read()).locations).toEqual([]);
});

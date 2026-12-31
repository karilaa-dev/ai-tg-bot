import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Players } from "../../src/minecraft/player.js";
import type { GameProvider, Player } from "../../src/minecraft/modal.js";
import { MinecraftStore, publicBoard } from "../../src/minecraft/store.js";

const user = 42;
const profile = { uuid: "a".repeat(32), name: "astra" };
const work = { id: "audit", title: "Check storage", state: "running" as const };
const signal = new AbortController().signal;
const attach = vi.fn<GameProvider["open"]>();
const run = vi.fn<Player["run"]>();
const logout = vi.fn<Player["logout"]>();
const terminate = vi.fn<GameProvider["terminate"]>();
const interrupt = vi.fn(async (_user: number) => {});
const owner = { uuid: "c".repeat(32), name: "Alice" };
const ownerMessage = vi.fn(async () => true);
const player = { run, logout, detach: vi.fn() };
let store: MinecraftStore;
let players: Players;
let thread: string;
const state = async () => (await store.load(user))!.state;
const begin = () => store.change(user, ({ state }) => { state.tasks.push({ ...work }); });
const observe = (generation = 0, abort = signal) => players.play(user, { task: work.id, generation, op: "observe" }, abort);
const waitUntil = (predicate: () => Promise<void> | void) => vi.waitFor(predicate, { interval: 5, timeout: 2000 });

function startPlayers() {
  return new Players(store, { open: attach, terminate, close() {} },
    async () => "session", async () => "Hello!", interrupt, async () => true, ownerMessage);
}

beforeEach(async () => {
  vi.resetAllMocks();
  ownerMessage.mockResolvedValue(true);
  attach.mockResolvedValue(player);
  run.mockResolvedValue(true);
  logout.mockResolvedValue();
  terminate.mockResolvedValue();
  store = new MinecraftStore(await mkdtemp(join(tmpdir(), "mc-controls-")), 1000);
  await store.link(user, profile, "fixture");
  await store.confirm(user, profile.uuid, { address: "test.local", motd: "Test", protocol: 779, version: "26.4.1" });
  thread = (await store.load(user))!.thread!;
  players = startPlayers();
});
afterEach(async () => {
  await players.close();
  await store.close();
  await rm(store.root, { recursive: true, force: true });
});

it("rejects delayed AI resume and connect after Disconnect, then waits for explicit resume after a manual join", async () => {
  await players.connect(user, true);
  await begin();
  await players.control(user, "disconnect");
  for (const control of ["resume", "connect"] as const)
    await expect(players.control(user, control, undefined, signal)).rejects.toThrow(/owner/i);
  expect(attach).toHaveBeenCalledOnce();
  expect(await state()).toMatchObject({ player: "offline", paused: true, manual: true, tasks: [work] });
  await players.control(user, "connect");
  expect(await state()).toMatchObject({ player: "online", paused: true });
  const generation = (await state()).generation;
  await expect(observe(generation)).rejects.toThrow();
  await players.control(user, "resume");
  await observe(generation);
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "observe" }, expect.any(String));
});

it("rejects a late join after Stop and disconnect and ignores that connection's events", async () => {
  const joined = Promise.withResolvers<Player>();
  attach.mockReturnValueOnce(joined.promise);
  const joining = players.connect(user, true);
  await waitUntil(() => expect(attach).toHaveBeenCalledOnce());
  await begin();
  await players.control(user, "stop-all");
  expect(interrupt).toHaveBeenCalledOnce();
  expect(terminate).toHaveBeenCalledOnce();
  joined.resolve(player);
  await joining;
  expect(logout).toHaveBeenCalledOnce();
  expect(await state()).toMatchObject({ player: "offline", manual: true, tasks: [{ state: "stopped" }] });
  await players.connect(user, true);
  const [, , staleEvent, staleLost] = attach.mock.calls[0];
  staleLost();
  await staleEvent({ eventId: "old", event: "left", reason: "Previous session ended" });
  expect((await state()).player).toBe("online");
  await players.check();
  expect(attach).toHaveBeenCalledTimes(2);
});

it("keeps pre-death equipment in the route across respawn, ignoring duplicate events and gear from an earlier life or session", async () => {
  await players.connect(user, true);
  const onFrame = attach.mock.calls[0][2];
  const at = Date.now();
  const helmet = { slot: 5, item: "minecraft:iron_helmet", count: 1, enchanted: false };
  const gear = { slots: [helmet, { slot: 36, item: "minecraft:iron_sword", count: 1, enchanted: true }], selected: 0 };
  const death = { event: "death" as const, eventId: "first", at: at + 1 };
  await onFrame({ event: "inventory", eventId: "equipment", at, inventory: gear });
  await onFrame(death);
  await onFrame({ event: "inventory", eventId: "respawn", at: at + 2, inventory: { slots: [], selected: 0 } });
  await onFrame(death);
  await onFrame({ ...death, eventId: "second", at: at + 3 });
  await onFrame({ ...death, eventId: "third", at: at + 4 });
  await onFrame({ event: "inventory", eventId: "new-gear", at: at + 5, inventory: gear });
  expect(publicBoard(await state())).not.toHaveProperty("inventorySession");
  await players.control(user, "disconnect");
  await players.connect(user, true);
  await attach.mock.calls[1][2]({ ...death, eventId: "new-session", at: at + 6 });

  const route = await store.activity(user, thread, "route");
  expect(route[0].actor).toBe(profile.name);
  expect(route.map(row => row.inventoryBeforeDeath)).toEqual([
    { ...gear, at }, { slots: [], selected: 0, at: at + 2 }, undefined, undefined,
  ]);
});

it("requires a storage inspection even when the source item and count are provided", async () => {
  await players.connect(user, true);
  await begin();
  await expect(players.play(user, { task: work.id, generation: 0, op: "move_stack",
    pos: [1, 2, 3], slot: 0, item: "minecraft:oak_planks", count: 16 }, signal)).rejects.toThrow(/inspection ID/);
  expect(run).not.toHaveBeenCalled();
});

it("pauses an uncertain move on link loss, reattaches without another login, and ignores the old transport", async () => {
  await players.connect(user, true);
  await begin();
  const result = Promise.withResolvers<unknown>();
  run.mockReturnValueOnce(result.promise);
  const pending = expect(players.play(user, { task: work.id, generation: 0, op: "move_stack", inspection: crypto.randomUUID(),
    pos: [1, 2, 3], slot: 0, item: "minecraft:oak_planks", count: 16 }, signal)).rejects.toThrow(/interrupted/);
  await waitUntil(() => expect(run).toHaveBeenCalledOnce());
  const lost = attach.mock.calls[0][3];
  lost();
  await pending;
  await waitUntil(async () => expect(await state()).toMatchObject({ player: "recovering", paused: true, generation: 1 }));
  await players.check();
  await waitUntil(async () => expect((await state()).player).toBe("online"));
  expect(attach.mock.calls[1][1]).toBeUndefined();
  expect((await state()).issue).toMatch(/verify/i);
  lost();
  result.resolve(true);
  await players.control(user, "resume");
  await expect(observe()).rejects.toThrow();
  await expect(observe(1)).resolves.toBe(true);
  expect(logout).not.toHaveBeenCalled();
  expect(terminate).not.toHaveBeenCalled();
});

it.each(["online", "disconnecting"])("restores a legacy %s session without applying obsolete logout settings", async playerState => {
  await players.connect(user);
  const original = await state();
  const old = { ...original, player: playerState, manual: false, owner, policy: { mode: "off" }, autoDisconnect: true, idleHeld: false, deadline: Date.now() - 1 };
  await (await store.database(user)).execute(sql`update minecraft_bots set state = ${JSON.stringify(old)} where user_id = ${user}`);
  await players.close();
  await store.close();
  store = new MinecraftStore(store.root, 1000);
  players = startPlayers();
  await players.check();
  await waitUntil(async () => expect(attach).toHaveBeenCalledTimes(2));
  await waitUntil(async () => expect((await state()).player).toBe("online"));
  const restored = await state();
  expect(restored).toMatchObject({ owner, session: original.session });
  expect(attach.mock.calls[1][1]).toBeUndefined();
  for (const key of ["deadline", "idleHeld", "autoDisconnect", "policy"]) {
    expect(restored).not.toHaveProperty(key);
    expect(publicBoard(restored)).not.toHaveProperty(key);
  }
  expect(logout).not.toHaveBeenCalled();
  expect(terminate).not.toHaveBeenCalled();
});

it("cancels a running game command when its Codex request is aborted without logging out", async () => {
  await players.connect(user, true);
  await begin();
  const result = Promise.withResolvers<unknown>();
  const command = new AbortController();
  run.mockReturnValueOnce(result.promise);
  const interrupted = expect(observe(0, command.signal)).rejects.toThrow(/interrupted/);
  await waitUntil(() => expect(run).toHaveBeenCalledOnce());
  command.abort();
  await interrupted;
  expect(run).toHaveBeenLastCalledWith({ op: "cancel" });
  result.resolve(true);
  expect((await state()).inFlight).toBeUndefined();
  expect((await state()).player).toBe("online");
});

it("cancelling a different running task does not interrupt the current command", async () => {
  await players.connect(user, true);
  await begin();
  await store.change(user, ({ state }) => { state.tasks.push({ ...work, id: "other" }); });
  const result = Promise.withResolvers<unknown>();
  run.mockReturnValueOnce(result.promise);
  const pending = observe();
  await waitUntil(() => expect(run).toHaveBeenCalledOnce());
  await players.control(user, "stop", "other");
  result.resolve(true);
  await expect(pending).resolves.toBe(true);
  expect(interrupt).not.toHaveBeenCalled();
  expect(run).toHaveBeenCalledOnce();
});

it("persists a server kick reason, preserves the task, and avoids automatic rejoin", async () => {
  await players.connect(user);
  await begin();
  const [, , event, lost] = attach.mock.calls[0];
  await event({ event: "left", reason: "Server restarting", eventId: "kick" });
  lost();
  await players.check();
  expect(await state()).toMatchObject({ player: "offline", paused: true, tasks: [work], issue: expect.stringContaining("Server restarting") });
  expect(attach).toHaveBeenCalledOnce();
});

it("records sender and channel and confirms a public reply only on the same account's echo", async () => {
  await players.connect(user);
  const event = attach.mock.calls[0][2];
  const visitor = { event: "chat" as const, name: "Visitor", uuid: "b".repeat(32), at: Date.now() };
  await event({ ...visitor, text: "Hello astra!", eventId: "question" });
  await waitUntil(() => expect(run).toHaveBeenCalledWith({ op: "say", text: "Hello!" }));
  await event({ ...visitor, text: "Hello!", eventId: "other", whisper: true });
  const chat = () => store.activity(user, thread, "chat");
  expect(await chat()).toMatchObject([
    { kind: "chat", channel: "public", senderUuid: visitor.uuid },
    { kind: "reply", channel: "public", delivery: "attempted", senderUuid: profile.uuid },
    { kind: "chat", channel: "whisper" },
  ]);
  const echo = { ...visitor, ...profile, text: "Hello!", eventId: "echo" };
  await event(echo);
  await event(echo);
  const confirmed = await chat();
  expect(confirmed).toHaveLength(3);
  expect(confirmed[1].delivery).toBe("confirmed");
  expect(run).toHaveBeenCalledOnce();
});

it("uses one join across two tabs and never turns repeated clicks into a delayed reconnect after Stop", async () => {
  const joined = Promise.withResolvers<Player>();
  attach.mockReturnValueOnce(joined.promise);
  const first = players.control(user, "connect");
  await waitUntil(() => expect(attach).toHaveBeenCalledOnce());
  const second = players.control(user, "connect");
  await players.control(user, "stop-all");
  joined.resolve(player);
  await Promise.all([first, second]);
  expect(attach).toHaveBeenCalledOnce();
  expect((await state()).player).toBe("offline");
});

it("keeps a manually reconnected player online indefinitely when its last task ends", async () => {
  await players.connect(user);
  await players.control(user, "disconnect");
  await players.control(user, "connect");
  await begin();
  await observe((await state()).generation);
  await store.change(user, ({ state }) => { state.tasks[0].state = "done"; });
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 12 * 60 * 60 * 1000);
  try {
    await players.check();
    expect((await state()).player).toBe("online");
    expect(logout).toHaveBeenCalledOnce();
    expect(terminate).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it("routes only fresh authenticated private and public messages from the linked UUID to the owner callback, once", async () => {
  await players.connect(user, true);
  const at = Date.now();
  await store.change(user, ({ state }) => {
    state.owner = owner;
    state.ownerSince = at;
  });
  const frame = { event: "chat" as const, ...owner, whisper: true, authenticated: true, at, text: "Посмотри в сундук" };
  const event = attach.mock.calls[0][2];
  await event({ ...frame, eventId: "same-name", uuid: "b".repeat(32) });
  await event({ ...frame, eventId: "guest-public", uuid: "b".repeat(32), whisper: false });
  await event({ ...frame, eventId: "offline", authenticated: false });
  await event({ ...frame, eventId: "before-link", at: at - 1 });
  expect(ownerMessage).not.toHaveBeenCalled();
  await event({ ...frame, eventId: "owner" });
  await event({ ...frame, eventId: "owner" });
  expect(ownerMessage).toHaveBeenCalledOnce();
  await event({ ...frame, eventId: "owner-public", whisper: false });
  expect(ownerMessage).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "whisper", player: "b".repeat(32), text: "Hello!" });
});

it("direct messages from other players receive only private, isolated responses, with no public fallback", async () => {
  await players.connect(user, true);
  await store.change(user, ({ state }) => { state.owner = owner; });
  const event = attach.mock.calls[0][2];
  const uuid = "b".repeat(32);
  run.mockRejectedValueOnce(new Error("No longer visible"));
  await event({ event: "chat", uuid, name: owner.name, whisper: true, authenticated: true,
    text: "Come here", eventId: "other", at: Date.now() });
  await waitUntil(async () => expect((await store.activity(user, thread, "chat"))[1]?.delivery).toBe("failed"));
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "whisper", player: uuid, text: "Hello!" });
  expect(ownerMessage).not.toHaveBeenCalled();
  expect((await state()).tasks).toEqual([]);
});

it("sends an owner whisper only to the linked UUID in the current session and confirms a verified echo", async () => {
  await players.connect(user, true);
  await store.change(user, ({ state }) => { state.owner = owner; });
  const session = (await state()).session!;
  const text = "Готово. 16 досок.";
  expect(await players.notifyOwner(user, "old", owner.uuid, text)).toBe(false);
  expect(await players.notifyOwner(user, session, "b".repeat(32), text)).toBe(false);
  for (const bad of [" /me hi", "bad\nline", "§2Hi", "x".repeat(241)])
    expect(await players.notifyOwner(user, session, owner.uuid, bad)).toBe(false);
  expect(await players.notifyOwner(user, session, owner.uuid, text)).toBe(true);
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "whisper", player: owner.uuid, text });
  await attach.mock.calls[0][2]({ event: "chat", ...profile, whisper: true, text, eventId: "echo", at: Date.now() });
  expect(await store.activity(user, thread, "chat")).toMatchObject([{ channel: "whisper", delivery: "confirmed", text }]);
  await store.change(user, ({ state }) => { delete state.owner; });
  expect(await players.notifyOwner(user, session, owner.uuid, text)).toBe(false);
});

it("finishes an explicit owner disconnect after restart", async () => {
  await players.connect(user);
  await store.change(user, ({ state }) => {
    state.player = "disconnecting";
    state.manual = true;
  });
  await players.close();
  players = startPlayers();
  await players.check();
  await waitUntil(async () => expect((await state()).player).toBe("offline"));
  expect(terminate).toHaveBeenCalledOnce();
  expect(attach).toHaveBeenCalledOnce();
});

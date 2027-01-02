import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Players } from "../../src/minecraft/player.js";
import type { GameProvider, Player } from "../../src/minecraft/modal.js";
import { MinecraftStore, publicBoard } from "../../src/minecraft/store.js";
import { storageReport } from "../../src/minecraft/storage.js";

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
const player = { run, logout, detach: vi.fn(), setIdleDeadline: vi.fn() };
let store: MinecraftStore;
let players: Players;
let thread: string;
const state = async () => (await store.load(user))!.state;
const begin = () => store.change(user, ({ state }) => { state.tasks.push({ ...work }); });
const observe = (generation = 0, abort = signal) => players.play(user, { task: work.id, generation, script: "state" }, abort);
const waitUntil = (predicate: () => Promise<void> | void) => vi.waitFor(predicate, { interval: 5, timeout: 2000 });

function startPlayers() {
  return new Players(store, { open: attach, terminate, close() {} },
    async () => "session", async () => "Hello!", interrupt, async () => true, ownerMessage);
}

async function restartWorker() {
  await players.close();
  await store.close();
  store = new MinecraftStore(store.root, 1000);
  players = startPlayers();
  await players.check();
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
  vi.restoreAllMocks();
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
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "script", script: "state" }, expect.any(String));
});

it("rejects a late join after Stop and disconnect and ignores that connection's events", async () => {
  const joined = Promise.withResolvers<Player>();
  attach.mockReturnValueOnce(joined.promise);
  const joining = players.connect(user, true);
  await waitUntil(() => expect(attach).toHaveBeenCalledOnce());
  await begin();
  await expect(players.control(user, "stop-all", undefined, signal)).rejects.toThrow("Only the owner");
  expect((await state()).tasks).toEqual([work]);
  expect(interrupt).not.toHaveBeenCalled();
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

it("validates the whole script before dispatch, then sends one batch and persists partial results", async () => {
  await players.connect(user, true);
  await begin();
  const plan = { task: work.id, generation: 0, script: "goto 4 63 -2\nplace 5 63 -2 --item minecraft:stone\ninventory" };
  await expect(players.play(user, { ...plan, script: plan.script + "\nchat hello" }, signal)).rejects.toThrow(/Line 4/);
  expect(run).not.toHaveBeenCalled();
  const error = "no visible face to place minecraft:stone";
  const result = { completed: 1, failedLine: 2, error, results: [
    { ok: true, via: "baritone", position: [4, 63, -2] }, { line: 2, error },
  ] };
  run.mockImplementationOnce(async (_, id) => {
    await attach.mock.calls[0][2]({ eventId: "partial", id, result });
    return result;
  });
  await expect(players.play(user, plan, signal)).resolves.toEqual(result);
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "script", script: plan.script }, expect.any(String));
  expect((await state()).inFlight).toBeUndefined();
  expect((await state()).progress).toMatchObject({ task: work.id, text: "Line 2 · " + error });
  const actions = (await store.activity(user, thread, "all")).filter(row => row.kind === "action");
  expect(actions.map(row => row.text)).toEqual(["Terra · " + plan.script, "Line 2 · " + error]);
});

it("pauses a running script, blocks concurrent commands and refuses its stale generation after resume", async () => {
  await players.connect(user, true);
  await begin();
  const result = Promise.withResolvers<unknown>();
  run.mockReturnValueOnce(result.promise);
  const plan = { task: work.id, generation: 0, script: "goto 7 64 12\ninteract 7 64 13\nscreen" };
  const interrupted = expect(players.play(user, plan, signal)).rejects.toThrow(/interrupted/);
  await waitUntil(() => expect(run).toHaveBeenCalledOnce());
  await expect(observe()).rejects.toThrow(/busy/);
  await players.control(user, "pause");
  await interrupted;
  expect(run).toHaveBeenLastCalledWith({ op: "cancel" });
  result.resolve({ completed: 1 });
  await players.control(user, "resume");
  await expect(players.play(user, plan, signal)).rejects.toThrow(/stale/);
  expect(run).toHaveBeenCalledTimes(2);
  expect((await state()).inFlight).toBeUndefined();
});

it("requires an inspection before sending a storage click, including a later line in a script", async () => {
  await players.connect(user, true);
  await begin();
  for (const script of ["click-slot 300 shift", "inventory\nclick-slot 353 shift\nscreen"]) {
    await expect(players.play(user, { task: work.id, generation: 0, script }, signal)).rejects.toThrow(/inspection/i);
  }
  expect(run).not.toHaveBeenCalled();
  const craft = "open-inventory\nclick-slot 9\nclick-slot 100\nscreen";
  await players.play(user, { task: work.id, generation: 0, script: craft }, signal);
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "script", script: craft }, expect.any(String));
});

async function inspectStorage() {
  await players.connect(user, true);
  await begin();
  const event = attach.mock.calls[0][2];
  const dimension = "minecraft:overworld";
  await event({ event: "status", eventId: "spawn", snapshot: { dimension, position: [1, 2, 2], used: 0, food: 20, health: 20 } });
  const inspection = crypto.randomUUID();
  const result = { inspection, dimension, container: { pos: [1, 2, 3], block: "minecraft:chest" }, storageSize: 27,
    storage: [{ slot: 0, item: "minecraft:oak_planks", count: 16 }] };
  run.mockImplementationOnce(async (_, id) => {
    await event({ eventId: "read", id, result });
    return result;
  });
  await players.play(user, { task: work.id, generation: 0, script: "interact 1 2 3\nscreen" }, signal);
  run.mockClear();
  return { task: work.id, generation: 0, inspection, script: "click-slot 300 shift\nscreen" };
}

it("marks a failed reinspection as unknown without recording crafting tables as storage", async () => {
  await inspectStorage();
  const plan = { task: work.id, generation: 0 };
  run.mockResolvedValueOnce({ completed: 0, failedLine: 1, error: "blocked" });
  await players.play(user, { ...plan, script: "interact 1 2 3\nwait 4\nscreen" }, signal);
  await players.play(user, { ...plan, script: "interact 1 2 4\nscreen" }, signal);
  expect(await storageReport(await store.database(user), thread, {}))
    .toMatchObject({ coverage: { verified: 0, unverified: 1 }, totals: [] });
});

it("binds a storage script to the latest inspection, task and generation", async () => {
  const plan = await inspectStorage();
  await store.change(user, ({ state }) => { state.tasks.push({ ...work, id: "other" }); });
  for (const changes of [{ inspection: undefined }, { inspection: crypto.randomUUID() }, { task: "other" }]) {
    await expect(players.play(user, { ...plan, ...changes }, signal)).rejects.toThrow(/inspection/);
  }
  expect(run).not.toHaveBeenCalled();
  await players.control(user, "pause");
  await players.control(user, "resume");
  await expect(players.play(user, { ...plan, generation: (await state()).generation }, signal)).rejects.toThrow(/inspection/);
  expect(run).toHaveBeenCalledExactlyOnceWith({ op: "cancel" });
});

it("pauses an uncertain move on link loss, reattaches without another login, and ignores the old transport", async () => {
  const plan = await inspectStorage();
  const stock = async () => storageReport(await store.database(user), thread, {});
  expect(await stock()).toMatchObject({ coverage: { verified: 1, unverified: 0 }, totals: [{ item: "minecraft:oak_planks", stored: 16 }] });
  const result = Promise.withResolvers<unknown>();
  run.mockReturnValueOnce(result.promise);
  const pending = expect(players.play(user, plan, signal)).rejects.toThrow(/interrupted/);
  await waitUntil(() => expect(run).toHaveBeenCalledExactlyOnceWith({
    op: "script", script: plan.script, inspection: plan.inspection,
  }, expect.any(String)));
  expect(await stock()).toMatchObject({ coverage: { verified: 0, unverified: 1 }, totals: [] });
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
  await expect(players.play(user, { ...plan, generation: 1 }, signal)).rejects.toThrow(/inspection/);
  await expect(observe(1)).resolves.toBe(true);
  expect(await stock()).toMatchObject({ coverage: { verified: 0, unverified: 1 }, totals: [] });
  expect(logout).not.toHaveBeenCalled();
  expect(terminate).not.toHaveBeenCalled();
});

it("starts an idle timer on reattachment if the saved session has none", async () => {
  await players.connect(user);
  const original = await state();
  await (await store.database(user)).execute(sql`update minecraft_bots set state = json_remove(state, '$.idleSince') where user_id = ${user}`);
  await restartWorker();
  await waitUntil(async () => expect(await state()).toMatchObject({
    player: "online", session: original.session, idleSince: expect.any(Number),
  }));
  expect(attach.mock.calls[1][1]).toBeUndefined();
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

const idleLimit = 30 * 60_000;
function idleClock() {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return (elapsed: number) => { now += elapsed; };
}

it("sends committed idle transitions immediately even if the worker detaches before the next sweep", async () => {
  const advance = idleClock();
  await players.connect(user, true);
  expect(player.setIdleDeadline).toHaveBeenLastCalledWith(Date.now() + idleLimit);
  await begin();
  expect(player.setIdleDeadline).toHaveBeenLastCalledWith(null);
  await expect(store.change(user, ({ state }) => {
    state.tasks[0].state = "done";
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  expect(player.setIdleDeadline).toHaveBeenCalledTimes(2);
  advance(20_000);
  await store.change(user, ({ state }) => { state.tasks[0].state = "done"; });
  expect(player.setIdleDeadline).toHaveBeenLastCalledWith(Date.now() + idleLimit);
  await restartWorker();
  await waitUntil(() => expect(player.setIdleDeadline).toHaveBeenCalledTimes(4));
  expect(player.setIdleDeadline).toHaveBeenLastCalledWith(Date.now() + idleLimit);
});

it("logs out an idle player after exactly 30 minutes, ignoring game telemetry and preserving future reconnects", async () => {
  const advance = idleClock();
  await players.connect(user, true);
  const joined = await state();
  expect(joined.idleSince).toBe(Date.now());
  await players.check();
  expect(player.setIdleDeadline).toHaveBeenCalledWith(Date.now() + idleLimit);
  advance(idleLimit - 1);
  await attach.mock.calls[0][2]({ event: "inventory", eventId: "gear", inventory: { selected: 0, slots: [] } });
  await players.check();
  expect(await state()).toMatchObject({ player: "online", idleSince: joined.idleSince });
  expect(logout).not.toHaveBeenCalled();

  advance(1);
  await players.check();
  await waitUntil(async () => expect((await state()).player).toBe("offline"));
  const offline = await state();
  expect(offline.session).toBeUndefined();
  expect(offline.idleSince).toBeUndefined();
  expect(offline.manual).toBeFalsy();
  expect(offline.generation).toBeGreaterThan(joined.generation);
  await players.check();
  expect(attach).toHaveBeenCalledOnce();
  expect(logout).toHaveBeenCalledOnce();
  expect(terminate).not.toHaveBeenCalled();
  await players.connect(user, false, signal);
  expect((await state()).session).not.toBe(joined.session);
  expect((await state()).idleSince).toBe(Date.now());
});

it.each(["queued", "running", "waiting", "paused"] as const)(
  "keeps a %s task online and starts a fresh 30 minutes when the last task ends", async taskState => {
    const advance = idleClock();
    await players.connect(user, true);
    advance(idleLimit - 1);
    await store.change(user, ({ state }) => {
      state.tasks.push({ ...work, state: taskState === "paused" ? "running" : taskState }, { ...work, id: "closed", state: "stopped" });
      state.paused = taskState === "paused";
    });
    advance(2 * idleLimit);
    await players.check();
    expect((await state()).idleSince).toBeUndefined();
    expect(player.setIdleDeadline).toHaveBeenCalledWith(null);
    expect(logout).not.toHaveBeenCalled();
    await store.change(user, ({ state }) => { state.tasks[0].state = "done"; });
    expect((await state()).idleSince).toBe(Date.now());
    advance(idleLimit - 1);
    await players.check();
    expect((await state()).player).toBe("online");
    advance(1);
    await players.check();
    await waitUntil(async () => expect((await state()).player).toBe("offline"));
    expect(logout).toHaveBeenCalledOnce();
    expect((await state()).tasks.map(t => t.state)).toEqual(["done", "stopped"]);
  },
);

it("starts the idle clock after the last action even when older questions remain across sessions", async () => {
  const advance = idleClock();
  const questions = ["first", "second"].map(id => ({
    ...work, id, state: "waiting" as const, question: { id: crypto.randomUUID(), items: [{ title: "Which chest?", choices: [] }] },
  }));
  await store.change(user, ({ state }) => { state.tasks.push(...questions); });
  await players.connect(user, true);
  await begin();
  advance(idleLimit);
  await players.check();
  expect(logout).not.toHaveBeenCalled();
  await store.change(user, ({ state }) => { state.tasks[2].state = "done"; });
  expect(player.setIdleDeadline).toHaveBeenLastCalledWith(Date.now() + idleLimit);
  advance(idleLimit - 1);
  await restartWorker();
  await waitUntil(async () => expect((await state()).player).toBe("online"));
  expect(player.setIdleDeadline).toHaveBeenLastCalledWith(Date.now() + 1);
  advance(1);
  await players.check();
  await waitUntil(async () => expect((await state()).player).toBe("offline"));
  expect(logout).toHaveBeenCalledOnce();
  expect((await state()).tasks.slice(0, 2)).toEqual(questions);
});

it("does not count time spent finishing an in-flight command towards the idle period", async () => {
  const advance = idleClock();
  await players.connect(user, true);
  await begin();
  const result = Promise.withResolvers<unknown>();
  run.mockReturnValueOnce(result.promise);
  const interrupted = expect(observe()).rejects.toThrow(/interrupted/);
  await waitUntil(() => expect(run).toHaveBeenCalledOnce());
  await store.change(user, ({ state }) => { state.tasks[0].state = "stopped"; });
  advance(idleLimit);
  await players.check();
  expect(logout).not.toHaveBeenCalled();
  expect((await state()).idleSince).toBeUndefined();
  result.resolve(true);
  await interrupted;
  expect((await state()).idleSince).toBe(Date.now());
});

it("keeps the original idle deadline across worker restart and reattachment", async () => {
  const advance = idleClock();
  await players.connect(user, true);
  const original = await state();
  advance(idleLimit - 1);
  await restartWorker();
  await waitUntil(() => expect(attach).toHaveBeenCalledTimes(2));
  await waitUntil(async () => expect(await state()).toMatchObject({
    player: "online", session: original.session, idleSince: original.idleSince,
  }));
  expect(attach.mock.calls[1][1]).toBeUndefined();
  expect(logout).not.toHaveBeenCalled();
  advance(1);
  await players.check();
  await waitUntil(async () => expect((await state()).player).toBe("offline"));
  expect(logout).toHaveBeenCalledOnce();
});

it.each(["online", "recovering"])("terminates an expired %s sandbox on startup without reattaching", async phase => {
  const advance = idleClock();
  await players.connect(user, true);
  const { session } = await state();
  if (phase === "recovering") {
    advance(5 * 60_000);
    attach.mock.calls[0][3]();
    await waitUntil(async () => expect((await state()).player).toBe("recovering"));
  }
  advance(phase === "recovering" ? 25 * 60_000 : idleLimit);
  await restartWorker();
  await waitUntil(async () => expect((await state()).player).toBe("offline"));
  expect(terminate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    thread, state: expect.objectContaining({ session }),
  }));
  expect(attach).toHaveBeenCalledOnce();
  expect(logout).not.toHaveBeenCalled();
});

it("rechecks for new work and a replacement session before committing a stale idle check", async () => {
  const advance = idleClock();
  await players.connect(user, true);
  advance(idleLimit);
  const expired = await state();
  const snapshot = vi.spyOn(store, "session");
  await begin();
  snapshot.mockResolvedValueOnce(expired);
  await players.check();
  expect(await state()).toMatchObject({ player: "online", tasks: [work] });
  expect(logout).not.toHaveBeenCalled();

  await players.control(user, "disconnect");
  await players.control(user, "connect");
  await players.control(user, "resume");
  await observe((await state()).generation);
  await store.change(user, ({ state }) => { state.tasks[0].state = "done"; });
  snapshot.mockResolvedValueOnce(expired);
  await players.check();
  expect((await state()).session).not.toBe(expired.session);
  expect(await state()).toMatchObject({ player: "online", idleSince: Date.now() });
  expect(logout).toHaveBeenCalledOnce();
  expect(terminate).not.toHaveBeenCalled();
});

it("shares a pending idle logout with repeated checks and keeps a concurrent owner disconnect in force", async () => {
  const advance = idleClock();
  await players.connect(user, true);
  const stopped = Promise.withResolvers<void>();
  logout.mockReturnValueOnce(stopped.promise);
  advance(idleLimit);
  await players.check();
  await waitUntil(() => expect(logout).toHaveBeenCalledOnce());
  await players.check();
  const disconnect = players.control(user, "disconnect");
  await waitUntil(async () => expect(await state()).toMatchObject({ player: "disconnecting", manual: true }));
  stopped.resolve();
  await disconnect;
  expect(await state()).toMatchObject({ player: "offline", manual: true });
  await expect(players.connect(user, false, signal)).rejects.toThrow(/owner/i);
  expect(logout).toHaveBeenCalledOnce();
  expect(terminate).not.toHaveBeenCalled();
});

it("retries a failed idle logout by terminating only that session's sandbox after restart", async () => {
  const advance = idleClock();
  await players.connect(user, true);
  const { session } = await state();
  logout.mockRejectedValueOnce(new Error("sandbox temporarily unavailable"));
  advance(idleLimit);
  await players.check();
  await waitUntil(() => expect(logout).toHaveBeenCalledOnce());
  expect((await state()).player).toBe("disconnecting");
  await restartWorker();
  await waitUntil(async () => expect((await state()).player).toBe("offline"));
  expect(terminate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    thread, profile, state: expect.objectContaining({ session }),
  }));
  expect(attach).toHaveBeenCalledOnce();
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

const program = { task: work.id, generation: 0, script: { python: "print(play('state'))" } };

it.each(["pause", "death", "lost"] as const)("revokes program control between batches on %s", async interruption => {
  await players.connect(user, true);
  await begin();
  const ready = Promise.withResolvers<void>();
  run.mockResolvedValue({ completed: 1, results: [{}] });
  const pending = expect(players.play(user, program, signal, async (play, active) => {
    await play({ script: "state" });
    ready.resolve();
    await new Promise(resolve => active.addEventListener("abort", resolve, { once: true }));
    await play({ script: "drop" });
    return { output: "unexpected", exitCode: 0 };
  })).rejects.toThrow(/interrupted/);
  await ready.promise;
  expect((await state()).inFlight).toBe(work.id);
  await expect(observe()).rejects.toThrow("busy");
  if (interruption === "pause") await players.control(user, "pause");
  else if (interruption === "lost") attach.mock.calls[0][3]();
  else await attach.mock.calls[0][2]({ eventId: "died", event: "death" });
  await pending;
  await waitUntil(async () => expect((await state()).inFlight).toBeUndefined());
  expect(run.mock.calls.filter(([command]) => command.op === "script").map(([command]) => command.script)).toEqual(["state"]);
});

it("keeps partial progress and stops a program on the first failed action", async () => {
  await players.connect(user, true);
  await begin();
  const failure = { completed: 1, results: [{ ok: true }, { error: "out of reach" }], failedLine: 2, error: "out of reach" };
  run.mockResolvedValueOnce({ completed: 1, results: [{}] }).mockResolvedValueOnce(failure);
  const result = await players.play(user, { ...program, actor: "Astra" }, signal, async play => {
    await play({ script: "state" });
    await play({ script: "select 2\nbreak 20 65 30" });
    await play({ script: "drop" });
    return { output: "", exitCode: 0 };
  });
  expect(result).toMatchObject({ batches: 2, completed: 2, error: "out of reach", failure: { completed: 1, failedLine: 2 } });
  expect(result).not.toHaveProperty("failure.results");
  expect(run).toHaveBeenCalledTimes(2);
  expect((await state()).inFlight).toBeUndefined();
  const log = await store.activity(user, thread, "all");
  expect(log.filter(e => e.kind === "action").map(e => e.text)).toEqual(["Astra · state", "Astra · select 2\nbreak 20 65 30"]);
});

it("binds each program request to the current task, menu and generation", async () => {
  const plan = await inspectStorage();
  const start = vi.fn();
  await expect(players.play(user, { ...program, generation: 1 }, signal, start)).rejects.toThrow("stale");
  expect(start).not.toHaveBeenCalled();
  const use = (inspection: string) => players.play(user, program, signal, async play => {
    await play({ script: plan.script, inspection });
    return { output: "ok", exitCode: 0 };
  });
  await expect(use(crypto.randomUUID())).resolves.toMatchObject({ error: expect.stringContaining("inspection") });
  expect(run).not.toHaveBeenCalled();
  run.mockResolvedValue({ completed: 2, results: [{}, {}] });
  await expect(use(plan.inspection)).resolves.toMatchObject({ batches: 1, completed: 2, output: "ok" });
  await expect(use(plan.inspection)).resolves.toMatchObject({ error: expect.stringContaining("inspection") });
  expect(run).toHaveBeenCalledOnce();
});

it("bounds program batches even if the program keeps requesting valid commands", async () => {
  await players.connect(user, true);
  await begin();
  run.mockResolvedValue({ completed: 1, results: [{}] });
  const result = await players.play(user, program, signal, async play => {
    for (let i = 0; i < 65; i++) await play({ script: "state" });
    return { output: "", exitCode: 0 };
  });
  expect(result).toMatchObject({ batches: 64, completed: 64, error: expect.stringContaining("limit") });
  expect(run).toHaveBeenCalledTimes(64);
});

it("stops movement immediately when a model cancels, even if the shared folder is still syncing", async () => {
  await players.connect(user, true);
  await begin();
  const command = new AbortController();
  const sync = Promise.withResolvers<void>();
  const moving = Promise.withResolvers<unknown>();
  run.mockReturnValueOnce(moving.promise);
  const interrupted = expect(players.play(user, program, command.signal, async play => {
    try { await play({ script: "goto 5 65 5" }); }
    finally { await sync.promise; }
    return { output: "", exitCode: 0 };
  })).rejects.toThrow(/interrupted/);
  await waitUntil(() => expect(run).toHaveBeenCalledOnce());
  command.abort();
  expect(run).toHaveBeenLastCalledWith({ op: "cancel" });
  moving.resolve(true);
  sync.resolve();
  await interrupted;
  expect(run).toHaveBeenCalledTimes(2);
  expect((await state()).inFlight).toBeUndefined();
});

it("ignores a replay of a previous death while recovering gear", async () => {
  await players.connect(user, true);
  await begin();
  const event = attach.mock.calls[0][2];
  const death = { event: "death", eventId: "old-death" } as const;
  await event(death);
  run.mockResolvedValue({ completed: 1, results: [{}] });
  const result = await players.play(user, program, signal, async play => {
    await event(death);
    await play({ script: "inventory" });
    return { output: "", exitCode: 0 };
  });
  expect(result).toMatchObject({ batches: 1, completed: 1 });
  expect(run).toHaveBeenCalledOnce();
});

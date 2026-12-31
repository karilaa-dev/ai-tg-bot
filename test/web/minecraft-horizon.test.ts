import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatEvent, Client, recipient } from "../../minecraft/runtime/client.js";
import { HorizonControl, playerInventory, storageContents } from "../../minecraft/runtime/control.js";
import { maxScriptLength, maxScriptLines, scriptLines } from "../../src/minecraft/horizon.js";

const signal = new AbortController().signal;
let dir: string;
let control: HorizonControl;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mc-horizon-"));
  control = new HorizonControl(join(dir, "horizon-ctl"), dir, dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("checks the whole script before sending even the first command", async () => {
  const run = vi.spyOn(control, "run");
  for (const bad of [
    "chat hello", "chat #goto 1 2 3", "#mine diamond_ore", "command stop", "connect play.example.org",
    "script tasks", "launch", "quit", "logs", "fill 0 0 0 1 1 1 stone", "jump; quit", "state\rchat hi",
    "goto 1 2 3 --direct", "goto 1 2 3 --timeout 61", "sleep 16", "wait 301", "blocks 0 0 0 -16 15 0",
  ]) {
    await expect(control.play("jump\n" + bad, undefined, signal)).rejects.toThrow("Line 2");
  }
  await expect(control.play("interact 3 64 2\nscreen\nclick-slot 300 shift", undefined, signal)).rejects.toThrow("Line 3");
  expect(run).not.toHaveBeenCalled();
  expect(scriptLines("  goto   -4 64 2  \r\nblocks 0 0 0 -15 15 0\r\n")).toEqual(["goto -4 64 2", "blocks 0 0 0 -15 15 0"]);
  expect(() => scriptLines("state\n".repeat(maxScriptLines + 1))).toThrow();
  expect(() => scriptLines("state" + " ".repeat(maxScriptLength))).toThrow();
});

it("runs a native batch through stdin and keeps the completed prefix on a nonzero exit", async () => {
  await writeFile(join(dir, "horizon-ctl"), `#!/bin/sh
printf '%s\\n' "$*" >> "$2/args"
cat >> "$2/stdin"
printf '%s\\n' '{"ok":true}' '{"error":"out of reach","line":2}'
exit 1
`, { mode: 0o700 });
  const script = "select 1\nplace 5 64 9 --item minecraft:oak_planks\nblock 5 64 9";
  await expect(control.play(script, undefined, signal)).resolves.toEqual({
    completed: 1, failedLine: 2, error: "out of reach", results: [{ ok: true }, { line: 2, error: "out of reach" }],
  });
  expect((await readFile(join(dir, "args"), "utf8")).trim().split("\n")).toEqual(["--socket " + dir + " --timeout 70 script"]);
  expect(await readFile(join(dir, "stdin"), "utf8")).toBe(script + "\n");
});

it("rejects an incomplete native reply even if the process exited successfully", async () => {
  await writeFile(join(dir, "horizon-ctl"), "#!/bin/sh\ncat >/dev/null\necho '{}'\n", { mode: 0o700 });
  await expect(control.play("state\njump", undefined, signal)).rejects.toThrow(/complete Horizon response/);
});

async function answerGoal(args: string, status: string) {
  const goal = await vi.waitFor(() => readFile(join(dir, "goal"), "utf8"), { interval: 5 });
  const [id, ...words] = goal.split(" ");
  expect(words.join(" ")).toBe(args);
  await writeFile(join(dir, "reply"), id + " " + status);
}

it("waits for its own Baritone goal, then maps a native failure to the original line and skips later goals", async () => {
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }])
    .mockResolvedValueOnce([{ player: { block_pos: [5, 64, -6] } }])
    .mockResolvedValueOnce([{ ok: true }, { line: 2, error: "occupied" }]);
  await writeFile(join(dir, "reply"), "stale arrived");
  const plan = control.play("jump\ngoto 5 64 -5 --near 1 --timeout 4\nselect 1\nplace 6 64 -5\nblock 6 64 -5\ngoto 0 64 0", undefined, signal);
  await answerGoal("5 64 -5 1", "arrived");
  await expect(plan).resolves.toEqual({
    completed: 3, failedLine: 4, error: "occupied", results: [
      { ok: true }, { ok: true, via: "baritone", position: [5, 64, -6] }, { ok: true }, { line: 4, error: "occupied" },
    ],
  });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["jump"], ["state"], ["select 1", "place 6 64 -5", "block 6 64 -5"]]);
});

it("does not execute the block change following an unreachable goal", async () => {
  const run = vi.spyOn(control, "run").mockResolvedValue([{ player: { block_pos: [7, -60, -5] } }]);
  const plan = control.play("goto 7 -40 -5 --timeout 3\nbreak 7 -39 -5", undefined, signal);
  await answerGoal("7 -40 -5 0", "unreachable");
  await expect(plan).resolves.toMatchObject({ completed: 0, failedLine: 1, error: expect.stringContaining("unreachable") });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["state"]]);
});

it("aborts a pending walk and requires both Horizon and Baritone to acknowledge stop", async () => {
  const run = vi.spyOn(control, "run").mockResolvedValue([{ ok: true }]);
  const abort = new AbortController();
  const pending = expect(control.play("goto 7 -60 -5\njump", undefined, abort.signal)).rejects.toThrow();
  await vi.waitFor(() => readFile(join(dir, "goal")), { interval: 5 });
  abort.abort();
  await pending;
  await rm(join(dir, "goal"));
  const stopping = control.stop();
  await answerGoal("stop", "stopped");
  await stopping;
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["stop", "release"]]);
});

const pos = [7, -60, -3];
const dimension = "minecraft:overworld";
const block = { pos, loaded: true, block: "minecraft:chest", state: "minecraft:chest[facing=north,type=single,waterlogged=false]" };
const planks = { slot: 300, item: "minecraft:oak_planks", count: 16 };
const bricks = { slot: 303, item: "minecraft:stone_bricks", count: 48 };
const empty = Array.from({ length: 27 }, (_, i) => ({ slot: 300 + i, item: null }));
const menu = { screen: "container", container: pos, carried: null,
  slots: empty.map(s => s.slot === 300 ? planks : s.slot === 303 ? bricks : s) };

async function inspect() {
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([menu]).mockResolvedValueOnce([block, { dimension }]);
  const first = await control.play("screen", undefined, signal);
  if (!("inspection" in first)) throw new Error("Missing inspection");
  return { first, run };
}

it("uses Horizon slot IDs for contiguous shift-clicks and refreshes the inspection after verification", async () => {
  const { first, run } = await inspect();
  expect(first).toMatchObject({ storageSize: 27, storage: [{ ...planks, slot: 0 }, { ...bricks, slot: 3 }], results: [{ slots: [planks, bricks] }] });
  const after = { ...menu, slots: [...empty, { ...planks, slot: 8 }, { ...bricks, slot: 7 }] };
  run.mockResolvedValueOnce([menu]).mockResolvedValueOnce([{ ok: true }, { ok: true }, { ok: true }, after])
    .mockResolvedValueOnce([block, { dimension }]);
  const clicks = ["click-slot 300 shift", "click-slot 303 shift", "wait 5", "screen"];
  const second = await control.play(clicks.join("\n"), first.inspection, signal);
  expect(second).toMatchObject({ completed: 4, storage: [], inspection: expect.any(String) });
  expect(second).not.toMatchObject({ inspection: first.inspection });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([
    ["screen"], ["block 7 -60 -3", "state"], ["screen"], clicks, ["block 7 -60 -3", "state"],
  ]);
});

it("keeps completed clicks but withholds the inspection if the final block check failed", async () => {
  const { first, run } = await inspect();
  run.mockResolvedValueOnce([menu]).mockResolvedValueOnce([{ ok: true }, menu])
    .mockRejectedValueOnce(new Error("Block check unavailable"));
  const result = await control.play("click-slot 300 shift\nscreen", first.inspection, signal);
  expect(result).toMatchObject({ completed: 2, results: [{ ok: true }, { slots: [planks, bricks] }] });
  expect(result).not.toHaveProperty("inspection");
  run.mockResolvedValueOnce([menu]);
  expect(await control.play("click-slot 300 shift", first.inspection, signal)).toMatchObject({ completed: 0 });
});

it("can withdraw 36 full stacks from a remote double chest in one native batch and bind the next inspection", async () => {
  const half = { ...block, state: "minecraft:chest[facing=north,type=left]" };
  const slots = Array.from({ length: 54 }, (_, i) => ({ slot: i + 300, item: null }));
  const cargo = Array.from({ length: 36 }, (_, i) => ({ slot: i, item: bricks.item, count: 64 }));
  const before = { ...menu, container: [-2147483648, 0, 0],
    slots: [...cargo.map(s => ({ ...s, slot: s.slot + 300 })), ...slots.slice(36)] };
  const after = { ...before, slots: [...cargo, ...slots] };
  const clicks = [...cargo.map(s => "click-slot " + (s.slot + 300) + " shift"), "wait 20", "screen"];
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }, before])
    .mockResolvedValueOnce([half, { dimension }]).mockResolvedValueOnce([before])
    .mockResolvedValueOnce([...clicks.slice(1).map(() => ({ ok: true })), after]).mockResolvedValueOnce([half, { dimension }]);
  const read = await control.play("interact 7 -60 -3\nscreen", undefined, signal);
  if (!("inspection" in read)) throw new Error("Missing inspection");
  expect(read).toMatchObject({ container: { pos }, storageSize: 54 });
  const loaded = await control.play(clicks.join("\n"), read.inspection, signal);
  expect(loaded).toMatchObject({ completed: 38, storage: [], container: { pos }, inspection: expect.any(String) });
  expect(loaded.results.at(-1)).toMatchObject({ container: pos, slots: cargo });
  expect(run.mock.calls.filter(([lines]) => lines.some(line => line.startsWith("click-slot "))).map(([lines]) => lines))
    .toEqual([clicks]);
});

it.each([
  ["missing", "click-slot 300 shift"],
  ["wrong id", "click-slot 300 shift"],
  ["changed", "click-slot 300 shift"],
  ["left click", "click-slot 300"],
  ["delayed", "sleep 15\nclick-slot 300 shift"],
  ["interleaved", "click-slot 300 shift\nwait 4\nclick-slot 303 shift"],
  ["delayed deposit", "wait 1\nclick-slot 8 shift"],
])("rejects the entire storage batch before any clicks (%s)", async (reason, script) => {
  const { first, run } = await inspect();
  const id = reason === "missing" ? undefined : reason === "wrong id" ? crypto.randomUUID() : first.inspection;
  run.mockResolvedValueOnce([reason === "changed" ? { ...menu, slots: [{ ...planks, count: 15 }, ...menu.slots.slice(1)] } : menu]);
  await expect(control.play(script, id, signal)).resolves.toMatchObject({ completed: 0, error: expect.stringMatching(/inspection/i) });
  expect(run.mock.calls.flatMap(([lines]) => lines).some(line => line.startsWith("click-slot"))).toBe(false);
});

it("requires storage evidence for chest slot IDs even when the current screen has no chest", async () => {
  const run = vi.spyOn(control, "run").mockResolvedValue([{ screen: "inventory", container: null }]);
  for (const slot of [300, 353])
    await expect(control.play("click-slot " + slot + " shift", undefined, signal)).resolves.toMatchObject({ completed: 0, error: expect.any(String) });
  expect(run.mock.calls.flatMap(([lines]) => lines).some(line => line.startsWith("click-slot"))).toBe(false);
});

it("allows ordinary crafting clicks in a player inventory without storage evidence", async () => {
  const clicks = ["open-inventory", "click-slot 8", "click-slot 100", "screen"];
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ screen: "playing" }])
    .mockResolvedValueOnce([{ ok: true }, { ok: true }, { ok: true }, { screen: "inventory" }]);
  await expect(control.play(clicks.join("\n"), undefined, signal)).resolves.toMatchObject({ completed: 4 });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["screen"], clicks]);
});

it("maps the second half of a double chest and excludes the player inventory", () => {
  const slots = [...menu.slots, ...menu.slots.map(s => ({ ...s, slot: s.slot + 27 })), { ...planks, slot: 0 }];
  expect(storageContents({ ...menu, slots }, { ...block, state: "minecraft:chest[facing=north,type=left]" }, dimension))
    .toMatchObject({ container: { parts: [pos, [8, -60, -3]] }, storageSize: 54, storage: [{ slot: 0 }, { slot: 3 }, { slot: 27 }, { slot: 30 }] });
  expect(storageContents({ ...menu, slots }, block, dimension)).toBeUndefined();
});

it("converts hotbar, armor, offhand and durability to the website inventory without moving main slots", () => {
  const pickaxe = { slot: 1, item: "minecraft:iron_pickaxe", max_damage: 250, durability_left: 213, count: 1,
    components: '{"minecraft:enchantments":{"minecraft:unbreaking":1}}' };
  expect(playerInventory({
    selected: 2, armor: [{ slot: 560, item: "minecraft:iron_helmet", count: 1 }], main: [{ ...planks, slot: 9 }],
    hotbar: [{ slot: 0, item: null }, pickaxe], offhand: { slot: 564, item: "minecraft:shield", count: 1 },
  })).toMatchObject({ selected: 1, slots: [{ slot: 5 }, { slot: 9 }, { slot: 37, maxDamage: 250, damage: 37, enchanted: true }, { slot: 45 }] });
});

it("only authenticates fresh signed player messages matching the live UUID and name", () => {
  const me = "a".repeat(32);
  const owner = { uuid: "b".repeat(32), name: "Builder" };
  const packet = { ...owner, text: "Meet me", signed: true, timestamp: Date.now(), whisper: true };
  expect(chatEvent(packet, [owner], me)).toMatchObject({ ...owner, authenticated: true, whisper: true });
  expect(chatEvent({ ...packet, signed: false }, [owner], me)?.authenticated).toBe(false);
  expect(chatEvent({ ...packet, timestamp: Date.now() - 60_000 }, [owner], me)?.authenticated).toBe(false);
  for (const raw of [{ text: "<Builder> Meet me" }, { ...packet, name: "Other" }, { ...packet, uuid: me }, { ...packet, outgoing: true }])
    expect(chatEvent(raw, [owner], me)).toEqual({ event: "chat", text: raw.text });
  for (const duplicate of [owner, { uuid: me, name: "builder" }])
    expect(chatEvent(packet, [owner, duplicate], me)).toEqual({ event: "chat", text: packet.text });
  expect(recipient([owner], owner.uuid)).toBe("Builder");
  expect(() => recipient([owner, { uuid: me, name: "builder" }], owner.uuid)).toThrow();
  expect(() => recipient([{ ...owner, name: "@a" }], owner.uuid)).toThrow();
  expect(() => recipient([], owner.uuid)).toThrow();
});

it("does not allow controller chat to become a command or a multiline script", async () => {
  const check = vi.spyOn(HorizonControl.prototype, "check").mockResolvedValue([{ ok: true }]);
  const client = new Client(dir, vi.fn(), vi.fn());
  try {
    for (const text of ["/op Builder", "#goto 1 2 3", " #mine", "hi\nquit", "hi\rstop"])
      await expect(client.run({ op: "say", text })).rejects.toThrow();
    await expect(client.run({ op: "whisper", text: "private", player: "b".repeat(32) })).rejects.toThrow();
    expect(check).not.toHaveBeenCalled();
    const text = 'The "north" gate #2';
    await client.run({ op: "say", text });
    expect(check).toHaveBeenCalledExactlyOnceWith(["chat " + JSON.stringify(text)]);
  } finally { await client.close(); }
});

it("keeps completed and failed script lines across temporary sensor failures and resumes observations", async () => {
  const emit = vi.fn();
  const lost = vi.fn();
  const client = new Client(dir, emit, lost);
  const me = { name: "astra", uuid: "a".repeat(32) };
  client["me"] = me;
  const status = { server: { joined: true, loaded: true, name: me.name }, dimension,
    player: { position: pos, food: 20, health: 20 } };
  const items = { selected: 1, hotbar: [], main: [], armor: [], offhand: { slot: 564, item: null } };
  const events = { last: 7, events: [] };
  const failure = { line: 2, error: "out of reach" };
  const partial = [{ ok: true }, failure];
  const run = vi.spyOn(HorizonControl.prototype, "run").mockResolvedValueOnce(partial).mockResolvedValue([{ ok: true }]);
  const check = vi.spyOn(HorizonControl.prototype, "check").mockRejectedValueOnce(new Error("Sensor timed out"))
    .mockResolvedValueOnce([{}, items, events]).mockResolvedValueOnce([status, {}, events])
    .mockResolvedValueOnce([status, items, {}]).mockResolvedValueOnce([status, items, events]);
  const stop = vi.spyOn(HorizonControl.prototype, "stop").mockResolvedValue();
  try {
    await writeFile(join(client["mod"], "players.json"), JSON.stringify({ uuid: me.uuid, players: [me] }));
    await expect(client.run({ op: "script", script: "select 1\nplace 7 -60 -3\njump" })).resolves.toEqual({
      completed: 1, failedLine: 2, error: failure.error, results: partial,
    });
    for (let i = 0; i < 4; i++) {
      await expect(client.run({ op: "script", script: "jump" })).resolves.toEqual({ completed: 1, results: [{ ok: true }] });
    }
    expect(check).toHaveBeenLastCalledWith(["status", "inventory", "events --since 0"]);
    expect(run).toHaveBeenCalledTimes(5);
    expect(emit.mock.calls.map(([row]) => row.event)).toEqual(["status", "inventory"]);
    expect(stop).not.toHaveBeenCalled();
    expect(lost).not.toHaveBeenCalled();
  } finally { await client.close(); }
});

it.each(["cancel", "close", "disconnect"])("rejects a script interrupted by %s during its final poll", async reason => {
  const client = new Client(dir, vi.fn(), vi.fn());
  vi.spyOn(HorizonControl.prototype, "run").mockResolvedValue([{ ok: true }]);
  const stop = vi.spyOn(HorizonControl.prototype, "stop").mockResolvedValue();
  vi.spyOn(HorizonControl.prototype, "check").mockImplementationOnce(async () => {
    if (reason === "disconnect") return [{ server: { joined: false } }, {}, {}];
    if (reason === "cancel") await client.run({ op: "cancel" });
    else await client.close();
    throw new Error("Observation interrupted");
  });
  try {
    await expect(client.run({ op: "script", script: "jump" })).rejects.toMatchObject(
      reason === "disconnect" ? { message: "Player disconnected." } : { name: "AbortError" });
    expect(stop).toHaveBeenCalledTimes(reason === "close" ? 0 : 1);
  } finally { await client.close(); }
});

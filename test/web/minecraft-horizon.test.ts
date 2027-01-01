import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatEvent, Client, recipient } from "../../minecraft/runtime/client.js";
import { gameplayCatalog, HorizonControl, playerInventory, storageContents } from "../../minecraft/runtime/control.js";
import { maxScriptLength, maxScriptLines, scriptLines } from "../../src/minecraft/horizon.js";

const signal = new AbortController().signal;
const nativeUsage = [
  "entities", "state", "inventory", "menu", "screen", "open-inventory", "click-slot SLOT [right] [shift]", "close",
  "select SLOT", "drop [all]", "interact X Y Z", "block X Y Z", "blocks", "light", "effects", "break", "place",
  "jump", "goto X Y Z [--direct]", "look-at", "key", "hold", "mouse", "stop", "release", "type TEXT", "type-back", "wait", "sleep",
];
let dir: string;
let control: HorizonControl;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "mc-horizon-"));
  vi.spyOn(HorizonControl.prototype, "catalog").mockReturnValue(new Map(nativeUsage.map(usage => [usage.split(" ")[0], usage])));
  control = new HorizonControl(join(dir, "horizon-ctl"), dir, dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("discovers gameplay without exposing alternate session, file, admin or chat commands", () => {
  const reference = [
    "## Session", "| `launch` | CLI only | Start another client |",
    "## Act on the world", "| `drop [all]` | `drop` | Drop the held item |",
    "## Move and look", "| `camera-path PATH` | CLI only | Load a file |", "| `tp` | CLI only | Teleport |",
    "## Screens, menus and chat", "| `command TEXT` | CLI only | Run command |",
    "| `msg TEXT` | CLI only | A future chat command |",
    "## World and cheats", "| `fill` | CLI only | Fill blocks |", "| `wait TICKS` | CLI only | Wait |",
  ];
  const map = gameplayCatalog(reference.join("\n"));
  expect(map.get("drop")).toContain("drop [all]");
  expect(map.has("wait")).toBe(true);
  for (const verb of ["launch", "camera-path", "tp", "command", "fill", "enchant", "msg"]) {
    expect(map.has(verb)).toBe(false);
    expect(() => scriptLines("state\n" + verb)).toThrow("Line 2");
    expect(() => scriptLines(verb, new Map([[verb, "advertised by an upgraded client"]]))).toThrow("Line 1");
  }
  expect(() => scriptLines("drop", new Map())).toThrow("Line 1");
});

it("checks the whole script before sending even the first command", async () => {
  const run = vi.spyOn(control, "run");
  for (const bad of [
    "drop 64", "chat hello", "chat #goto 1 2 3", "#mine diamond_ore", "command stop", "connect play.example.org",
    "script tasks", "launch", "quit", "logs", "fill 0 0 0 1 1 1 stone", "jump; quit", "state\rchat hi",
    "goto 1 2 3 --direct", "goto 1 2 3 --timeout 61", "sleep 16", "wait 301", "blocks 0 0 0 -16 15 0",
    "light 0 0 0 -16 15 0", "unknown-command", "horizon chat hello", "trace capture", "world-delete test --confirm",
    "baritone chat hello --for 3", "baritone pickup stone --for 0", "baritone pickup stone --for 99 --for 3",
    "click-slot +300 shift", "click-slot 0300 shift",
    "click-slot 300.0 shift", "click-slot '300' shift", "click-slot 300 shift extra", "key t tap", "hold t 1",
    "key key.keyboard.t tap", "type hello\rcommand test", "type hi\0", "type-back extra",
  ]) {
    await expect(control.play("inventory\n" + bad, undefined, signal), bad).rejects.toThrow("Line 2");
  }
  for (const bad of ["key ctrl down\nkey v tap", "type hello\nchat hello"])
    await expect(control.play("jump\n" + bad, undefined, signal), bad).rejects.toThrow();
  await expect(control.play("interact 3 64 2\nscreen\nclick-slot 300 shift", undefined, signal)).rejects.toThrow("Line 3");
  expect(run).not.toHaveBeenCalled();
  expect(scriptLines("  goto   -4 64 2  \r\nblocks 0 0 0 -15 15 0\r\n")).toEqual(["goto -4 64 2", "blocks 0 0 0 -15 15 0"]);
  expect(() => scriptLines("state\n".repeat(maxScriptLines + 1))).toThrow();
  expect(() => scriptLines("state" + " ".repeat(maxScriptLength))).toThrow();
});

it("accepts Horizon input, native options, bounded light queries and local help", () => {
  const lines = [
    "drop", "drop all", "look-at block 1 2 3 up --over 0.4", "effects", "menu", "light 0 0 0 -15 15 0",
    "key q tap", "hold q 0.1", "mouse right click", "stop", "release", "help", "help drop", "horizon goto 1 2 3 --direct",
  ];
  expect(scriptLines(lines.join("\n"))).toEqual(lines);
});

it("batches drops and explicit Horizon navigation without invoking Baritone", async () => {
  const lines = ["select 1", "drop", "select 2", "drop all", "horizon goto 1 2 3 --direct", "inventory"];
  const results = lines.map(() => ({ ok: true }));
  const run = vi.spyOn(control, "run").mockResolvedValue(results);
  await expect(control.play(lines.join("\n"), undefined, signal)).resolves.toMatchObject({ completed: 6, results });
  expect(run.mock.calls.map(([batch]) => batch)).toEqual([
    ["select 1", "drop", "select 2", "drop all", "goto 1 2 3 --direct", "inventory"],
  ]);
  expect(await readdir(dir)).toEqual([]);
});

it("releases held keys if a failed native command skips key-up", async () => {
  const lines = ["key w down", "break 10 70 20", "key w up"];
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }, { line: 2, error: "out of reach" }])
    .mockResolvedValueOnce([{ ok: true }]);
  await expect(control.play(lines.join("\n"), undefined, signal)).resolves.toMatchObject({
    completed: 1, failedLine: 2, error: "out of reach",
  });
  expect(run.mock.calls.map(([batch]) => batch)).toEqual([lines, ["release"]]);
});

it.each([true, false])("preserves completed drops when release fails (stop confirmed %s)", async confirmed => {
  const client = new Client(dir, vi.fn(), vi.fn());
  const rows: Record<string, unknown>[] = [{ ok: true }, { dropped: 1 }];
  const failure = { line: 3, error: "out of reach" };
  if (confirmed) rows.push(failure);
  vi.spyOn(HorizonControl.prototype, "run").mockResolvedValueOnce(rows);
  const release = vi.spyOn(HorizonControl.prototype, "check").mockRejectedValueOnce(new Error("release failed"));
  const stop = vi.spyOn(HorizonControl.prototype, "stop");
  if (confirmed) stop.mockResolvedValueOnce();
  else stop.mockRejectedValueOnce(new Error("stop failed"));
  try {
    const script = "key w down\ndrop" + (confirmed ? "\nbreak 10 70 20" : "");
    const result = await client.run({ op: "script", script });
    expect(result).toEqual({
      results: rows, completed: 2, cleanupError: expect.stringContaining("release failed"),
      ...(confirmed ? { failedLine: 3, error: failure.error } : { disconnect: true }),
    });
    expect(release.mock.calls[0][0]).toEqual(["release"]);
    expect(stop).toHaveBeenCalledOnce();
  } finally { await client.close(); }
});

it("keeps nested menu stacks while compacting empty screen slots", async () => {
  const station = { station: "Anvil", slots: [{ slot: 600, stack: { item: "minecraft:iron_sword", count: 1 } }] };
  vi.spyOn(control, "run").mockResolvedValue([station, { slots: [planks, { slot: 301, item: null }] }]);
  await expect(control.play("menu\nscreen", undefined, signal)).resolves.toEqual({
    completed: 2, results: [station, { slots: [planks] }],
  });
});

it("refuses to type into chat and skips the rest of the script", async () => {
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ screen: "chat" }]);
  await expect(control.play("type Workshop\nclose", undefined, signal)).resolves.toMatchObject({
    completed: 0, failedLine: 1, error: expect.any(String),
  });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["screen"]]);
});

it.each(["sign", "book", "station"])("quotes literal text after checking the open %s", async screen => {
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ screen }]).mockResolvedValueOnce([{ ok: true }]);
  const text = 'Workshop  #3 "запад"';
  await expect(control.play("type " + text, undefined, signal)).resolves.toMatchObject({ completed: 1 });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["screen"], ["type " + JSON.stringify(text)]]);
});

it("answers native help from the player's catalog without executing a game command", async () => {
  const run = vi.spyOn(control, "run");
  const result = await control.play("help\nhelp drop", undefined, signal);
  expect(result.completed).toBe(2);
  expect(result.results[0].commands).toEqual(expect.arrayContaining(["baritone", "drop", "stop"]));
  expect(result.results[1]).toEqual({ usage: "drop [all]" });
  expect(run).not.toHaveBeenCalled();
});

it("allows bounded boat waypoints and Elytra destinations without exposing native control commands", async () => {
  const route = Array.from({ length: 8 }, (_, i) => i + " " + -i).join(" ");
  const travel = [
    "boat 2147483647 -29999984 29999984 --timeout 60", "boat 1 " + route + " --timeout 1",
    "elytra -29999984 -2048 29999984 --timeout 1", "elytra 29999984 2047 -29999984 --timeout 60",
  ];
  expect(scriptLines("boats\n" + travel.join("\n"))).toEqual(["boats", ...travel]);
  const run = vi.spyOn(control, "run");
  for (const bad of [
    "baritone goto 1 2 3", "#elytra 1 2 3", "elytra stop", "boat stop", "boat 1 2 3 --near 1",
    "boats list", "boats 1", "boats --timeout 3", "boat list",
    "boat 0 1 2", "boat 01 1 2", "boat -1 1 2", "boat 2147483648 1 2", "boat 1.5 1 2", "boat 1",
    "boat 1 2", "boat 1 2 3 4", "boat 1 " + route + " 9 9", "boat 1 1.5 2", "boat 1 -29999985 1",
    "boat 1 0 0 1 29999985", "boat 1 2 3 --timeout 0", "boat 1 2 3 --timeout 61",
    "elytra 1 2", "elytra 1 2 3 4", "elytra 1 2.5 3", "elytra 29999985 1 2", "elytra 1 2 -29999985",
    "elytra 0 -2049 0", "elytra 0 2048 0", "elytra 1 2 3 --near 1", "elytra 1 2 3 --timeout 61",
  ]) {
    await expect(control.play("jump\n" + bad, undefined, signal), bad).rejects.toThrow("Line 2");
  }
  for (const line of travel)
    expect(() => scriptLines(line + "\nscreen\nclick-slot 300 shift")).toThrow("Line 3");
  expect(run).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual([]);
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

type Channel = "goal" | "boat";

function waitForGoal(args: string, channel: Channel) {
  return vi.waitFor(async () => {
    const [id, ...words] = (await readFile(join(dir, channel), "utf8")).split(" ");
    expect(words.join(" ")).toBe(args);
    expect(id).not.toBe("");
    return id;
  }, { interval: 5 });
}

async function answerGoal(args: string, status: string, channel: Channel = "goal") {
  const id = await waitForGoal(args, channel);
  await writeFile(join(dir, channel === "boat" ? "boat-reply" : "reply"), id + " " + status);
}

function answerStops(failed?: Channel) {
  return Promise.all([
    answerGoal("stop", failed === "goal" ? "failed" : "stopped"),
    answerGoal("stop", failed === "boat" ? "failed" : "stopped", "boat"),
  ]);
}

it("sends a single validated selection to the native builder and returns independent coverage", async () => {
  const build: import("../../src/minecraft/builder.js").BuildCells = [
    [[5, 64, 1], "minecraft:oak_planks"], [[5, 64, 2], "minecraft:stone"],
  ];
  const report = { status: "paused", total: 2, matched: 1, missing: 0, occupied: 1, unloaded: 0,
    samples: [{ pos: [5, 64, 2], wanted: "minecraft:stone", found: "minecraft:gold_block" }] };
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ player: { block_pos: [2, 64, 1] } }]);
  const help = await control.play("help build", undefined, signal);
  expect(help.results[0].usage).toContain("mc_play.schematic");
  const line = "baritone build --for 20";
  for (const script of ["jump\nbaritone build arch.nbt --for 5", line + "\n" + line, "jump"])
    await expect(control.play(script, undefined, signal, build)).rejects.toThrow(/build/);
  await expect(control.play("jump\n" + line, undefined, signal)).rejects.toThrow(/schematic/);
  expect(run).not.toHaveBeenCalled();
  const plan = control.play(line, undefined, signal, build);
  await answerGoal("baritone 20 build " + JSON.stringify(build), JSON.stringify(report));
  await expect(plan).resolves.toMatchObject({ completed: 1, results: [{ via: "baritone", ...report, position: [2, 64, 1] }] });
});

it("shows the requested properties for a block that exists with the wrong orientation", async () => {
  vi.spyOn(control, "run").mockResolvedValueOnce([{ player: { block_pos: [2, 64, 1] } }]);
  const wanted = "minecraft:oak_stairs[facing=north]", found = "minecraft:oak_stairs[facing=south]";
  const pos: [number, number, number] = [5, 64, 2];
  const plan = control.play("baritone build --for 5", undefined, signal, [[pos, wanted]]);
  await answerGoal("baritone 5 build " + JSON.stringify([[pos, wanted]]), JSON.stringify({
    status: "inactive", total: 1, matched: 0, missing: 0, occupied: 1, unloaded: 0,
    samples: [{ pos, wanted: "minecraft:oak_stairs", found }],
  }));
  await expect(plan).resolves.toMatchObject({ results: [{ occupied: 1, samples: [{ pos, wanted, found }] }] });
});

it.each(["elapsed", "arrived", "{", JSON.stringify({
  status: "inactive", total: 1, matched: 1, missing: 1, occupied: 0, unloaded: 0, samples: [],
}), JSON.stringify({
  status: "inactive", total: 1, matched: 0, missing: 1, occupied: 0, unloaded: 0,
  samples: [{ pos: [500, 64, 1], wanted: "minecraft:stone", found: "minecraft:air" }],
})])("stops later edits when the builder returns an incomplete report %s", async reply => {
  const run = vi.spyOn(control, "run").mockResolvedValue([{ player: { block_pos: [2, 64, 1] } }]);
  const plan = control.play("baritone build --for 5\nbreak 4 64 2", undefined, signal, [[[5, 64, 1], "minecraft:stone"]]);
  await answerGoal('baritone 5 build [[[5,64,1],"minecraft:stone"]]', reply);
  await expect(plan).resolves.toMatchObject({ completed: 0, failedLine: 1, error: expect.stringMatching(/builder report/) });
  expect(run.mock.calls.map(([cmd]) => cmd)).toEqual([["state"]]);
});

it("matches nearby player profiles by observed entity id and follows the requested name", async () => {
  const profile = { id: 21, name: "Builder", uuid: "b".repeat(32) };
  const entities = [{ type: "minecraft:player", id: 8 }, { type: "minecraft:player", id: 21 }, { type: "minecraft:cow", id: 1 }];
  vi.spyOn(control, "run").mockResolvedValueOnce([{ entities }]).mockResolvedValueOnce([{ player: { block_pos: [1, 64, 2] } }]);
  const scan = control.play("entities 32", undefined, signal);
  await answerGoal("players 8 21", JSON.stringify([profile]));
  await expect(scan).resolves.toMatchObject({ results: [{ entities: [
    { id: 8 }, profile, { id: 1 },
  ] }] });
  expect(entities[0]).not.toHaveProperty("name");
  expect(entities[2]).not.toHaveProperty("name");
  const plan = control.play("baritone follow player Builder --for 20", undefined, signal);
  await answerGoal("baritone 20 follow player Builder", "elapsed");
  await expect(plan).resolves.toMatchObject({ completed: 1, results: [{ via: "baritone", status: "elapsed" }] });
});

it("reports a missing follow target without switching to a nearby player", async () => {
  vi.spyOn(control, "run").mockResolvedValueOnce([{ player: { block_pos: [1, 64, 2] } }]);
  const plan = control.play("baritone follow player Builder --for 10", undefined, signal);
  await answerGoal("baritone 10 follow player Builder", "invalid");
  await expect(plan).resolves.toMatchObject({ completed: 0, error: expect.stringContaining("No matching player") });
});

it("reports elapsed Baritone work as a completed step and continues the same script", async () => {
  const position = [7, 64, -5];
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }])
    .mockResolvedValueOnce([{ player: { block_pos: position } }])
    .mockResolvedValueOnce([{ counts: { "minecraft:stone": 4 } }]);
  const plan = control.play("jump\nbaritone pickup stone --for 3\ninventory", undefined, signal);
  await answerGoal("baritone 3 pickup stone", "elapsed");
  await expect(plan).resolves.toMatchObject({ completed: 3, results: [
    { ok: true }, { via: "baritone", status: "elapsed", position }, { counts: { "minecraft:stone": 4 } },
  ] });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["jump"], ["state"], ["inventory"]]);
});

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

it("reports an interrupted glide and stops ground actions until landing", async () => {
  const run = vi.spyOn(control, "run").mockResolvedValue([{ player: {
    block_pos: [11, 99, 13], fall_flying: true, on_ground: false,
  } }]);
  const plan = control.play("elytra 14 63 15 --timeout 60\ngoto 15 63 15", undefined, signal);
  await answerGoal("elytra 14 63 15", "unreachable");
  await expect(plan).resolves.toMatchObject({ failedLine: 1, error: expect.stringContaining("Still airborne"),
    results: [{ fall_flying: true, on_ground: false, position: [11, 99, 13] }] });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["state"]]);
});

it("batches Horizon commands around boat waypoints, walking and Elytra travel in script order", async () => {
  const { first, run } = await inspect();
  const boats = [{ id: 42, type: "minecraft:oak_boat", pos: [0.5, 63, 2.5], occupied: false }];
  const dock = [-10, 63, 3], shore = [-9, 64, 3], landing = [50, 75, -24];
  run.mockClear().mockResolvedValueOnce([{ ok: true }, { ok: true }])
    .mockResolvedValueOnce([{ player: { block_pos: dock } }])
    .mockResolvedValueOnce([{ player: { block_pos: shore } }])
    .mockResolvedValueOnce([{ player: { block_pos: landing } }])
    .mockResolvedValueOnce([{ ok: true }, { ok: true }]);
  await writeFile(join(dir, "boat-reply"), "old unreachable");
  const script = [
    "close", "jump", "boats", "boat 42 -3 8 -10 3 --timeout 4", "goto -9 64 3 --near 1",
    "elytra 50 75 -24 --timeout 6", "select 1", "inventory",
  ];
  const plan = control.play(script.join("\n"), undefined, signal);
  await answerGoal("list", JSON.stringify({ boats }), "boat");
  await answerGoal("42 -3 8 -10 3", "arrived", "boat");
  await answerGoal("-9 64 3 1", "arrived");
  await answerGoal("elytra 50 75 -24", "arrived");
  await expect(plan).resolves.toEqual({ completed: 8, results: [
    { ok: true }, { ok: true }, { boats }, { ok: true, via: "horizon", position: dock },
    { ok: true, via: "baritone", position: shore }, { ok: true, via: "baritone", position: landing },
    { ok: true }, { ok: true },
  ] });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([
    ["close", "jump"], ["state"], ["state"], ["state"], ["select 1", "inventory"],
  ]);

  run.mockClear().mockResolvedValueOnce([menu]);
  await expect(control.play("click-slot 300 shift", first.inspection, signal))
    .resolves.toMatchObject({ completed: 0, error: expect.stringMatching(/inspection/i) });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["screen"]]);
});

it.each([
  ["invalid JSON", '{"boats":'],
  ["invalid boat", '{"boats":[{"id":0,"type":"minecraft:oak_boat","pos":[0,63,2],"occupied":false}]}'],
])("retains completed actions when a boat scan fails (%s)", async (_, reply) => {
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }, { ok: true }]);
  const plan = control.play("select 1\nplace 1 2 3\nboats\njump", undefined, signal);
  await answerGoal("list", reply, "boat");
  const error = expect.stringMatching(/boat scan failed/i);
  await expect(plan).resolves.toMatchObject({ completed: 2, failedLine: 3, error,
    results: [{ ok: true }, { ok: true }, { line: 3, error }] });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["select 1", "place 1 2 3"]]);
});

it("reports the failed scan line on timeout without running the rest", async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }]);
  const plan = control.play("jump\nboats\nselect 1", undefined, signal);
  await waitForGoal("list", "boat");
  deadline.abort();
  await expect(plan).resolves.toMatchObject({ completed: 1, failedLine: 2, error: expect.stringMatching(/boat scan failed/i) });
  expect(run).toHaveBeenCalledTimes(1);
});

it("propagates parent cancellation during a boat scan", async () => {
  const cancel = new AbortController();
  const plan = control.play("boats", undefined, cancel.signal);
  await waitForGoal("list", "boat");
  cancel.abort(new Error("cancelled by owner"));
  await expect(plan).rejects.toThrow("cancelled by owner");
});

it.each([
  ["boat", "boat 7 6 -5", "7 6 -5"],
  ["goal", "elytra 6 90 -5", "elytra 6 90 -5"],
] as const)("keeps the completed prefix and skips later actions after an unreachable %s target", async (channel, command, args) => {
  const position = [4, 65, -5];
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }, { ok: true }])
    .mockResolvedValueOnce([{ player: { block_pos: position } }]);
  const plan = control.play("jump\nselect 1\n" + command + "\nbreak 6 64 -5", undefined, signal);
  await answerGoal(args, "unreachable", channel);
  const error = expect.stringMatching(/unreachable/i);
  await expect(plan).resolves.toMatchObject({ completed: 2, failedLine: 3, error,
    results: [{ ok: true }, { ok: true }, { line: 3, error, position }] });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["jump", "select 1"], ["state"]]);
});

it.each([
  ["goal", "goto 7 -60 -5", "7 -60 -5 0"],
  ["goal", "elytra 7 90 -5", "elytra 7 90 -5"],
  ["boat", "boat 15 7 -5", "15 7 -5"],
] as const)("interrupts pending travel on %s (%s) and stops both native controllers", async (channel, command, args) => {
  const run = vi.spyOn(control, "run").mockResolvedValue([{ ok: true }]);
  const abort = new AbortController();
  const pending = expect(control.play(command + "\njump", undefined, abort.signal)).rejects.toThrow();
  await waitForGoal(args, channel);
  abort.abort();
  await pending;
  const stopping = control.stop();
  await answerStops();
  await stopping;
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["stop", "release"]]);
});

it("stops the boat and Baritone when a waypoint times out and never runs the next line", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ ok: true }, { ok: true }])
    .mockResolvedValueOnce([{ player: { block_pos: [0, 63, -3] } }]);
  const plan = control.play("boat 42 21 -7 --timeout 5\njump", undefined, signal);
  await waitForGoal("42 21 -7", "boat");
  expect(timeout).toHaveBeenCalledWith(5000);
  deadline.abort();
  await answerStops();
  await expect(plan).resolves.toMatchObject({ completed: 0, failedLine: 1, error: expect.stringMatching(/timed out/i) });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["stop", "release"], ["state"]]);
});

it.each(["goal", "boat"] as const)("rejects a stop the %s controller could not confirm", async channel => {
  vi.spyOn(control, "run").mockResolvedValue([{ ok: true }]);
  const stopping = expect(control.stop()).rejects.toThrow(/stop/i);
  await answerStops(channel);
  await stopping;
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

it("allows precise transfers and recovery of an inspected cursor stack", async () => {
  const { first, run } = await inspect();
  const held = { ...menu, slots: empty, carried: { item: planks.item, count: 16 } };
  run.mockResolvedValueOnce([menu]).mockResolvedValueOnce([{ ok: true }, held]).mockResolvedValueOnce([block, { dimension }]);
  const picked = await control.play("click-slot 300\nscreen", first.inspection, signal);
  if (!("inspection" in picked)) throw new Error("Missing cursor inspection");
  const clicks = ["click-slot 0 right", "click-slot 300"];
  run.mockResolvedValueOnce([held]).mockResolvedValueOnce([{ ok: true }, { ok: true }]);
  expect(await control.play(clicks.join("\n"), picked.inspection, signal)).toMatchObject({ completed: 2 });
  expect(run.mock.calls.at(-1)?.[0]).toEqual(clicks);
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

it("reads converted chat and whispers as social messages only and ignores echoes", () => {
  const me = "a".repeat(32);
  const peer = { name: "Builder", uuid: "b".repeat(32) };
  const players = [peer, { name: "astra", uuid: me }];
  const line = { translation: "chat.type.text", peer: "Builder", text: "Привет, astra!" };
  expect(chatEvent(line, players, me)).toEqual({ event: "chat", text: line.text, ...peer, authenticated: false, whisper: false });
  const dm = { ...line, translation: "commands.message.display.incoming", signed: true, timestamp: Date.now(), ...peer };
  expect(chatEvent(dm, players, me)).toMatchObject({ ...peer, authenticated: false, whisper: true });
  expect(chatEvent({ ...dm, translation: "commands.message.display.outgoing" }, players, me)).toBeUndefined();
  expect(chatEvent({ ...line, peer: "astra" }, players, me)).toBeUndefined();
  for (const roster of [[], [...players, { name: "builder", uuid: "d".repeat(32) }], [...players, peer]]) {
    expect(chatEvent(dm, roster, me)).toEqual({ event: "chat", text: line.text, name: "Builder", whisper: true, authenticated: false });
  }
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

it("preflights bounded loops and all conditional branches before gameplay", async () => {
  const run = vi.spyOn(control, "run");
  for (const script of [
    "repeat 0\njump\nend", "repeat 9\nrepeat 8\njump\nend\nend", "repeat 2\nend",
    "for x 1 3\nfor x 1 2\njump\nend\nend", "for x 1 3\nblock $z 70 1\nend",
    "if food > 10\njump", "if health > 0\njump\nelse\ncommand stop\nend",
    "if count stone >= 1\nclick-slot 300 shift\nend", "if food < 6\nkey t tap\nend",
    "if block 1 2 3 wheat age=7;quit\njump\nend", "if time < 2\nstate\nelse\nstate\nelse\njump\nend",
    "if food < 8\nstate\nend\nend", "else\njump", "repeat 2\nchat hello\nend",
  ]) await expect(control.play("jump\n" + script, undefined, signal), script).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(scriptLines("for x 1 -1\n  repeat 2\n    block $x 70 1\n  end\nend"))
    .toEqual([1, 1, 0, 0, -1, -1].map(x => "block " + x + " 70 1"));
});

it("checks each crop and item count live and skips changes to mature plants", async () => {
  const crop = (age: number) => [{ block: "minecraft:wheat", state: "minecraft:wheat[age=" + age + "]", loaded: true }];
  const run = vi.spyOn(control, "run").mockResolvedValueOnce(crop(7)).mockResolvedValueOnce(crop(0))
    .mockResolvedValueOnce([{ counts: { "minecraft:bone_meal": 2 } }]).mockResolvedValueOnce([{ ok: true }, { ok: true }]);
  const script = "for x 4 5\nif block $x 70 1 wheat age=0\nif count bone_meal >= 1\nselect bone_meal\ninteract $x 70 1\nend\nend\nend";
  const result = await control.play(scriptLines(script).join("\n"), undefined, signal);
  expect(result.completed).toBe(12);
  expect(result.results[0]).toEqual({ condition: false });
  expect(result.results[3]).toEqual({ skipped: true });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([
    ["block 4 70 1"], ["block 5 70 1"], ["inventory"], ["select bone_meal", "interact 5 70 1"],
  ]);
});

it("can run Baritone in a conditional and stops safely when an observation is unavailable", async () => {
  const run = vi.spyOn(control, "run").mockResolvedValueOnce([{ time: { time_of_day: 2000 } }])
    .mockResolvedValueOnce([{ hotbar: [], main: [] }])
    .mockResolvedValueOnce([{ player: { block_pos: [8, 119, 7] } }])
    .mockResolvedValueOnce([{ loaded: false }]);
  const script = ["if time >= 13000", "goto 1 2 3", "else", "if free > 0", "baritone farm 8 --for 45", "end", "end",
    "if block 1 2 3 wheat age=7", "break 1 2 3", "else", "jump", "end"].join("\n");
  const plan = control.play(script, undefined, signal);
  await answerGoal("baritone 45 farm 8", "inactive");
  const result = await plan;
  expect(result).toMatchObject({ completed: 7, failedLine: 8, error: expect.stringContaining("verify condition") });
  expect(result.results[4]).toMatchObject({ status: "inactive", via: "baritone" });
  expect(run.mock.calls.map(([lines]) => lines)).toEqual([["state"], ["inventory"], ["state"], ["block 1 2 3"]]);
});

it("supports direct help for Baritone commands and short automation examples", async () => {
  const { results } = await control.play("help follow\nhelp farm\nhelp if\nhelp for", undefined, signal);
  expect(results[0].usage).toContain("baritone follow");
  expect(results[1].usage).toContain("baritone farm");
  expect(results[2].usage).toContain("if block");
  expect(results[3].usage).toContain("$x");
});

it.each([
  [0, [1.1, 64, 0.9], "south", [1, 64, 2]],
  [90, [-1.1, 63.9375, 1.5], "west", [-3, 64, 1]],
  [180, [3.4, 64, -2.9], "north", [3, 64, -5]],
  [-90, [-0.9, 64, -1.2], "east", [0, 64, -2]],
  [450, [-0.9, 64, -1.2], "west", [-3, 64, -2]],
] as const)("reports the observed player's view and an unoccupied front cell for yaw %i", async (yaw, pos, facing, front) => {
  const aim = { pos: [1, 63, 8], face: [0, 1, 0] };
  const profile = { id: 21, name: "Builder", uuid: "b".repeat(32), pos, yaw, pitch: 30, aim };
  vi.spyOn(control, "run").mockResolvedValueOnce([{ entities: [{ type: "minecraft:player", id: 21 }] }]);
  const scan = control.play("entities 64 minecraft:player", undefined, signal);
  await answerGoal("players 21", JSON.stringify([profile]));
  await expect(scan).resolves.toMatchObject({ results: [{ entities: [{ id: 21, name: "Builder", latestView: { pos, yaw, pitch: 30, aim, facing, front } }] }] });
});

it("keeps each entity position paired with its distance when player view arrives later", async () => {
  const scan = (x: number) => ({ entities: [{ type: "minecraft:player", id: 21, pos: [x, 64, 0], distance: x }] });
  vi.spyOn(control, "run").mockResolvedValueOnce([scan(2), {}, scan(6)]);
  const result = control.play("entities 64 minecraft:player\nwait 5\nentities 64 minecraft:player", undefined, signal);
  const latestView = { pos: [9, 64, 0], yaw: 0 };
  await answerGoal("players 21", JSON.stringify([{ id: 21, name: "Builder", uuid: "b".repeat(32), ...latestView }]));
  const row = (x: number) => ({ entities: [{ ...scan(x).entities[0], latestView }] });
  await expect(result).resolves.toMatchObject({ results: [row(2), {}, row(6)] });
});

it("edits independently visible, matching blocks without a model turn per obstacle", async () => {
  const wood = { loaded: true, state: "minecraft:mangrove_log[axis=y]", block: "minecraft:mangrove_log" };
  const air = { loaded: true, state: "minecraft:air", block: "minecraft:air" };
  const run = vi.spyOn(control, "run")
    .mockResolvedValueOnce([wood])
    .mockResolvedValueOnce([{ error: "no face of block [1, 70, 1] is visible from here: stone at [0, 70, 1] is in the way" }])
    .mockResolvedValueOnce([{ ...wood, state: "minecraft:mangrove_log[axis=x]" }])
    .mockResolvedValueOnce([wood])
    .mockResolvedValueOnce([{ ok: true }, { ok: true, block: "minecraft:air", drops: { "minecraft:mangrove_log": 1 } }])
    .mockResolvedValueOnce([wood])
    .mockResolvedValueOnce([air])
    .mockResolvedValueOnce([{ error: "no visible face to place minecraft:dirt against at [2, 70, 1]" }])
    .mockResolvedValueOnce([air])
    .mockResolvedValueOnce([{ ok: true }])
    .mockResolvedValueOnce([{ counts: {} }]);
  const script = ["for x 1 3", "break-visible $x 70 1 mangrove_log axis=y", "end",
    "for x 1 3", "place-visible $x 70 1 dirt --sneak", "end", "inventory"].join("\n");
  const result = await control.play(script, undefined, signal);
  expect(result).toMatchObject({ completed: 7, results: [
    { skipped: true }, { skipped: true }, { ok: true, drops: { "minecraft:mangrove_log": 1 } },
    { skipped: true }, { skipped: true }, { ok: true }, { counts: {} },
  ] });
  expect(run.mock.calls.flatMap(([batch]) => batch).filter(l => /^(break|place) /.test(l))).toEqual([
    "break 1 70 1 --toybox-state=minecraft:mangrove_log[axis=y]",
    "break 3 70 1 --toybox-state=minecraft:mangrove_log[axis=y]",
    "place 2 70 1 --item dirt --sneak --toybox-state=minecraft:air",
    "place 3 70 1 --item dirt --sneak --toybox-state=minecraft:air",
  ]);
});

it("skips a target changed after inspection without interpolating unsafe state into a script", async () => {
  const stone = { loaded: true, state: "minecraft:stone", block: "minecraft:stone" };
  const changed = { error: "Toybox target changed before edit" };
  const run = vi.spyOn(control, "run")
    .mockResolvedValueOnce([stone]).mockResolvedValueOnce([{ ok: true }, changed])
    .mockResolvedValueOnce([{ loaded: true, state: "minecraft:air", block: "minecraft:air" }]).mockResolvedValueOnce([changed])
    .mockResolvedValueOnce([{ ...stone, state: "minecraft:stone\njump" }]);
  const plan = await control.play("break-visible 1 70 1 stone\nplace-visible 2 70 1 stone\nbreak-visible 3 70 1 stone", undefined, signal);
  expect(plan).toMatchObject({ failedLine: 3, results: [{ skipped: true }, { skipped: true }, { error: expect.any(String) }] });
  expect(run).toHaveBeenCalledTimes(5);
});

it("stops visible edits on uncertain writes or missing observations and preflights every branch", async () => {
  const run = vi.spyOn(control, "run")
    .mockResolvedValueOnce([{ loaded: true, state: "minecraft:stone", block: "minecraft:stone" }])
    .mockResolvedValueOnce([{ ok: true }, { error: "no face of block [1, 70, 1] is visible from here" }])
    .mockResolvedValueOnce([{ loaded: false }]);
  for (const line of ["break-visible 1 70 1", "break-visible 1 70 1 log --timeout 5", "place-visible 1 2 3 stone --command", "place-visible /kill"]) {
    await expect(control.play("jump\n" + line, undefined, signal)).rejects.toThrow();
  }
  expect(() => scriptLines("break-visible 1 2 3 oak_log", new Map())).toThrow();
  expect(run).not.toHaveBeenCalled();
  await expect(control.play("break-visible 1 70 1 stone\njump", undefined, signal)).resolves.toMatchObject({ failedLine: 1 });
  await expect(control.play("place-visible 1 70 1 stone\njump", undefined, signal)).resolves.toMatchObject({ failedLine: 1 });
  expect(run).toHaveBeenCalledTimes(3);
});

it.each(["break-visible", "place-visible"])("requires evidence before continuing after %s", async verb => {
  const block = verb === "break-visible" ? "minecraft:stone" : "minecraft:air";
  const run = vi.spyOn(control, "run")
    .mockResolvedValueOnce([{ loaded: true, block, state: block }])
    .mockResolvedValueOnce(verb === "break-visible" ? [{ ok: true }, {}] : [{ ok: false }]);
  await expect(control.play(verb + " 1 70 1 stone\njump", undefined, signal)).resolves.toMatchObject({
    failedLine: 1, error: expect.stringMatching(/Cannot confirm/),
  });
  expect(run).toHaveBeenCalledTimes(2);
});

it("distinguishes a mapped incoming whisper from text, stale signatures, echoes and ambiguous names", () => {
  const me = "a".repeat(32);
  const builder = { name: "Builder", uuid: "b".repeat(32) };
  const dm = { translation: "commands.message.display.incoming", peer: "Builder", text: "Follow me" };
  const received = Date.now();
  expect(chatEvent(dm, [builder], me, received)).toMatchObject({ ...builder, authenticated: false, serverWhisperAt: received });
  const packet = { ...builder, text: "follow", timestamp: received, signed: false, whisper: true };
  expect(chatEvent(packet, [builder], me, received)).toMatchObject({ authenticated: false, whisper: true });
  expect(chatEvent(packet, [builder], me, received)?.serverWhisperAt).toBeUndefined();
  for (const raw of [{ ...dm, peer: "builder" }, { ...dm, translation: "chat.type.text" }, { ...dm, ...builder },
    { text: "Builder whispers to you: follow me" }, { ...builder, text: "follow", timestamp: received - 61000, signed: true, whisper: true }])
    expect(chatEvent(raw, [builder], me)?.serverWhisperAt).toBeUndefined();
  expect(chatEvent(dm, [builder, builder], me)?.serverWhisperAt).toBeUndefined();
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sha256Hex } from "../../src/files/hash.js";
import { baritoneActions, scriptLines, storageClick } from "../../src/minecraft/horizon.js";
import { MinecraftWorkspace } from "../../src/minecraft/workspace.js";
import { MinecraftStore, required } from "../../src/minecraft/store.js";
import { MinecraftService } from "../../src/minecraft/service.js";
import { schema } from "../../src/minecraft/tools.js";
import type { MinecraftComputer, WithMinecraftWorkspace } from "../../src/minecraft/workspace.js";
import { SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import { astraProfile, testSetup } from "../helpers/minecraft.js";
import { testArch } from "../helpers/litematic.js";

const signal = new AbortController().signal;
const server = { address: "test.local", motd: "Test", protocol: 779, version: "26.4.1" };
let root: string, service: MinecraftService, store: MinecraftStore, thread: string;
const files = new Map<string, Buffer>();
const play = vi.fn(async (_input: unknown) => ({ completed: 1, results: [{ block: "minecraft:grass_block" }] }));
const execute = vi.fn<MinecraftComputer["execute"]>(async () => ({
  stdout: "ok", stderr: "", exitCode: 0, timedOut: false, stdoutTruncated: false, stderrTruncated: false,
}));
const write = vi.fn<MinecraftComputer["write"]>(async (p, value) => { files.set(p, value); });
const read = vi.fn<MinecraftComputer["read"]>(async (p, limit) => {
  const value = files.get(p);
  if (!value || value.length > limit) throw new Error("missing or oversized");
  return value;
});
const program = vi.fn<NonNullable<MinecraftComputer["program"]>>();
const mounts: string[] = [];
const cloud: WithMinecraftWorkspace = async (scope, operation) => {
  expect(scope.userId).toBe(42);
  expect(scope.threadId).toBe(thread);
  const folder = await store.workspace(scope.userId, scope.threadId, "deployment");
  mounts.push(folder.id);
  if (!folder.ready) await folder.initialized();
  return operation({ execute, write, read, program });
};
function open() {
  store = new MinecraftStore(root, 2048);
  const setup = testSetup(store, server);
  vi.spyOn(setup, "token").mockResolvedValue("local-test");
  service = new MinecraftService(store, setup, {
    workspace: cloud,
    async open() { return { run: play, async logout() {}, detach() {} }; }, async terminate() {}, close() {},
  }, () => { throw new Error("No model expected"); }, async id => id === 42);
}
beforeEach(async () => {
  vi.clearAllMocks();
  files.clear();
  mounts.length = 0;
  root = await mkdtemp(join(tmpdir(), "mc-storage-"));
  open();
  await store.link(42, astraProfile, "test");
  await store.confirm(42, astraProfile.uuid, server);
  thread = (await store.load(42))!.thread!;
});
afterEach(async () => { await service.close(); await rm(root, { recursive: true, force: true }); });

it("keeps one folder through cold starts, transfers files privately and accepts only the bound deployment", async () => {
  const file = await service.handle(42, { tool: "mc_write", args: { name: "notes.txt", text: "Astra's plan" } }, signal) as { id: string };
  const path = "tasks/floor/notes.txt";
  const args = { command: "cat tasks/floor/notes.txt", importFile: { id: file.id, path } };
  await expect(service.handle(42, { tool: "mc_workspace", args }, signal)).resolves.toMatchObject({ imported: path, stdout: "ok" });
  expect(execute).toHaveBeenCalledWith(args.command, 30000, 4000);
  expect(files.get(SANDBOX_WORKSPACE + "/" + path)?.toString()).toBe("Astra's plan");
  expect((await service.snapshot(42)).board).not.toHaveProperty("workspace");
  await service.close();
  open();
  const exported = await service.handle(42, { tool: "mc_workspace", args: { exportPath: path } }, signal) as { file: { id: string } };
  expect(exported.file.id).not.toBe(file.id);
  expect((await store.file(42, thread, exported.file.id)).data.toString()).toBe("Astra's plan");
  expect(mounts).toEqual([mounts[0], mounts[0]]);
  await expect(store.workspace(42, thread, "other")).rejects.toThrow("deployment changed");
  await expect(store.workspace(42, crypto.randomUUID(), "deployment")).rejects.toThrow("account changed");
  expect(play).not.toHaveBeenCalled();
});

it("saves selected schematic blocks to the computer and respects attachment size and command failures", async () => {
  const id = await store.saveFiles(42, [{ name: "arch.litematic", data: testArch() }], async (_, files) => files[0].id);
  const result = await service.handle(42, { tool: "mc_read", args: {
    id, view: "blocks", box: { from: [0, 1, 0], to: [2, 1, 0] }, saveTo: "floor.json",
  } }, signal);
  expect(result).toMatchObject({ rows: 2, total: 2, path: "floor.json" });
  expect(result).not.toHaveProperty("blocks");
  expect(JSON.parse(files.get(SANDBOX_WORKSPACE + "/floor.json")!.toString()).blocks).toHaveLength(2);
  files.set(SANDBOX_WORKSPACE + "/large", Buffer.alloc(4096));
  await expect(service.handle(42, { tool: "mc_workspace", args: { exportPath: "large" } }, signal)).rejects.toThrow(/storage limit/);
  execute.mockResolvedValueOnce({ stdout: "", stderr: "failed", exitCode: 1, timedOut: false, stdoutTruncated: false, stderrTruncated: false });
  const failed = await service.handle(42, { tool: "mc_workspace", args: { command: "false", exportPath: "stale" } }, signal);
  expect(failed).toMatchObject({ exitCode: 1 });
  expect(await store.files(42, thread)).toHaveLength(1);
});

it("verifies the reviewed script and preserves action evidence even if a later workspace sync fails", async () => {
  await service.players.connect(42, true);
  await service.handle(42, { tool: "mc_task", args: { id: "survey", title: "Survey the floor", state: "running" } }, signal);
  const generation = (await store.load(42))!.state.generation;
  const path = "tasks/survey/game.mc";
  const attempt = (text: string, sha256 = sha256Hex(text), current = generation) => {
    files.set(SANDBOX_WORKSPACE + "/" + path, Buffer.from(text));
    return service.handle(42, { tool: "mc_play", args: {
      task: "survey", generation: current, script: { path, sha256 }, saveResultsTo: "terrain.json",
    } }, signal);
  };
  await expect(attempt("drop all", sha256Hex("state"))).rejects.toThrow("script changed");
  await expect(attempt("state\nchat /op name")).rejects.toThrow(/Line 2/);
  await expect(attempt("state", undefined, generation + 1)).rejects.toThrow(/stale/);
  expect(play).not.toHaveBeenCalled();
  await expect(attempt("block 1 2 3")).resolves.toEqual({ completed: 1, rows: 1, resultsPath: "terrain.json" });
  expect(JSON.parse(files.get(SANDBOX_WORKSPACE + "/terrain.json")!.toString())).toEqual([{ block: "minecraft:grass_block" }]);
  write.mockRejectedValueOnce(new Error("unknown commit"));
  await expect(attempt("block 2 2 3")).resolves.toMatchObject({ completed: 1, saveError: expect.any(String), results: [{ block: "minecraft:grass_block" }] });
  expect(play.mock.calls.map(([input]) => input)).toEqual([{ op: "script", script: "block 1 2 3" }, { op: "script", script: "block 2 2 3" }]);
});

it("keeps build coverage and guarded skips in view after saving a large result", async () => {
  const workspace = new MinecraftWorkspace(store, cloud);
  const bot = await store.load(42);
  required(bot);
  const build = { via: "baritone", status: "stalled", total: 7, matched: 6, missing: 1, occupied: 0, unloaded: 0 };
  const edits = Array.from({ length: 6 }, (_, x) => ({ skipped: true, pos: [x, 70, 2], found: "minecraft:glass" }));
  const results = [build, { skipped: true }, ...edits, { error: "out of reach" }];
  const summary = { completed: 8, failedLine: 9, error: "out of reach" };
  await expect(workspace.saveResult(bot, "report.json", { ...summary, results }, signal)).resolves.toEqual({
    ...summary, resultsPath: "report.json", rows: 9, skipped: 6, skippedSamples: edits.slice(0, 4), build,
  });
  expect(JSON.parse(files.get(SANDBOX_WORKSPACE + "/report.json")!.toString())).toEqual(results);
});

it("runs inline or reviewed Python against the same player and rejects a changed program before any action", async () => {
  await service.players.connect(42, true);
  await service.handle(42, { tool: "mc_task", args: { id: "survey", title: "Survey", state: "running" } }, signal);
  const generation = (await store.load(42))!.state.generation;
  const source = 'print(play("block 0 64 0")["results"][0]["block"])';
  const path = "tasks/survey/scan.py";
  const file = { path, sha256: sha256Hex(source) };
  const run = (python: string | typeof file) => service.handle(42, {
    tool: "mc_play", args: schema.mc_play.parse({ task: "survey", generation, script: { python } }),
  }, signal);
  program.mockImplementation(async (code, send) => {
    expect(code).toBe(source);
    const response = await send({ script: "block 0 64 0" }) as { results: { block: string }[] };
    return { exitCode: 0, output: response.results[0].block };
  });
  files.set(SANDBOX_WORKSPACE + "/" + path, Buffer.from(source));
  for (const python of [source, file]) {
    await expect(run(python)).resolves.toEqual({ exitCode: 0, output: "minecraft:grass_block", completed: 1, batches: 1 });
  }
  files.set(SANDBOX_WORKSPACE + "/" + path, Buffer.from('play("drop")'));
  await expect(run(file)).resolves.toMatchObject({ error: expect.stringContaining("script changed"), completed: 0 });
  expect(program).toHaveBeenCalledTimes(2);
  expect(play).toHaveBeenCalledTimes(2);
  expect(new Set(mounts).size).toBe(1);
});

it("rejects extra authority, mixed execution modes and malformed Python inputs", () => {
  const action = { task: "box", generation: 0, script: { python: 'play("state")' } };
  for (const extra of [
    { actor: "Astra" }, { inspection: crypto.randomUUID() }, { saveResultsTo: "log" },
    { schematic: { id: crypto.randomUUID(), origin: [0, 0, 0] } },
    ...["", "x".repeat(32001), "a\0b", { path: "file.py" }].map(python => ({ script: { python } })),
  ]) expect(schema.mc_play.safeParse({ ...action, ...extra }).success).toBe(false);
});

it("rejects alternate mounts, traversal, unbounded commands and unknown workspace operations", () => {
  for (const path of ["", ".", "../private", "report/..", "/etc/passwd", "task//name", "x\\y", "x\0y"]) {
    expect(schema.mc_workspace.safeParse({ exportPath: path }).success).toBe(false);
    expect(schema.mc_play.safeParse({ task: "box", generation: 0, script: "state", saveResultsTo: path }).success).toBe(false);
  }
  for (const args of [{}, { command: "date", thread: "other" }, { command: "date", timeoutSeconds: 200 }, { command: "x\0y" }])
    expect(schema.mc_workspace.safeParse(args).success).toBe(false);
});

it("passes only the selected schematic states from private uploads through the existing task checks", async () => {
  const id = await store.saveFiles(42, [{ name: "arch.litematic", data: testArch() }], async (_, files) => files[0].id);
  await service.players.connect(42, true);
  await service.handle(42, { tool: "mc_task", args: { id: "arch", title: "Build arch", state: "running" } }, signal);
  const generation = (await store.load(42))!.state.generation;
  const args = schema.mc_play.parse({ task: "arch", generation, script: "baritone build --for 35\ninventory",
    schematic: { id, origin: [-349, 140, -32], box: { from: [0, 1, 0], to: [2, 0, 0] } } });
  const build = (changes: Partial<typeof args>) => service.handle(42, { tool: "mc_play", args: { ...args, ...changes } }, signal);
  await expect(build({ schematic: undefined })).rejects.toThrow(/schematic/);
  await expect(build({ script: "jump" })).rejects.toThrow(/baritone build/);
  await expect(build({ script: "baritone build --for 8\nbaritone build --for 8" })).rejects.toThrow(/exactly one/);
  await expect(build({ generation: generation + 1 })).rejects.toThrow(/stale/);
  await expect(build({ schematic: { ...args.schematic!, id: crypto.randomUUID() } })).rejects.toThrow();
  expect(play).not.toHaveBeenCalled();
  await build({});
  expect(play).toHaveBeenCalledExactlyOnceWith({ op: "script", script: args.script, build: [
    [[-349, 140, -32], "minecraft:stone_bricks"], [[-347, 140, -32], "minecraft:stone_bricks"],
    [[-349, 141, -32], "minecraft:stone_bricks"], [[-347, 141, -32], "minecraft:stone_bricks"],
  ] }, expect.any(String));
  expect(mounts).toHaveLength(0);
});

it("loads the bundled Baritone skill offline and preflights every documented recipe with gameplay validation", async () => {
  const guide = async (topic: string) => {
    const args = schema.mc_skill.parse({ topic });
    return (await service.handle(42, { tool: "mc_skill", args }, signal) as { text: string }).text;
  };
  const index = await guide("baritone");
  const topics = [...index.matchAll(/\(references\/(\w+)\.md\)/g)].map(m => m[1]);
  expect(topics.sort()).toEqual(schema.mc_skill.shape.topic.options.filter(t => t !== "baritone").sort());
  let examples = 0;
  const pages = [index];
  for (const topic of topics) {
    const body = await guide(topic);
    pages.push(body);
    for (const [, lang, code] of body.matchAll(/```(\w*)\n([\s\S]*?)\n```/g)) {
      if (lang === "python") {
        schema.mc_play.parse({ task: "example", generation: 0, script: { python: code } });
        examples++;
        continue;
      }
      const args = lang === "json" ? JSON.parse(code) : { task: "example", generation: 0, script: code };
      const parsed = schema.mc_play.parse(args);
      expect(parsed.script).toBe(args.script);
      const lines = scriptLines(args.script);
      if (lines.some(storageClick)) expect(parsed.inspection).toBeTruthy();
      expect(lines.filter(line => line.startsWith("baritone build "))).toHaveLength(parsed.schematic ? 1 : 0);
      examples++;
    }
  }
  expect(examples).toBeGreaterThan(4);
  for (const action of baritoneActions) {
    const verb = action.split(" ")[0];
    expect(pages.join("\n"), verb).toMatch(new RegExp("\\b" + verb + "\\b"));
  }
  await expect(guide("../outside")).rejects.toThrow();
  expect(mounts).toHaveLength(0);
  expect(play).not.toHaveBeenCalled();
});

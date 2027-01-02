import { WebHttpError } from "../../src/web/auth.js";
import { expect, it, vi } from "vitest";
import { RpcError, type CodexRpc, type Params } from "../../src/codex/rpc.js";
import { loadTestConfig } from "../../src/config.js";
import { agentConfig, agentEnvironments, MinecraftAgents, type AgentHost, type IdleWindow } from "../../src/minecraft/agents.js";
import { MinecraftStore } from "../../src/minecraft/store.js";
import { MinecraftService } from "../../src/minecraft/service.js";
import { TEST_PNG } from "../helpers/codexMedia.js";
import { localCodex } from "../helpers/localCodex.js";
import { astraProfile, testSetup } from "../helpers/minecraft.js";

const profile = { config: agentConfig(loadTestConfig({}).MINECRAFT_AUTO_COMPACT_TOKENS), environments: agentEnvironments };
const server = { address: "test.local", version: "26.4.1", protocol: 779, motd: "Test" };
const signal = new AbortController().signal;

it("uses the pinned CLI for cached search, the private tool set, native media, attachments, compaction and cold resume", async () => {
  let phase = 0;
  const upstream = await localCodex((_, n, url) => {
    if (url.endsWith("/compact")) return "OK";
    if (phase === 1) return "I remember the warehouse.";
    if (phase === 2) return { item: { type: "compaction", id: "cmp_game", encrypted_content: "compacted" } };
    if (n === 1) return { name: "mc_locations", arguments: { action: "save", name: "Warehouse", dimension: "minecraft:overworld", position: [1, 2, 3] } };
    if (n === 2) return { name: "mc_journal", arguments: { action: "append", text: "Use the west door." } };
    if (n === 3) return { name: "create_file", arguments: { name: "supplies.csv", text: "oak,16" } };
    if (n === 4) return { name: "schedule_chat", arguments: { request: {
      action: "create", title: "Stock", prompt: "Review warehouse stock", nextRunAt: Date.now() + 900_000, intervalMinutes: 15,
    } } };
    return "Here is your **report**.";
  }, undefined, profile);
  const config = loadTestConfig({ CODEX_IDLE_COMPACTION_MIN_TOKENS: 100, CODEX_REASONING_EFFORT: "medium" });
  let store = new MinecraftStore(upstream.root + "/players", 100000);
  await store.link(42, astraProfile, "fixture");
  await store.confirm(42, astraProfile.uuid, server);
  async function conversation(run: (service: MinecraftService) => Promise<void>) {
    await upstream.runtime.withCodex!({ userId: 42, threadId: "mc" }, async rpc => {
      expect((await rpc.request("environment/status", { environmentId: "local" })).status).toBe("unknown");
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test" });
      expect((await rpc.request("config/read")).config).toMatchObject({ web_search: "cached" });
      const setup = testSetup(store, server);
      const service = new MinecraftService(store, setup, {
        async open() { throw new Error("This task must stay offline"); }, async terminate() {}, close() {},
      }, (_, host, saved) => new MinecraftAgents(async () => ({ rpc, provider: "openai" }), host, saved, config), async () => true);
      try { await run(service); }
      finally { await service.close(); }
    });
  }
  try {
    await conversation(async service => {
      const input = { requestId: crypto.randomUUID(), text: "Remember this warehouse, make a report and check stock every 15 minutes.",
        files: [new File([new Uint8Array(TEST_PNG)], "storage.png")] };
      const [one, two] = await Promise.all([service.send(42, input), service.send(42, input)]);
      expect(one).toEqual(two);
      await vi.waitFor(async () => expect((await service.snapshot(42)).busy).toBe(false), { timeout: 12000 });
      const snap = await service.snapshot(42);
      expect(snap.messages.map(m => m.text)).toEqual([input.text, "Here is your **report**."]);
      expect(snap.board?.schedule).toMatchObject({ title: "Stock", intervalMinutes: 15, enabled: true });
      expect(snap.messages[1].files).toMatchObject([{ name: "supplies.csv", size: 6, mimeType: "text/csv" }]);
      expect(JSON.stringify(snap.messages[1].toolActivity)).not.toContain("oak,16");
      const request = upstream.requests[0].payload;
      expect(request).toMatchObject({ model: config.CODEX_MODEL, reasoning: { effort: "medium" } });
      const direct = (request.input as Array<{ tools?: unknown[] }>)[0].tools;
      const directText = JSON.stringify(direct);
      expect(directText).toContain("web__run");
      expect(directText).not.toMatch(/declare const tools: [^}]*\b(?:web_extract|exec_command|shell_command|local_shell|image_generation)\(/);

      expect(JSON.stringify(request.input)).toContain("mc_locations");
      expect(JSON.stringify(request.input)).toContain("mc_chat");
      expect(JSON.stringify(request.input)).toContain("data:image/png;base64,");
      expect((await store.load(42))?.state.idleCompact).toMatchObject({ model: config.CODEX_MODEL, provider: "openai" });
      phase = 2;
      await service.action(42, { action: "compact" });
      await vi.waitFor(async () => expect((await service.snapshot(42)).busy).toBe(false), { timeout: 12000 });
      expect((await service.snapshot(42)).messages.at(-1)?.action).toMatchObject({ status: "succeeded" });
      expect((await store.load(42))?.state.idleCompact).toBeUndefined();
    });
    phase = 1;
    store = new MinecraftStore(upstream.root + "/players", 100000);
    await conversation(async service => {
      await service.send(42, { text: "Which entrance?", requestId: crypto.randomUUID() });
      await vi.waitFor(async () => expect((await service.snapshot(42)).busy).toBe(false), { timeout: 12000 });
      expect((await service.snapshot(42)).messages.at(-1)?.text).toBe("I remember the warehouse.");
      expect(upstream.methods).toContain("thread/resume");
      const payload = upstream.requests.at(-1)!.payload;
      expect(JSON.stringify(payload.input)).toContain("Use the west door.");
      expect(JSON.stringify(payload.input)).toContain("mc_journal");
      expect(JSON.stringify(payload.input)).toMatch(/compacted|test_compaction/);
      expect(await service.handle(42, { tool: "mc_locations", args: { action: "list" } }, signal)).toBeTruthy();
      // Simulate a worker restart just inside the two-minute cache lead.
      await store.change(42, ({ state }) => {
        expect(state.idleCompact).toBeDefined();
        state.idleCompact!.expiresAt = Date.now() + 60_000;
      });
    });
    phase = 2;
    store = new MinecraftStore(upstream.root + "/players", 100000);
    await conversation(async service => {
      await vi.waitFor(async () => expect((await service.snapshot(42)).messages.at(-1)?.action)
        .toMatchObject({ status: "succeeded", automatic: true }), { timeout: 12_000 });
      expect((await store.load(42))?.state.idleCompact).toBeUndefined();
      expect((await service.snapshot(42)).board?.player).toBe("offline");
    });
  } finally { await store.close(); await upstream.close(); }
}, 40000);

it("upgrades a saved chat with open work and gives Astra and a fresh Terra the current tools", async () => {
  let executor: string | undefined, played = false;
  const python = 'print(play("inventory"))';
  const upstream = await localCodex((p, n) => {
    if (n === 1) return { name: "schedule_chat", arguments: { request: { action: "list" } } };
    if (n === 2) {
      executor = JSON.stringify(p.input).match(/terra_[a-f0-9]+/)?.[0];
      return { item: { type: "function_call", namespace: "collaboration", name: "spawn_agent",
        call_id: "agent1", id: "agent1", arguments: JSON.stringify({
          task_name: executor, message: "Verify inventory before continuing.", fork_turns: "none", model: "gpt-6.1-terra" }) } };
    }
    if (p.model !== "gpt-6.1-terra") return "Assigned.";
    if (played) return "Verified.";
    played = true;
    return { name: "mc_play", arguments: { task: "stock", generation: 2, script: { python } } };
  }, undefined, profile);
  const store = new MinecraftStore(upstream.root + "/players", 100000);
  const run = vi.fn(async () => ({ completed: 1, results: [{ slots: [] }] }));
  try {
    await store.link(42, astraProfile, "fixture");
    await store.confirm(42, astraProfile.uuid, server);
    const thread = await store.change(42, async ({ thread, state }, log) => {
      state.codex = crypto.randomUUID();
      state.toolVersion = 11;
      state.executorName = "terra_old";
      state.generation = 2;
      state.tasks.push({ id: "stock", title: "Count supplies", state: "running" });
      await log({ kind: "owner", text: "Count the oak planks." });
      return thread;
    });
    await upstream.runtime.withCodex!({ userId: 42, threadId: thread }, async rpc => {
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test" });
      const setup = testSetup(store, server);
      vi.spyOn(setup, "token").mockResolvedValue("test");
      const service = new MinecraftService(store, setup, {
        async open() { return { run, async logout() {}, detach() {} }; }, async terminate() {}, close() {},
        workspace: async (_, use) => use({
          execute: vi.fn(), read: vi.fn(), write: vi.fn(),
          async program(source, play) {
            expect(source).toBe(python);
            return { output: JSON.stringify(await play({ script: "inventory" })), exitCode: 0 };
          },
        }),
      }, (_, host, saved) => new MinecraftAgents(async () => ({ rpc, provider: "openai" }), host, saved), async () => true);
      try {
        await service.action(42, { action: "connect" });
        await service.send(42, { text: "Check my schedule and continue.", requestId: crypto.randomUUID() });
        await vi.waitFor(() => expect(run).toHaveBeenCalledOnce(), { timeout: 5000 });
        expect(run).toHaveBeenCalledWith({ op: "script", script: "inventory" }, expect.any(String));
        expect(upstream.methods).not.toContain("thread/resume");
        const input = JSON.stringify(upstream.requests[1].payload.input);
        expect(input).toContain("Count the oak planks.");
        expect(input).toContain('\\"schedules\\":[]');
        expect(input).not.toContain("terra_old");
        expect(executor).toMatch(/^terra_[a-f0-9]+$/);
        expect(await store.load(42)).toMatchObject({ thread, state: { executorName: executor, tasks: [{ id: "stock" }] } });
      } finally { await service.close(); }
    });
  } finally { await store.close(); await upstream.close(); }
}, 15000);

it("executes a controller chat tool in the native harness without echoing the message in the tool trace", async () => {
  const upstream = await localCodex((_, n) => n === 1
    ? { name: "mc_chat", arguments: { channel: "public", text: "Meet at the workshop" } }
    : "Sent.", undefined, profile);
  try {
    await upstream.runtime.withCodex!({ userId: 1, threadId: "bot" }, async rpc => {
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test" });
      const handle = vi.fn<AgentHost["handle"]>(async () => ({ sent: true }));
      const message = vi.fn<AgentHost["message"]>(async () => {});
      const bot = new MinecraftAgents(async () => ({ rpc, provider: "openai" }), {
        handle, message, async usage() {}, async saved() {}, async status() { return {}; },
      });
      try {
        await bot.send("Announce the meeting.");
        await vi.waitFor(() => expect(message).toHaveBeenCalledOnce(), { timeout: 5000 });
        expect(handle.mock.calls.map(([call]) => call)).toEqual([
          { tool: "mc_chat", args: { channel: "public", text: "Meet at the workshop" } },
        ]);
        expect(message.mock.calls[0][0]).toBe("Sent.");
        expect(JSON.stringify(message.mock.calls)).not.toContain("Meet at the workshop");
      } finally { await bot.close(); }
    });
  } finally { await upstream.close(); }
}, 12000);

it("routes one script from a native Terra child and projects its assignment and result", async () => {
  const plan = { task: "stock", generation: 2, script: "goto 7 64 -3\ninteract 7 64 -4\nscreen" };
  const handle = vi.fn<AgentHost["handle"]>(async () => ({
    completed: 3, results: [{ ok: true, via: "baritone" }, { ok: true }, { slots: [{ slot: 300, item: "minecraft:birch_planks", count: 16 }] }],
  }));
  let dispatched = false;
  const upstream = await localCodex((p, n) => {
    if (n === 1) return { item: { type: "function_call", namespace: "collaboration", name: "spawn_agent",
      call_id: "agent1", id: "agent1", arguments: JSON.stringify({
        task_name: "terra", message: "Count the birch planks.", fork_turns: "none", model: "gpt-6.1-terra" }) } };
    if (p.model === "gpt-6.1-terra") {
      if (dispatched) return "There are 16.";
      dispatched = true;
      return { name: "mc_play", arguments: plan };
    }
    return "Assigned.";
  }, undefined, profile);
  const messages: { text: string; kind: string; role?: string }[] = [];
  try {
    await upstream.runtime.withCodex!({ userId: 1, threadId: "bot" }, async rpc => {
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test" });
      const host: AgentHost = {
        handle, async usage() {}, async saved() {}, async status() { return {}; },
        async message(text, kind, details) { messages.push({ text, kind, role: details?.role }); },
      };
      const bot = new MinecraftAgents(async () => ({ rpc, provider: "openai" }), host);
      try {
        await bot.send("Count the birch planks.");
        await vi.waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ text: "There are 16.", kind: "agent" })), { timeout: 4000 });
        expect(messages).toContainEqual(expect.objectContaining({ text: "Count the birch planks.", kind: "agent", role: "system" }));
        expect(handle.mock.calls.map(([call]) => call)).toEqual([{ tool: "mc_play", args: plan }]);
        const worker = upstream.requests.filter(r => r.payload.model === "gpt-6.1-terra");
        expect(JSON.stringify(worker.at(-1)?.payload.input)).toContain("minecraft:birch_planks");
      } finally { await bot.close(); }
    });
  } finally { await upstream.close(); }
}, 12000);

function mockSession(readThread?: (id: string) => Promise<Params>, config = loadTestConfig()) {
  let turn = 0;
  const start = (threadId: string, id: string) => rpc.onNotification?.("turn/started", { threadId, turn: { id } });
  const end = (threadId: string, id: string, status = "completed") => rpc.onNotification?.("turn/completed", { threadId, turn: { id, status } });
  const request = vi.fn(async (method: string, p: Params): Promise<Params> => {
    if (method === "thread/read" && readThread) return readThread(String(p.threadId));
    if (method === "thread/start") return { thread: { id: "bot" }, model: config.CODEX_MODEL };
    if (method === "turn/start") {
      const id = "turn" + ++turn;
      start("bot", id);
      return { turn: { id } };
    }
    if (method === "turn/steer") return { turnId: p.expectedTurnId };
    if (method === "turn/interrupt") end(String(p.threadId), String(p.turnId), "interrupted");
    return {};
  });
  const rpc = { signal, request, close: async () => {} } as unknown as CodexRpc;
  const handle = vi.fn<AgentHost["handle"]>(async () => ({ done: true }));
  const idle = vi.fn(async (_window?: IdleWindow) => {});
  const message = vi.fn<AgentHost["message"]>(async () => {});
  const host: AgentHost = {
    handle, idle, message, async usage() {}, async status() { return {}; }, async saved() {},
    async media() { return [{ type: "image", url: "data:image/png;base64," + TEST_PNG.toString("base64") }]; },
  };
  const bot = new MinecraftAgents(async () => ({ rpc, provider: "openai-codex" }), host, undefined, config);
  const call = (threadId: string, turnId: string, tool: string, args: object) =>
    rpc.onRequest!("item/tool/call", { threadId, turnId, tool, arguments: args, callId: crypto.randomUUID() }, signal);
  return { bot, request, rpc, idle, message, handle, start, end, call, host };
}

it("commits a replacement context only after the first turn accepts its recap", async () => {
  const { bot, host, end } = mockSession();
  const saved = vi.spyOn(host, "saved");
  const status = vi.spyOn(host, "status");
  try {
    await expect(bot.send("Cancelled", [], async () => { throw new Error("Cancelled"); })).rejects.toThrow("Cancelled");
    expect(saved).not.toHaveBeenCalled();
    await bot.send("Continue", [], undefined, { request: "message-1" });
    expect(status).toHaveBeenLastCalledWith("message-1");
    expect(saved).toHaveBeenCalledExactlyOnceWith("bot");
    end("bot", "turn1");
  } finally { await bot.close(); }
});

it.each(["accepted", "failed"])("holds early board tools until the new context is saved (%s)", async outcome => {
  const { bot, host, handle, call, request, rpc, start, end } = mockSession();
  const saving = Promise.withResolvers<void>();
  const checkpoint = vi.spyOn(host, "saved").mockImplementation(() => saving.promise);
  const original = request.getMockImplementation()!;
  const early: Promise<unknown>[] = [];
  request.mockImplementation(async (method, params) => {
    const result = await original(method, params);
    if (method === "turn/start") {
      // The reader has seen turn/started but hasn't resumed onStarted yet.
      early.push(call("bot", "turn1", "mc_status", {}));
      early.push(call("bot", "turn1", "mc_task", { id: "stock", title: "Check stock", state: "running" }));
      rpc.onNotification!("thread/started", { thread: { id: "worker", parentThreadId: "bot", model: "gpt-6.1-terra" } });
      start("worker", "check");
      early.push(call("worker", "check", "mc_status", {}));
    }
    return result;
  });
  try {
    const sent = bot.send("Continue");
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    expect(handle).not.toHaveBeenCalled();
    if (outcome === "accepted") saving.resolve();
    else saving.reject(new Error("Save failed"));
    await sent;
    const success = outcome === "accepted";
    expect(await Promise.all(early)).toMatchObject([{ success }, { success }, { success }]);
    expect(handle).toHaveBeenCalledTimes(success ? 3 : 0);
    end("worker", "check");
    if (success) end("bot", "turn1");
  } finally { saving.resolve(); await bot.close(); }
});

it("keeps Stop all out of Astra’s player controls", async () => {
  const { bot, call, end, handle } = mockSession();
  try {
    await bot.send("Stop all work");
    expect(await call("bot", "turn1", "mc_control", { action: "stop-all" })).toMatchObject({ success: false });
    expect(handle).not.toHaveBeenCalled();
    end("bot", "turn1");
  } finally { await bot.close(); }
});

it("validates the entire Terra script and suggests a drop check only when the script omits a scan", async () => {
  const { bot, rpc, call, handle, start, end, request } = mockSession();
  try {
    await bot.send("Collect cobblestone and build");
    const turn = request.mock.calls.find(([name]) => name === "turn/start")?.[1];
    expect(turn?.additionalContext).toMatchObject({ gameplayPolicy: { value: expect.stringContaining("collect task drops") } });
    rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "subAgentActivity", kind: "started", agentThreadId: "worker", model: "gpt-6.1-terra",
    } });
    start("worker", "build");
    const play = async (script: string) => {
      const result = await call("worker", "build", "mc_play", { task: "house", generation: 1, script }) as
        { success: boolean; contentItems: { text: string }[] };
      return { success: result.success, data: JSON.parse(result.contentItems[0].text) };
    };
    const task = { task: "house", generation: 1 };
    for (const invalid of ["chat hello", "quit", "script secret", "#goto 1 2 3", "boat stop", "boats list", "elytra 7 75 3 --dig"]) {
      expect(await play("break 1 64 3\n" + invalid)).toMatchObject({ success: false, data: { error: expect.stringContaining("Line 2") } });
    }
    expect(await call("worker", "build", "mc_play", { ...task, op: "mine" })).toMatchObject({ success: false });
    expect(handle).not.toHaveBeenCalled();
    const scansFirst = ["break 1 64 3", "attack 17", "hunt 17", "collect 4"].map(action => "entities 4\n" + action + "\ninventory");
    for (const script of scansFirst) {
      handle.mockResolvedValueOnce({ completed: 3, results: [{ entities: [] }, { ok: true }, { selected: 1 }] });
      expect(await play(script)).toMatchObject({ success: true, data: { completed: 3, dropCheck: expect.stringContaining("entities") } });
    }
    const script = "break 2 64 3\ncollect 3\ninventory\nentities 4";
    const response = { completed: 4, results: [{ ok: true }, { ok: true }, { selected: 1 }, { entities: [] }] };
    handle.mockResolvedValueOnce(response);
    expect(await play(script)).toEqual({ success: true, data: response });
    const travel = "boat 42 -3 8 -10 3\ngoto -9 64 3\nelytra 50 75 -24\ninventory";
    const arrived = { completed: 4, results: [
      { ok: true, via: "horizon" }, { ok: true, via: "baritone" }, { ok: true, via: "baritone" }, { selected: 1 },
    ] };
    handle.mockResolvedValueOnce(arrived);
    expect(await play(travel)).toEqual({ success: true, data: arrived });
    const give = "break 1 64 3\nselect 1\ndrop\ninventory";
    handle.mockResolvedValueOnce(response);
    expect(await play(give)).toEqual({ success: true, data: response });
    const scripts = [...scansFirst, script, travel, give];
    expect(handle.mock.calls.map(([call]) => call)).toEqual(scripts.map(script => ({ tool: "mc_play", args: { ...task, script } })));
    const calls = bot.terraLive?.draft.toolActivity?.calls;
    expect(calls?.map(c => JSON.parse(c.args!.text))).toEqual(scripts.map(script => ({ commands: script.split("\n").length })));
    end("worker", "build");
    end("bot", "turn1");
  } finally { await bot.close(); }
});

it("posts an owner question only once and accepts a correction before the turn ends", async () => {
  const { bot, rpc, call, end, message } = mockSession();
  try {
    await bot.send("Build a house");
    const ask = (turn: string) => call("bot", turn, "mc_ask", { task: "house", title: "Which material?", choices: [] });
    const emit = (turnId: string, text: string) => rpc.onNotification!("item/completed", { threadId: "bot", turnId,
      item: { type: "agentMessage", id: crypto.randomUUID(), text, phase: "final_answer" } });
    expect(await ask("turn1")).toMatchObject({ success: true });
    emit("turn1", "Do you want me to use stone or oak?");
    expect(bot.live?.draft.text).toBe("");
    end("bot", "turn1");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    expect(message).not.toHaveBeenCalled();

    await bot.send("Also build a shed");
    await ask("turn2");
    await bot.send("Use oak");
    emit("turn2", "I'll use oak.");
    end("bot", "turn2");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    expect(message).toHaveBeenCalledExactlyOnceWith("I'll use oak.", "bot", expect.anything());
  } finally { await bot.close(); }
});

it("shows ordinary game obstacles neutrally but returns failures to Terra and flags uncertain writes", async () => {
  const { bot, rpc, call, handle, start, end, message } = mockSession();
  try {
    await bot.send("Build a door");
    rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "subAgentActivity", kind: "started", agentThreadId: "worker", model: "gpt-6.1-terra",
    } });
    start("worker", "build");
    const play = (travel = "goto 8 64 12") => call("worker", "build", "mc_play", {
      task: "house", generation: 1, script: travel + "\nplace 9 64 12 --item minecraft:oak_door\nblock 9 64 12",
    });
    const reason = "no visible face to place minecraft:oak_door";
    const partial = { completed: 1, failedLine: 2, error: reason, results: [
      { ok: true, via: "baritone", position: [8, 64, 12] }, { error: reason, line: 2 },
    ] };
    handle.mockResolvedValueOnce(partial);
    expect(await play()).toMatchObject({ success: false, contentItems: [{ type: "inputText", text: JSON.stringify(partial) }] });
    expect(handle).toHaveBeenCalledOnce();
    expect(bot.terraLive?.draft.toolActivity?.calls[0]).toMatchObject({
      status: "blocked", result: { text: expect.stringContaining(reason) },
    });
    for (const [travel, status] of [
      ["goto 8 64 12", "Baritone goto unreachable"],
      ["elytra 8 64 12", "Baritone elytra timed out"],
      ["boat 17 8 12", "Horizon boat unreachable"],
    ]) {
      const error = status + ". Check state before continuing.";
      const blocked = { completed: 0, failedLine: 1, error, results: [{ line: 1, error }] };
      handle.mockResolvedValueOnce(blocked);
      expect(await play(travel)).toMatchObject({ success: false, contentItems: [{ text: JSON.stringify(blocked) }] });
      expect(bot.terraLive?.draft.toolActivity?.calls.at(-1)).toMatchObject({ status: "blocked", result: { text: expect.stringContaining(error) } });
    }
    handle.mockRejectedValueOnce(new WebHttpError(409, "Placement unconfirmed. Inspect before retrying."));
    expect(await play()).toMatchObject({ success: false });
    handle.mockRejectedValueOnce(new Error("private transport details"));
    expect(await play()).toMatchObject({ success: false });
    expect(await play()).toMatchObject({ success: true });
    end("worker", "build");
    end("bot", "turn1");
    await vi.waitFor(() => expect(message).toHaveBeenCalled());
    const activity = message.mock.calls.find(([, kind]) => kind === "agent")?.[2]?.toolActivity;
    expect(activity?.calls.map(c => c.status)).toEqual(["blocked", "blocked", "blocked", "blocked", "error", "error", "succeeded"]);
    expect(JSON.stringify(activity)).not.toContain("private transport details");
  } finally { await bot.close(); }
});

it("omits opaque assignments and never copies internal child inputs or task titles", async () => {
  const { bot, rpc, start, end, message } = mockSession();
  try {
    await bot.send("Count the building supplies.");
    const opaque = "gAAAA" + "x".repeat(311);
    rpc.onNotification!("rawResponseItem/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "function_call", namespace: "collaboration", name: "spawn_agent", call_id: "call",
      arguments: JSON.stringify({ message: opaque }),
    } });
    rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "subAgentActivity", kind: "started", id: "call", agentThreadId: "worker", model: "gpt-6.1-terra",
    } });
    start("worker", "count");
    rpc.onNotification!("item/completed", { threadId: "worker", turnId: "count", item: {
      type: "userMessage", content: [{ type: "text", text: "Internal agent prompt " + opaque }],
    } });
    end("worker", "count");
    end("bot", "turn1");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    expect(message.mock.calls.some(([, , details]) => details?.role === "user")).toBe(false);
    expect(message.mock.calls.filter(([, kind]) => kind === "agent")).toEqual([]);
  } finally { await bot.close(); }
});

it("does not turn an agent notification that wakes the controller into an owner message", async () => {
  const { bot, rpc, start, end, message } = mockSession();
  try {
    await bot.send("Check storage");
    end("bot", "turn1");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    message.mockClear();
    start("bot", "wake");
    const emit = (item: Params) => rpc.onNotification!("item/completed", { threadId: "bot", turnId: "wake", item });
    emit({ type: "userMessage", content: [{ type: "text", text: "Internal stock count" }] });
    emit({ type: "agentMessage", phase: "final_answer", text: "Stock confirmed." });
    end("bot", "wake");
    await vi.waitFor(() => expect(message).toHaveBeenCalledOnce());
    expect(message).toHaveBeenCalledWith("Stock confirmed.", "bot", expect.anything());
  } finally { await bot.close(); }
});

it("checks a cold Terra follow-up once before replaying its first turn and tool call in order", async () => {
  const metadata = Promise.withResolvers<Params>();
  const { bot, rpc, request, start, end, message, handle, call } = mockSession(() => metadata.promise);
  try {
    await bot.send("Recover my gear");
    const follow = (turn: string) => {
      rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
        type: "subAgentActivity", kind: "interacted", agentThreadId: "worker", model: null,
      } });
      start("worker", turn);
      return call("worker", turn, "mc_play", { task: "recover", generation: 4, script: "state\ninventory" });
    };
    const first = follow("one");
    expect(handle).not.toHaveBeenCalled();
    metadata.resolve({ thread: { id: "worker", model: "gpt-6.1-terra", parentThreadId: "bot" } });
    expect(await first).toMatchObject({ success: true });
    end("worker", "one");
    expect(await follow("two")).toMatchObject({ success: true });
    end("worker", "two");
    end("bot", "turn1");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    expect(message.mock.calls.some(([, , details]) => details?.role === "user")).toBe(false);
    expect(handle).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.filter(([name]) => name === "thread/read").map(([, p]) => p))
      .toEqual([{ threadId: "worker", includeTurns: false }]);
    expect(request.mock.calls.some(([name]) => name === "turn/interrupt")).toBe(false);
  } finally { await bot.close(); }
});

it.each(["wrong parent", "wrong id", "wrong model", "missing", "stopped"])(
  "withholds tools from a restored child with %s", async reason => {
    const metadata = Promise.withResolvers<Params>();
    const { bot, rpc, handle, start, call, request } = mockSession(() => metadata.promise);
    try {
      await bot.send("Recover my gear");
      rpc.onNotification!("item/completed", { threadId: "bot", item: {
        type: "subAgentActivity", kind: "interacted", agentThreadId: "worker",
      } });
      start("worker", "resume");
      const attempt = call("worker", "resume", "mc_play", { task: "recover", generation: 4, script: "state\ninventory" });
      if (reason === "stopped") {
        await bot.stop();
        expect(request.mock.calls.filter(([method]) => method === "turn/interrupt").map(([, p]) => p))
          .toContainEqual({ threadId: "worker", turnId: "resume" });
      }
      if (reason === "missing") metadata.reject(new Error("No such thread"));
      else metadata.resolve({ thread: {
        id: reason === "wrong id" ? "different" : "worker",
        parentThreadId: reason === "wrong parent" ? "other" : "bot",
        model: reason === "wrong model" ? "other" : "gpt-6.1-terra",
      } });
      expect(await attempt).toMatchObject({ success: false });
      expect(handle).not.toHaveBeenCalled();
    } finally { await bot.close(); }
  },
);

it("gives the active Terra turn exclusive control and revokes both turns on Stop", async () => {
  const { rpc, start, bot, call, request, handle } = mockSession();
  await bot.send("Find my chest");
  const play = { task: "find", generation: 1, script: "state\nfind-block minecraft:chest 16" };
  const spawn = (id: string, model: string) => {
    rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "subAgentActivity", kind: "started", agentThreadId: id, model,
    } });
    start(id, "worker-turn");
  };
  try {
    spawn("wrong", "other");
    spawn("first", "gpt-6.1-terra");
    spawn("second", "gpt-6.1-terra");
    for (const [id, turn] of [["bot", "turn1"], ["wrong", "worker-turn"], ["first", "old"], ["second", "worker-turn"]]) {
      expect(await call(id, turn, "mc_play", play)).toMatchObject({ success: false });
    }
    expect(await call("first", "worker-turn", "mc_chat", { channel: "public", text: "Hi" })).toMatchObject({ success: false });
    expect(await call("first", "worker-turn", "mc_control", { action: "connect" })).toMatchObject({ success: false });
    expect(await call("first", "worker-turn", "prepare_response", { text: "reply" })).toMatchObject({ success: false });
    expect(await call("first", "worker-turn", "mc_play", play)).toMatchObject({ success: true });
    await bot.stop();
    expect(request.mock.calls.filter(([name]) => name === "turn/interrupt").map(([, params]) => params.threadId).sort())
      .toEqual(["bot", "first", "second", "wrong"]);
    expect(await call("first", "worker-turn", "mc_play", play)).toMatchObject({ success: false });
    expect(handle).toHaveBeenCalledOnce();
  } finally { await bot.close(); }
});

it("drops failed agent drafts and interrupted background reports with staged files", async () => {
  const { bot, rpc, end, start, handle, message, call } = mockSession();
  try {
    await bot.send("Build");
    rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "subAgentActivity", kind: "started", agentThreadId: "worker", model: "gpt-6.1-terra",
    } });
    end("bot", "turn1");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    message.mockClear();
    start("worker", "build");
    rpc.onNotification!("item/agentMessage/delta", { threadId: "worker", turnId: "build", delta: "partial" });
    end("worker", "build", "failed");
    start("bot", "report");
    handle.mockResolvedValueOnce({ id: crypto.randomUUID(), name: "draft.csv", size: 6 });
    expect(await call("bot", "report", "create_file", { name: "draft.csv", text: "oak,16" })).toMatchObject({ success: true });
    rpc.onNotification!("item/agentMessage/delta", { threadId: "bot", turnId: "report", delta: "partial" });
    end("bot", "report", "interrupted");
  } finally { await bot.close(); }
  expect(message).not.toHaveBeenCalled();
});

it("discards the earlier draft and staged attachments after an accepted correction", async () => {
  const { bot, rpc, end, handle, message, call } = mockSession();
  try {
    await bot.send("Write a report");
    handle.mockResolvedValueOnce({ id: crypto.randomUUID(), name: "draft.csv", size: 6 });
    expect(await call("bot", "turn1", "create_file", { name: "draft.csv", text: "oak,16" })).toMatchObject({ success: true });
    const emit = (text: string) => rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1",
      item: { type: "agentMessage", id: crypto.randomUUID(), text, phase: "final_answer" } });
    emit("See my attached CSV.");
    expect(bot.live?.draft.text).toContain("CSV");
    await bot.send("Actually just tell me the count");
    expect(bot.live?.draft.text).toBe("");
    emit("There are 16.");
    end("bot", "turn1");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    expect(message.mock.calls[0]?.[0]).toBe("There are 16.");
    expect(message.mock.calls[0]?.[2]?.files).toBeUndefined();
  } finally { await bot.close(); }
});

it("steers a native image into a running reply and transfers an explicitly rejected correction to the next turn", async () => {
  const { request, bot, end } = mockSession();
  try {
    await bot.send("build a warehouse");
    await bot.send("use this design", [{ id: crypto.randomUUID(), size: TEST_PNG.length, name: "place.png" }]);
    expect(request.mock.calls.at(-1)?.slice(0, 2)).toMatchObject(["turn/steer", { expectedTurnId: "turn1",
      input: [{ type: "text", text: "use this design" }, { type: "image", url: expect.stringContaining("data:image/png") }] }]);
    request.mockImplementationOnce(async () => {
      end("bot", "turn1");
      throw new RpcError("turn/steer", -32600);
    });
    await bot.send("one last thing");
    expect(request.mock.calls.filter(([name]) => name === "turn/start")).toHaveLength(2);
    expect(request.mock.calls.at(-1)?.slice(0, 2)).toMatchObject(["turn/start", { input: [{ text: "one last thing" }] }]);
    request.mockRejectedValueOnce(new Error("Unknown delivery"));
    await expect(bot.send("ambiguous correction")).rejects.toThrow("Unknown delivery");
    expect(request.mock.calls.filter(([name]) => name === "turn/start")).toHaveLength(2);
  } finally { await bot.close(); }
});

const defaults = loadTestConfig();
const minTokens = defaults.CODEX_IDLE_COMPACTION_MIN_TOKENS;
it.each([
  [minTokens - 1, 50, false, defaults],
  [minTokens, 0, false, defaults],
  [minTokens, 50, true, defaults],
  [78, 50, true, loadTestConfig({ CODEX_IDLE_COMPACTION_MIN_TOKENS: 78, CODEX_PROMPT_CACHE_TTL_MS: 600_000 })],
] as const)(
  "uses the regular idle-compaction gate (%i tokens, %i cached)", async (totalTokens, cachedInputTokens, expected, config) => {
    const { rpc, bot, end, idle } = mockSession(undefined, config);
    try {
      const started = Date.now();
      await bot.send("status");
      rpc.onNotification!("thread/tokenUsage/updated", {
        threadId: "bot", turnId: "turn1", tokenUsage: {
          total: { totalTokens: totalTokens + 5000 }, last: { totalTokens, cachedInputTokens, inputTokens: totalTokens - 8, outputTokens: 8 },
        },
      });
      end("bot", "turn1");
      await vi.waitFor(() => expect(bot.busy).toBe(false));
      expect(idle).toHaveBeenCalledTimes(expected ? 1 : 0);
      if (expected) expect(idle.mock.calls[0]![0]!.expiresAt).toBeGreaterThanOrEqual(started + config.CODEX_PROMPT_CACHE_TTL_MS);
    } finally { await bot.close(); }
  });

it("compacts Astra and Terra mid-turn in the pinned CLI and continues gameplay without duplicating a write", async () => {
  const compacted: string[] = [];
  const writes: string[] = [];
  let controller = 0, worker = 0;
  const upstream = await localCodex((p, n, url) => {
    if (n > 15) return { status: 400 };
    const model = String(p.model);
    const last = (p.input as Params[] | undefined)?.at(-1);
    if (url.endsWith("/compact") || last?.type === "compaction_trigger") {
      compacted.push(model);
      return { item: { type: "compaction", id: "cmp_" + n, encrypted_content: "cmp_checkpoint_" + model } };
    }
    if (model === "gpt-6.1-terra") {
      worker++;
      if (worker <= 2) return { name: "mc_play", arguments: { task: "stock", generation: 2,
        script: worker === 1 ? "place 1 65 3 --item dirt" : "block 1 65 3" }, inputTokens: worker === 1 ? 111_000 : 25_000 };
      return "Verified.";
    }
    controller++;
    if (controller === 1) return { name: "mc_status", arguments: {}, inputTokens: 110_000 };
    if (controller === 2) return { item: { type: "function_call", namespace: "collaboration", name: "spawn_agent",
      call_id: "job1", id: "job1", arguments: JSON.stringify({ task_name: "terra_stock", message: "Place dirt and verify.",
        fork_turns: "none", model: "gpt-6.1-terra" }) } };
    return "Assigned.";
  }, undefined, profile);
  try {
    await upstream.runtime.withCodex!({ userId: 1, threadId: "bot" }, async rpc => {
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test" });
      expect((await rpc.request("config/read")).config).toMatchObject({ model_auto_compact_token_limit: 96_000 });
      const bot = new MinecraftAgents(async () => ({ rpc, provider: "openai" }), {
        async handle(call) {
          if (call.tool === "mc_play") writes.push(String(call.args.script));
          return { completed: 1 };
        },
        async usage() {}, async saved() {}, async message() {}, async status() { return {}; },
      });
      try {
        await bot.send("Place dirt and verify.");
        await vi.waitFor(() => expect(worker).toBe(3), { timeout: 8000 });
        expect(compacted).toEqual(["gpt-6.3-astra", "gpt-6.1-terra"]);
        expect(writes).toEqual(["place 1 65 3 --item dirt", "block 1 65 3"]);
      } finally { await bot.close(); }
    });
  } finally { await upstream.close(); }
}, 16000);

it("shares one computer and hands control back to Astra when Terra finishes", async () => {
  const { bot, rpc, call, handle, start, end } = mockSession();
  try {
    await bot.send("Plan an arch");
    rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "subAgentActivity", kind: "started", agentThreadId: "worker", model: "gpt-6.1-terra",
    } });
    start("worker", "build");
    for (const [id, turn] of [["bot", "turn1"], ["worker", "build"]]) {
      expect(await call(id, turn, "mc_skill", { topic: "building" })).toMatchObject({ success: true });
      expect(await call(id, turn, "mc_workspace", { command: "ls tasks/" })).toMatchObject({ success: true });
      expect(await call(id, turn, "mc_workspace", { exportPath: "../private" })).toMatchObject({ success: false });
    }
    expect(await call("bot", "turn1", "mc_play", { task: "arch", generation: 1, script: "state" })).toMatchObject({ success: false });
    expect(handle.mock.calls.map(([call]) => call.tool)).toEqual(["mc_skill", "mc_workspace", "mc_skill", "mc_workspace"]);
    end("worker", "build");
    const args = { task: "arch", generation: 1, script: { python: 'print(play("state"))' } };
    expect(await call("bot", "turn1", "mc_play", args)).toMatchObject({ success: true });
    expect(handle.mock.calls.at(-1)?.[0]).toEqual({ tool: "mc_play", args, actor: "Astra" });
    expect(JSON.stringify(bot.live)).not.toContain("print(play");
    end("bot", "turn1");
  } finally { await bot.close(); }
});

it("keeps Astra while a fresh native Terra receives only its own assignment after the board empties", async () => {
  const prompts: string[] = [], controllers: string[] = [];
  let job = 0, assigned = 0;
  const upstream = await localCodex((p, n) => {
    if (n > 15) return { status: 400 };
    if (p.model === "gpt-6.1-terra") {
      prompts.push(JSON.stringify(p.input));
      return "Finished the assignment.";
    }
    if (assigned === job) return "Assigned.";
    assigned = job;
    const id = "job_" + job;
    return { item: { type: "function_call", namespace: "collaboration", name: "spawn_agent", call_id: id, id,
      arguments: JSON.stringify({ task_name: "terra_" + job, message: "work-marker-" + job,
        fork_turns: "none", model: "gpt-6.1-terra" }) } };
  }, undefined, profile);
  try {
    await upstream.runtime.withCodex!({ userId: 1, threadId: "bot" }, async rpc => {
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test" });
      const bot = new MinecraftAgents(async () => ({ rpc, provider: "openai" }), {
        async handle() { throw new Error("Unexpected action"); }, async usage() {}, async message() {},
        async saved(id) { controllers.push(id); }, async status() { return {}; },
      });
      try {
        for (job = 1; job <= 2; job++) {
          await bot.send("controller-marker-" + job);
          await vi.waitFor(() => {
            expect(prompts).toHaveLength(job);
            expect(bot.busy).toBe(false);
          }, { timeout: 6000 });
        }
        expect(controllers).toHaveLength(1);
        expect(prompts[0]).toContain("work-marker-1");
        expect(prompts[1]).toContain("work-marker-2");
        expect(prompts[1]).not.toMatch(/work-marker-1|controller-marker-/);
      } finally { await bot.close(); }
    });
  } finally { await upstream.close(); }
}, 16000);

it("limits scheduling to the controller and prevents self-renewal by a scheduled check", async () => {
  const { bot, rpc, call, start, end, handle } = mockSession();
  const request = { action: "create", title: "Check", prompt: "Check stock", nextRunAt: Date.now() + 60_000, intervalMinutes: 15 };
  try {
    const id = crypto.randomUUID();
    await bot.send("Check storage", [], undefined, { request: "scheduled-" + id + "-" + Date.now(), scheduleId: id });
    expect(await call("bot", "turn1", "schedule_chat", { request })).toMatchObject({ success: false });
    expect(await call("bot", "turn1", "schedule_chat", { request: {
      action: "update", id: crypto.randomUUID(), patch: { enabled: true },
    } })).toMatchObject({ success: false });
    rpc.onNotification!("item/completed", { threadId: "bot", turnId: "turn1", item: {
      type: "subAgentActivity", kind: "started", agentThreadId: "worker", model: "gpt-6.1-terra",
    } });
    start("worker", "check");
    expect(await call("worker", "check", "schedule_chat", { request })).toMatchObject({ success: false });
    end("worker", "check");
    expect(handle).not.toHaveBeenCalled();
    expect(await call("bot", "turn1", "schedule_chat", { request: { action: "list" } })).toMatchObject({ success: true });
    expect(await call("bot", "turn1", "schedule_chat", { request: { action: "delete", id: crypto.randomUUID() } })).toMatchObject({ success: false });
    expect(await call("bot", "turn1", "schedule_chat", { request: { action: "update", id, patch: { enabled: false } } })).toMatchObject({ success: true });
    end("bot", "turn1");
    await bot.send("Repeat every 15 minutes", [], undefined, { request: "message-1", ownerText: true });
    expect(await call("bot", "turn2", "schedule_chat", { request })).toMatchObject({ success: true });
    end("bot", "turn2");
  } finally { await bot.close(); }
});

function scheduleInputId(context: unknown) {
  return JSON.stringify(context)?.match(/inputId ([a-f0-9-]{36})/)?.[1];
}

it("passes the scheduling ID to the corrected model request through the pinned CLI", async () => {
  const release = Promise.withResolvers<void>();
  const request = { action: "create", title: "Stock", prompt: "Check stock", nextRunAt: Date.now() + 60_000, intervalMinutes: 15 };
  const upstream = await localCodex(async (payload, n) => {
    if (n === 1) {
      await release.promise;
      return { name: "schedule_chat", arguments: { request } };
    }
    if (n === 2) return { name: "schedule_chat", arguments: { request, inputId: scheduleInputId(payload.input) } };
    return "Scheduled.";
  }, undefined, profile);
  const handle = vi.fn<AgentHost["handle"]>(async () => ({ done: true }));
  try {
    await upstream.runtime.withCodex!({ userId: 1, threadId: "bot" }, async rpc => {
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test" });
      const bot = new MinecraftAgents(async () => ({ rpc, provider: "openai" }), {
        handle, async usage() {}, async saved() {}, async status() { return {}; }, async message() {},
      });
      try {
        await bot.send("Internal check");
        await vi.waitFor(() => expect(upstream.requests).toHaveLength(1), { timeout: 4000 });
        await bot.send("Check stock every 15 minutes", [], undefined, { request: "message-1", ownerText: true });
        release.resolve();
        await vi.waitFor(() => expect(bot.busy).toBe(false), { timeout: 4000 });
        expect(upstream.methods).toContain("turn/steer");
        expect(scheduleInputId(upstream.requests[0].payload.input)).toBeUndefined();
        expect(handle).toHaveBeenCalledExactlyOnceWith({
          tool: "schedule_chat", args: { request, inputId: expect.any(String) },
        }, expect.any(AbortSignal));
      } finally { release.resolve(); await bot.close(); }
    });
  } finally { await upstream.close(); }
}, 12000);

it.each(["active", "report"])("only accepts schedule calls from the correction even when they arrive in one read (%s)", async mode => {
  const { bot, call, start, end, handle, request } = mockSession();
  const update = { action: "create", title: "Stock", prompt: "Check stock", nextRunAt: Date.now() + 60_000, intervalMinutes: 15 };
  const turn = mode === "report" ? "report" : "turn1";
  const create = (inputId?: string) => call("bot", turn, "schedule_chat", { request: update, inputId });
  try {
    await bot.send("Internal check");
    if (mode === "report") {
      end("bot", "turn1");
      await vi.waitFor(() => expect(bot.busy).toBe(false));
      start("bot", turn);
    }
    for (const source of ["owner", "game", "failed"]) {
      const response = Promise.withResolvers<Params>();
      const pending = Promise.withResolvers<void>();
      request.mockImplementationOnce(() => { pending.resolve(); return response.promise; });
      const sent = bot.send("Check stock", [], undefined, source === "game" ? undefined : { request: "message-1", ownerText: true });
      await pending.promise;
      const inputId = scheduleInputId(request.mock.calls.at(-1)?.[1].additionalContext);
      expect(!!inputId).toBe(source !== "game");
      const earlier = create();
      if (source === "failed") response.reject(new Error("Unknown delivery"));
      else response.resolve({ turnId: turn });
      const result = create(inputId);
      if (source === "failed") await expect(sent).rejects.toThrow("Unknown delivery");
      else await sent;
      expect(await earlier).toMatchObject({ success: false });
      expect(await result).toMatchObject({ success: source === "owner" });
      expect(await create()).toMatchObject({ success: false });
    }
    expect(handle).toHaveBeenCalledOnce();
    end("bot", turn);
  } finally { await bot.close(); }
});

it("keeps scheduling authority on the specific owner input across steering and Terra reports", async () => {
  const { bot, call, start, end, handle, request: rpc } = mockSession();
  const currentId = () => scheduleInputId(rpc.mock.calls.at(-1)?.[1].additionalContext);
  const request = { action: "create", title: "Check", prompt: "Check stock", nextRunAt: Date.now() + 60_000, intervalMinutes: 1 };
  const create = (turn: string, inputId?: string) => call("bot", turn, "schedule_chat", { request, inputId });
  try {
    await bot.send("Internal status check");
    expect(await create("turn1")).toMatchObject({ success: false });
    await bot.send("Repeat every minute", [], undefined, { request: "message-1", ownerText: true });
    const first = currentId();
    expect(await create("turn1", first)).toMatchObject({ success: true });
    await bot.send("Check other stock", [], undefined, { request: "message-1b", ownerText: true });
    expect(currentId()).not.toBe(first);
    expect(await create("turn1", first)).toMatchObject({ success: false });
    await bot.send("Owner whisper relayed by the server");
    expect(await create("turn1")).toMatchObject({ success: false });
    end("bot", "turn1");
    await bot.send("Attachment metadata", [], undefined, { request: "message-2", ownerText: false });
    expect(await create("turn2")).toMatchObject({ success: false });
    end("bot", "turn2");
    await vi.waitFor(() => expect(bot.busy).toBe(false));
    start("bot", "report");
    expect(await create("report")).toMatchObject({ success: false });
    await bot.send("Schedule stock checks", [], undefined, { request: "message-3", ownerText: true });
    expect(await create("report", currentId())).toMatchObject({ success: true });
    expect(handle).toHaveBeenCalledTimes(2);
    end("bot", "report");
  } finally { await bot.close(); }
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { codexChatDefaults } from "../../src/config.js";
import { terra, MinecraftAgents } from "../../src/minecraft/agents.js";
import { MinecraftStore } from "../../src/minecraft/store.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import type { CodexRpc } from "../../src/codex/rpc.js";
import { usageEstimate } from "../../src/web/types.js";
import { UsageRepository } from "../../src/web/usage.js";
import { UsagePricing } from "../../src/web/usage-pricing.js";
import { MODAL_REQUESTS } from "../../src/modal/resources.js";

const mainModel = codexChatDefaults.CODEX_MODEL;
const day = 86_400_000;
const midnight = Date.UTC(2026, 11, 11);
const now = midnight + 60_000;
const rates = { input_cost_per_token: 0.001, output_cost_per_token: 0.002, cache_read_input_token_cost: 0.0001,
  cache_creation_input_token_cost: 0.00125 };
const pricing = new UsagePricing(async () => Response.json({ [mainModel]: rates, [terra]: rates }));
const config = loadTestConfig();
const deploy = { appName: config.MODAL_APP_NAME, deploymentId: config.SANDBOX_DEPLOYMENT_ID };
const hourly = 3600 * (MODAL_REQUESTS.cpu * 0.00003942 + MODAL_REQUESTS.memoryMiB / 1024 * 0.00000667);
let root: string, store: MinecraftStore, app: AppDatabase, game: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "game-meter-"));
  store = new MinecraftStore(root, 1000);
  app = createDatabase(config);
  await app.initialize();
  const repos = createRepos(app.db, app.search);
  for (const id of [1, 2, 99]) await repos.users.ensure({ tgId: id, firstName: "User " + id });
  await store.link(1, { name: "secret-player", uuid: "a".repeat(32) }, "credential");
  await store.confirm(1, "a".repeat(32), { address: "private.test", version: "26.4.1", protocol: 779, motd: "private" });
  game = (await store.summary(1))!.id;
});
afterEach(async () => {
  await store.close();
  await app.destroy();
  await rm(root, { recursive: true, force: true });
});

it("meters native parent, player and short social replies once, including final updates after interruption", async () => {
  const rpc = { signal: new AbortController().signal, close: async () => {},
    request: vi.fn(async (method: string, p: Record<string, unknown>) => {
      if (method === "thread/start") return { thread: { id: p.ephemeral ? "reply" : "manager" }, model: p.ephemeral ? terra : mainModel };
      if (method === "turn/start" && p.threadId === "reply") {
        start("reply");
        emit("item/completed", { threadId: "reply", item: { type: "agentMessage", text: "hello" } });
        update("reply", 110);
        emit("turn/completed", { threadId: "reply", turn: { id: "turn", status: "completed" } });
      }
      if (method === "turn/start") return { turn: { id: "turn" } };
      if (method === "turn/interrupt") emit("turn/completed", { threadId: p.threadId, turn: { id: p.turnId, status: "interrupted" } });
      return {};
    }) } as unknown as CodexRpc;
  const emit = (method: string, params: Record<string, unknown>) => rpc.onNotification?.(method, params);
  const start = (threadId: string) => emit("turn/started", { threadId, turn: { id: "turn" } });
  const update = (threadId: string, totalTokens: number) => emit("thread/tokenUsage/updated", {
    threadId, turnId: "turn", tokenUsage: { total: { totalTokens }, last: {
      inputTokens: 100, cachedInputTokens: 30, cacheWriteInputTokens: 10, outputTokens: 10, reasoningOutputTokens: 3, totalTokens: 110,
    } },
  });
  const agent = new MinecraftAgents(async () => ({ rpc, provider: "openai-codex" }), {
    async handle() {}, async saved() {}, async message() {}, async status() { return {}; },
    usage: entry => store.recordUsage(1, { ...entry, at: now }),
  });
  await agent.send("Check my chest");
  start("manager");
  update("manager", 5000);
  update("manager", 5000);
  update("manager", 5110);
  emit("thread/started", { thread: { id: "child", parentThreadId: "manager", model: terra } });
  start("child");
  update("child", 110);
  update("outsider", 110);
  expect(await agent.reply("Hello!")).toBe("hello");
  await agent.stop();
  update("child", 220);
  await agent.close();
  await store.close();
  store = new MinecraftStore(root, 1000);
  const report = await new UsageRepository(app.db, 99, pricing, undefined, store).report({ days: 7 }, now);
  expect(report.totals).toMatchObject({ recordedTurns: 3, missingUsageTurns: 0, inputTokens: 300,
    outputTokens: 50, cacheReadTokens: 150, cacheWriteTokens: 50, reasoningTokens: 15, totalTokens: 550 });
  expect(report.totals.estimatedCostUsd).toBeCloseTo(5 * (0.060 + 0.020 + 0.003 + 0.0125));
  expect(report.models.map(m => [m.model, m.totalTokens])).toEqual([[terra, 330], [mainModel, 220]]);
  expect(report.users?.[0]?.topModel).toMatchObject({ model: terra, fastMode: false });
  expect(report.users?.[0]?.minecraft).toMatchObject({ sessions: 0, totalTokens: 550 });
  expect(report.users?.[1]?.minecraft).toBeUndefined();
  expect(JSON.stringify(report)).not.toMatch(/secret-player|credential|private.test|hello|manager|child/);
});

it("splits one reattached session at midnight, uses actual player costs once and keeps normal chat costs separate", async () => {
  const repos = createRepos(app.db, app.search);
  await repos.modalWorkspaces.bindVolume(await repos.modalWorkspaces.reserveVolume(deploy.deploymentId, 1, deploy.appName), "vo-normal");
  const chat = await repos.threads.create({ userId: 1, title: "Regular", topicId: null });
  await store.change(1, ({ state }) => Object.assign(state, { session: "player", player: "online", started: midnight - 3600_000 }));
  await store.change(1, ({ state }) => { state.player = "recovering"; });
  await store.change(1, ({ state }) => { state.player = "online"; });
  const costs = { ...deploy, load: async (days: number[]) => new Map(days.map(d => [d,
    new Map(d === midnight ? [["mc-" + game, 0.12], ["vo-normal", 0.08], ["mc-unrelated", 50]] : [])])) };
  const repo = new UsageRepository(app.db, 99, pricing, costs, store);
  const report = await repo.report({ days: 2 }, now);
  expect(report.threads[0]).toMatchObject({ id: game, title: "Minecraft", minecraft: { sessions: 1, activeMs: 3660_000 } });
  expect(report.daily[0]?.modalCost?.usd).toBeCloseTo(hourly, 10);
  expect(report.daily[1]?.modalCost).toEqual({ usd: 0.20, basis: "reported" });
  expect(report.users?.[0]?.minecraft?.modalCost?.usd).toBeCloseTo(hourly + 0.12, 10);
  expect(usageEstimate(report.users![0]!).usd).toBeCloseTo(hourly + 0.20, 10);
  expect(report.totals.modalCost?.usd).toBeCloseTo(hourly + 0.20, 10);
  expect((await repo.report({ userId: 1, days: 1 }, now)).threads[0]?.minecraft?.activeMs).toBe(60_000);
  expect((await repo.report({ userId: 2, days: 2 }, now)).threads).toEqual([]);
  expect((await repo.report({ threadId: chat.id, days: 2 }, now)).totals.modalCost).toBeUndefined();
  await store.recordUsage(1, { thread: "manager", turn: "sample", counter: 1, at: now, call: {
    provider: "openai-codex", model: mainModel, inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  } });
  const player = await repo.report({ userId: 1, days: 7, minecraftOnly: true }, now);
  expect(player.daily).toHaveLength(7);
  expect(player.daily.map(d => usageEstimate(d).usd)).toEqual([0, 0, 0, 0, 0, expect.closeTo(hourly, 10), expect.closeTo(0.22, 10)]);
  expect(usageEstimate(player.totals).usd).toBeCloseTo(hourly + 0.22, 10);
  expect(player.threads.map(t => t.id)).toEqual([game]);
  expect((await repo.report({ userId: 2, days: 7, minecraftOnly: true }, now)).totals.totalTokens).toBe(0);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try { await store.change(1, ({ state }) => { state.player = "offline"; delete state.session; }); }
  finally { clock.mockRestore(); }
  expect((await repo.report({ days: 2 }, now + 10000)).threads[0]?.minecraft?.activeMs).toBe(3660_000);
  expect((await repo.report({ days: 1 }, now + day)).threads).toEqual([]);
});

it("recovers historical connected time without inventing earlier token costs", async () => {
  const db = await store.database(1);
  await store.append(db, game, { kind: "system", session: "old", text: "Joined private.test", at: midnight - 3600_000 });
  await store.append(db, game, { kind: "bot", text: "Private task", at: midnight - 500 });
  await store.append(db, game, { kind: "system", session: "old", text: "Disconnected from the server.", at: midnight });
  await db.execute(sql`pragma user_version = 2`);
  await store.close();
  store = new MinecraftStore(root, 1000);
  const repo = new UsageRepository(app.db, 99, pricing, undefined, store);
  const report = await repo.report({ days: 0 }, now);
  expect(report.users?.[0]?.minecraft).toMatchObject({ sessions: 1, activeMs: 3600_000, estimatedCostUsd: null, missingUsageTurns: 1 });
  expect(usageEstimate(report.users![0]!)).toEqual({ partial: true, usd: hourly });
  expect((await repo.report({ days: 1 }, now)).threads).toEqual([]);
});

it("keeps known prices partial when one player model or the day's hosting bill is unavailable", async () => {
  await store.change(1, ({ state }) => Object.assign(state, { session: "live", player: "online", started: midnight }));
  for (const model of [mainModel, "no-price"]) {
    await store.recordUsage(1, { thread: model, turn: "turn", counter: 100, at: now, call: {
      provider: "openai-codex", model, fastMode: false, inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    } });
  }
  const load = vi.fn(async (_days: number[]) => new Map<number, Map<string, number>>());
  const report = await new UsageRepository(app.db, 99, pricing, { ...deploy, load }, store).report({ days: 90 }, now);
  expect(load.mock.calls[0]?.[0]).toEqual([midnight]);
  expect(report.daily.filter(d => d.modalCostsIncomplete).map(d => d.date)).toEqual(["2026-12-11"]);
  const person = report.users![0]!;
  expect(person.minecraft).toMatchObject({ sessions: 1, totalTokens: 200, unpricedTurns: 1, modalCostsIncomplete: true });
  expect(usageEstimate(person)).toEqual(usageEstimate(person.minecraft!));
  expect(usageEstimate(person).usd).toBeCloseTo(0.10 + hourly / 60, 9);
  expect(usageEstimate(person).partial).toBe(true);
  expect(report.users![1]!.modalCostsIncomplete).toBeUndefined();
});

it("counts billed offline workspace time once even with several turns and no server sessions", async () => {
  for (const turn of ["one", "two"]) {
    await store.recordUsage(1, { thread: "player", turn, counter: 1, at: now, call: {
      provider: "openai-codex", model: mainModel, inputTokens: 50, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    } });
  }
  const costs = { ...deploy, load: async () => new Map([[midnight, new Map([["mc-" + game, 0.12], ["other", 45]])]]) };
  const repo = new UsageRepository(app.db, 99, pricing, costs, store);
  const report = await repo.report({ userId: 1, days: 7, minecraftOnly: true }, now);
  expect(report.threads[0].minecraft?.sessions).toBe(0);
  expect(report.totals.modalCost).toEqual({ usd: 0.12, basis: "reported" });
  expect(usageEstimate(report.daily.at(-1)!)).toEqual({ usd: 0.22, partial: false });
  expect(usageEstimate((await repo.report({ days: 7 }, now)).users![0].minecraft!)).toEqual({ usd: 0.22, partial: false });
});

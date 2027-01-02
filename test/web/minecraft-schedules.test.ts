import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentHost, AgentSession } from "../../src/minecraft/agents.js";
import { claimSchedule } from "../../src/minecraft/schedule.js";
import { actionSchema, MinecraftService } from "../../src/minecraft/service.js";
import { MinecraftStore } from "../../src/minecraft/store.js";
import { schema } from "../../src/minecraft/tools.js";
import type { ChatSchedule, ScheduleRequest } from "../../src/scheduling/types.js";
import { astraProfile, testSetup } from "../helpers/minecraft.js";

const user = 42;
const server = { address: "test.local", motd: "Test", protocol: 779, version: "26.4.1" };
const signal = new AbortController().signal;
const minute = 60_000;
const send = vi.fn<AgentSession["send"]>(async (_text, _files, submit) => { await submit?.(); });
const compact = vi.fn(async () => {});
const allowed = vi.fn(async () => true);
const open = vi.fn();
let root: string, thread: string, store: MinecraftStore, service: MinecraftService, busy: boolean, host: AgentHost;
const create = vi.fn((_thread: string, controller: AgentHost, _saved?: string) => {
  host = controller;
  return { send, compact, get busy() { return busy; }, async reply() { return ""; }, async stop() {}, async close() {} };
});
function start() {
  store = new MinecraftStore(root, 2048);
  service = new MinecraftService(store, testSetup(store, server), { open, async terminate() {}, close() {} }, create, allowed, 0, async () => "Europe/Berlin");
}
const schedule = (request: ScheduleRequest) => service.handle(user, {
  tool: "schedule_chat", args: schema.schedule_chat.parse({ request }),
}, signal);
const setup = async (minutes: number | null = 15, when = Date.now() + minute) => {
  const result = await schedule({ action: "create", title: "Stock", prompt: "Check stored counts", nextRunAt: when, intervalMinutes: minutes });
  return (result as { schedule: ChatSchedule }).schedule;
};
const state = async () => (await store.load(user))!.state;
const tick = async (at: number) => {
  vi.setSystemTime(at - 10_000);
  await vi.advanceTimersByTimeAsync(10_000);
};
beforeEach(async () => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  busy = false;
  allowed.mockResolvedValue(true);
  root = await mkdtemp(join(tmpdir(), "mc-schedules-"));
  start();
  await store.link(user, astraProfile, "test");
  await store.confirm(user, astraProfile.uuid, server);
  thread = (await store.load(user))!.thread!;
});
afterEach(async () => {
  await service.close();
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

it("reports the cache tradeoff, validates timing and keeps edits in this Minecraft thread", async () => {
  const input = { action: "create", title: "Stock", prompt: "Check", nextRunAt: Date.now() + minute, intervalMinutes: 15 };
  for (const extra of [{ intervalMinutes: 0 }, { intervalMinutes: 1.5 }, { threadId: thread }, { prompt: " " }])
    expect(schema.schedule_chat.safeParse({ request: { ...input, ...extra } }).success).toBe(false);
  await expect(setup(15, Date.now())).rejects.toThrow("future");
  const current = await setup();
  expect(current).toMatchObject({ threadId: thread, cache: { windowMinutes: 30, cadence: "within-window", runsPerDay: 96 } });
  const status = await service.handle(user, { tool: "mc_status", args: {} }, signal);
  expect(status).toMatchObject({ schedule: { enabled: true, intervalMinutes: 15 } });
  expect(JSON.stringify(status)).not.toContain(current.prompt);
  await expect(setup()).rejects.toThrow("already");
  await expect(schedule({ action: "delete", id: crypto.randomUUID() })).rejects.toThrow("not found");
  for (const intervalMinutes of [30, 60]) {
    await expect(schedule({ action: "update", id: current.id, patch: { intervalMinutes } })).resolves.toMatchObject({
      schedule: { cache: { cadence: "at-or-beyond-window", runsPerDay: 1440 / intervalMinutes } },
    });
  }
  expect((await service.snapshot(user)).board?.schedule).toMatchObject({ id: current.id, intervalMinutes: 60 });
  await service.action(user, actionSchema.parse({ action: "schedule", request: { action: "delete", id: current.id } }));
  await expect(schedule({ action: "list" })).resolves.toMatchObject({ schedules: [], timeZone: "Europe/Berlin" });
  await tick(current.nextRunAt);
  expect(send).not.toHaveBeenCalled();
});

it("resumes the saved Codex thread offline after restart and coalesces missed repeats without a player or keepalive", async () => {
  await service.send(user, { text: "Check storage every 15 min", requestId: crypto.randomUUID() });
  await host.saved("saved-context");
  const current = await setup();
  await service.close();
  send.mockClear();
  start();
  await schedule({ action: "list" });
  await tick(current.nextRunAt - 1);
  expect(send).not.toHaveBeenCalled();
  const late = current.nextRunAt + 8 * 60 * minute;
  await tick(late);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(create.mock.calls.at(-1)?.[2]).toBe("saved-context");
  expect(send.mock.calls[0][0]).toContain("Check stored counts");
  expect(send.mock.calls[0][3]?.scheduleId).toBe(current.id);
  expect(send.mock.calls[0][0]).toContain("Scheduled Minecraft check");
  expect((await state()).schedule).toMatchObject({ lastRunAt: late, nextRunAt: late + 15 * minute, enabled: true });
  expect((await service.snapshot(user)).messages.at(-1)).toMatchObject({ scheduled: { title: "Stock", time: current.nextRunAt } });
  const messages = await service.handle(user, { tool: "mc_history", args: { view: "messages" } }, signal);
  expect(messages).toContainEqual(expect.objectContaining({ scheduled: { id: current.id, title: "Stock", time: current.nextRunAt } }));
  await tick(late + 14 * minute);
  expect(send).toHaveBeenCalledOnce();
  await tick(late + 15 * minute + 10_000);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(open).not.toHaveBeenCalled();
  expect(compact).not.toHaveBeenCalled();
});

it("waits for a busy thread and a paused board, then runs a one-shot only once", async () => {
  await service.send(user, { text: "Check later", requestId: crypto.randomUUID() });
  const current = await setup(null);
  busy = true;
  await tick(current.nextRunAt);
  expect(send).toHaveBeenCalledOnce();
  busy = false;
  await store.change(user, bot => { bot.state.paused = true; });
  await tick(current.nextRunAt + minute);
  expect(send).toHaveBeenCalledOnce();
  await store.change(user, bot => { bot.state.paused = false; });
  await tick(current.nextRunAt + 2 * minute + 10_000);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect((await state()).schedule?.enabled).toBe(false);
  await tick(current.nextRunAt + 60 * minute);
  expect(send).toHaveBeenCalledTimes(2);
  await expect(schedule({ action: "update", id: current.id, patch: { enabled: true } })).rejects.toThrow("future");
});

it.each(["disconnect", "stop-all", "unlink", "denied", "pause"] as const)("prevents a scheduled wake after %s", async action => {
  const current = await setup();
  if (action === "denied") allowed.mockResolvedValue(false);
  else if (action === "pause") await schedule({ action: "update", id: current.id, patch: { enabled: false } });
  else await service.action(user, { action });
  await tick(current.nextRunAt + minute);
  await vi.waitFor(async () => expect((await state()).schedule?.enabled).not.toBe(true));
  expect(send).not.toHaveBeenCalled();
  if (action === "stop-all" || action === "unlink") expect((await state()).schedule).toBeUndefined();
});

it.each([true, false])("restores a queued check without retrying an uncertain submission (sending %s)", async sending => {
  const current = await setup(null);
  vi.setSystemTime(current.nextRunAt);
  await store.change(user, async (bot, log) => {
    const entry = claimSchedule(bot, Date.now())!;
    await log({ kind: "owner", ...entry });
    bot.state.outbox![0].sending = sending;
  });
  await service.close();
  start();
  await vi.waitFor(async () => expect((await state()).outbox).toBeUndefined());
  expect(send).toHaveBeenCalledTimes(sending ? 0 : 1);
  if (!sending) expect(send.mock.calls[0][0]).toContain("Scheduled Minecraft check");
  await tick(current.nextRunAt + minute);
  expect(send).toHaveBeenCalledTimes(sending ? 0 : 1);
});

it.each([true, false])("retires a claimed check on denied restore and allows a fresh wake (sending %s)", async sending => {
  const current = await setup();
  vi.setSystemTime(current.nextRunAt);
  await store.change(user, async (bot, log) => {
    const entry = claimSchedule(bot, Date.now())!;
    await log({ kind: "owner", ...entry });
    bot.state.outbox![0].sending = sending;
  });
  await service.close();
  allowed.mockResolvedValue(false);
  start();
  await vi.waitFor(async () => expect((await state()).schedule?.enabled).toBe(false));
  expect((await state()).outbox).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
  allowed.mockResolvedValue(true);
  const nextRunAt = Date.now() + minute;
  await schedule({ action: "update", id: current.id, patch: { enabled: true, nextRunAt } });
  await tick(nextRunAt + 10_000);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(send.mock.calls[0][3]?.request).toBe("scheduled-" + current.id + "-" + nextRunAt);
});

it("accepts an explicit schedule resume from the website after disconnect without starting a player", async () => {
  const { id } = await setup();
  await service.action(user, { action: "disconnect" });
  const nextRunAt = Date.now() + 15 * minute;
  await service.action(user, { action: "schedule", request: { action: "update", id, patch: { enabled: true, nextRunAt } } });
  await tick(nextRunAt);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  expect(open).not.toHaveBeenCalled();
});

it.each([15, 60])("skips idle compaction only for a wake before cache expiry (%i minutes)", async minutes => {
  await service.send(user, { text: "Check the stock", requestId: crypto.randomUUID() });
  await host.saved("saved-context");
  const window = { expiresAt: Date.now() + 30 * minute, provider: "openai", model: "gpt-6.3-astra" };
  // Place the worker at the existing two-minute compaction deadline.
  vi.setSystemTime(window.expiresAt - minute);
  await setup(minutes, Date.now() + (minutes === 15 ? 30_000 : 31 * minute));
  await host.idle!(window);
  await vi.waitFor(async () => expect((await state()).idleCompact).toBeUndefined());
  if (minutes === 60) await vi.waitFor(() => expect(compact).toHaveBeenCalledWith(window));
  else expect(compact).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledOnce();
});

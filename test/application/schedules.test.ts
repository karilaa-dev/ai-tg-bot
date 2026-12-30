import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createGrammyEmulator, type GrammyEmulator } from "../helpers/grammy-emulate.js";
import { BotChatService } from "../../src/web/chat-service.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { testTools } from "../helpers/codexTools.js";
import { deferred } from "../helpers/async.js";
import { ChatScheduler } from "../../src/scheduling/runner.js";
import { scheduledInput } from "../../src/scheduling/message.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { registerComputer, testCapabilities, testConnection } from "../helpers/device.js";

let env: GrammyEmulator;
const turnGate = vi.fn(async (_input: { scheduledTurnId?: number }) => {});
beforeEach(async () => {
  turnGate.mockClear();
  env = await createGrammyEmulator({ privateTopics: true, turnGate });
  await env.bot.sendCommand(env.user, env.chat, "/start");
});
afterEach(async () => { await env.dispose(); });

it("runs a tool-created check through the normal conversation engine and surfaces it on the website", async () => {
  const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
  const user = await env.repos.users.get(env.user.id);
  if (!user) throw new Error("Missing fixture user");
  const tool = testTools({ buildInput: () => ({ config: env.config, db: env.db, repos: env.repos, user, thread }) }).find(tool => tool.name === "schedule_chat");
  if (!tool) throw new Error("Scheduling tool is not registered");
  expect(tool.parameters).toMatchObject({ type: "object" });
  const telegram: string[] = [];
  const prompts: unknown[] = [];
  env.bot.api.config.use(async (prev, method, data, signal) => {
    if (method === "sendMessage") prompts.push(data);
    if (method === "sendRichMessage") telegram.push(JSON.stringify(data));
    return prev(method, data, signal);
  });
  const nextRunAt = Date.now() + 1000;
  const result = await tool.execute("schedule-call", { request: { action: "create", title: "Weather", prompt: "Check today's weather", nextRunAt, intervalMinutes: null } }, new AbortController().signal);
  expect(result.isError).not.toBe(true);
  expect(result.details).not.toHaveProperty("next");
  const chat = new BotChatService({ services: env.services, api: env.bot.api, repository: new ConversationRepository(env.db.db, env.repos) });
  const listed = await chat.schedules(user.tg_id);
  expect(listed.items).toHaveLength(1);
  const scheduler = new ChatScheduler({ schedules: env.repos.schedules, access: env.services.access,
    logger: env.services.logger, wake: id => env.services.turnCoordinator.wake(id) });
  await scheduler.tick(nextRunAt);
  await env.services.turnCoordinator.waitForIdle(thread.id);
  const history = await chat.history(user.tg_id, thread.id);
  expect(await env.repos.turnRuns.listForThread(thread.id)).toMatchObject([{ origin: "telegram" }]);
  expect(prompts).toContainEqual(expect.objectContaining({
    text: "⏰ <b>Weather</b>\nCheck today's weather", parse_mode: "HTML", disable_notification: true,
  }));
  const savedPrompt = await env.repos.messages.get(history.messages.at(-2)!.id);
  expect(savedPrompt?.tg_message_id).toBeGreaterThan(0);
  expect(telegram.join("")).not.toContain("reply_parameters");
  expect(history.messages.at(-2)).toMatchObject({ role: "user", text: "Check today's weather", scheduled: { title: "Weather", time: nextRunAt } });
  expect(history.messages.at(-1)).toMatchObject({ role: "assistant", scheduledReply: true, text: expect.stringContaining("Check today's weather") });
  expect(telegram.some(text => text.includes("⏰") && text.includes("Echo:"))).toBe(true);
  expect(history.thread.unread).toBe(false);
  expect((await chat.schedules(user.tg_id)).items[0]).toMatchObject({ enabled: false, lastRunAt: nextRunAt });
  await scheduler.stop();
});

it("limits scheduled computer turns to a single re-arm of the original job within its fixed deadline", async () => {
  const { config, db, repos, services } = env;
  const user = (await repos.users.get(env.user.id))!;
  const hub = new DeviceHub(db.db, services.access);
  try {
    const { id: deviceId } = await registerComputer(hub, user.tg_id, { name: "PC", platform: "linux", defaultFolder: "/work" });
    const device = { deviceId, name: "PC", folder: "/work", mode: "auto" as const, platform: "linux" as const };
    const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, origin: "web", device, title: "Build" });
    const tool = (scheduledTurnId?: number) => testTools({
      buildInput: () => ({ config, db, repos, user, thread, device, scheduledTurnId }),
    }).find(t => t.name === "schedule_chat")!;
    const first = Date.now() + 60_000;
    const deadline = first + 24 * 3_600_000;
    const create = { action: "create", title: "Build", prompt: "Check job 42", nextRunAt: first, intervalMinutes: null };
    expect((await tool().execute("too-long", { request: create, followUpUntil: deadline + 1 })).isError).toBe(true);
    expect((await tool().execute("start", { request: create, followUpUntil: deadline })).details).toMatchObject({
      schedule: { followUpUntil: deadline },
    });
    const { id } = (await repos.schedules.list(user.tg_id))[0]!;
    const edit = { action: "update", id, patch: { nextRunAt: first } };
    expect((await tool().execute("extend-before-run", { request: edit, followUpUntil: deadline + 1 })).isError).toBe(true);
    const run = (await repos.schedules.enqueue(user.tg_id, id, first, () => true))!;
    const message = (await repos.messages.listThread(thread.id)).at(-1)!;
    expect(scheduledInput(message, true)).toContain(String(deadline));
    const wake = tool(run.turnId);
    const patch = { enabled: true, nextRunAt: first + 30_000 };
    const update = { action: "update", id, patch };
    for (const request of [{ action: "delete", id }, { ...update, patch: { ...patch, prompt: "Other job" } },
      { ...update, patch: { ...patch, intervalMinutes: 1 } }, { ...update, patch: { ...patch, nextRunAt: deadline + 1 } }]) {
      expect((await wake.execute("denied", { request })).isError).toBe(true);
    }
    expect((await wake.execute("extend", { request: update, followUpUntil: deadline + 1 })).isError).toBe(true);
    expect((await tool(run.turnId + 1).execute("stale", { request: update })).isError).toBe(true);
    expect((await wake.execute("continue", { request: update })).isError).toBe(false);
    expect((await wake.execute("duplicate", { request: update })).isError).toBe(true);
    await repos.schedules.update(user.tg_id, id, { enabled: false });
    expect((await wake.execute("resume", { request: update })).isError).toBe(true);
    await repos.schedules.delete(user.tg_id, id);
    expect((await wake.execute("replace", { request: create })).isError).toBe(true);
  } finally { hub.close(); }
});

it("pauses scheduled checks for revoked accounts before enqueueing any work", async () => {
  const thread = await env.repos.threads.activeForUserTopic(env.user.id, null);
  const nextRunAt = Date.now() + 1000;
  await env.repos.schedules.create(env.user.id, { threadId: thread.id, title: "Check", prompt: "Check it", nextRunAt, intervalMinutes: 60 });
  await env.services.access.revoke(env.user.id);
  const wake = vi.fn();
  const scheduler = new ChatScheduler({ schedules: env.repos.schedules, access: env.services.access, logger: env.services.logger, wake });
  await scheduler.tick(nextRunAt);
  expect(wake).not.toHaveBeenCalled();
  expect(await env.repos.turnRuns.listForThread(thread.id)).toEqual([]);
  expect((await env.repos.schedules.list(env.user.id))[0]?.enabled).toBe(false);
  await scheduler.stop();
});

it.each(["auto", "full"] as const)("waits for the paired computer in %s mode and delivers only to the web chat", async mode => {
  const { config, db, repos, services } = env;
  const user = (await repos.users.get(env.user.id))!;
  const userId = user.tg_id;
  const hub = new DeviceHub(db.db, services.access);
  const { id: deviceId } = await registerComputer(hub, userId, { name: "My PC", platform: "linux", defaultFolder: "/home/test" });
  const device = { deviceId, name: "My PC", folder: "/custom/project", mode, platform: "linux" as const };
  const thread = await repos.threads.create({ userId, topicId: null, origin: "web", device, title: "Local" });
  const tool = testTools({ buildInput: () => ({ config, db, repos, user, thread, device }) }).find(t => t.name === "schedule_chat")!;
  const nextRunAt = Date.now() + 60_000;
  const response = await tool.execute("local", { request: { action: "create", title: "Build", prompt: "Run the tests", nextRunAt,
    intervalMinutes: mode === "auto" ? null : 2 } });
  expect(response.isError).toBe(false);
  if (mode === "auto") expect(JSON.stringify(response.content)).toContain("end the turn now");
  else expect(response.details).not.toHaveProperty("next");
  const [schedule] = await repos.schedules.list(userId);
  expect(schedule).toMatchObject({ enabled: true, threadId: thread.id, device: { name: "My PC", mode } });
  const cloud = await repos.threads.activeForUserTopic(userId, null);
  const other = testTools({ buildInput: () => ({ config, db, repos, user, thread: cloud }) }).find(t => t.name === "schedule_chat")!;
  expect(JSON.stringify((await other.execute("list", { request: { action: "list" } })).content)).not.toContain(schedule!.id);
  await other.execute("edit", { request: { action: "update", id: schedule!.id, patch: { prompt: "Other task" } } });
  expect((await repos.schedules.list(userId))[0]?.prompt).toBe("Run the tests");
  const wake = vi.fn((id: string) => services.turnCoordinator.wake(id));
  const scheduler = new ChatScheduler({ schedules: repos.schedules, access: services.access, logger: services.logger,
    wake, deviceReady: (owner, workspace) => hub.readyForSchedule(owner, workspace) });
  const telegram = vi.fn();
  env.bot.api.config.use(async (prev, method, data, signal) => {
    if (method === "sendMessage") telegram();
    return prev(method, data, signal);
  });
  try {
    await scheduler.tick(nextRunAt);
    expect(await repos.schedules.list(userId)).toEqual([schedule]);
    expect(await repos.turnRuns.listForThread(thread.id)).toEqual([]);
    const client = testConnection(deviceId, userId);
    hub.attach(client, { sendText: () => 1, close() {}, ping: () => 1 });
    await scheduler.tick(nextRunAt);
    expect(wake).not.toHaveBeenCalled();
    client.receive(testCapabilities);
    if (mode === "full") {
      await scheduler.tick(nextRunAt);
      expect(wake).not.toHaveBeenCalled();
      client.receive(JSON.stringify({ ...JSON.parse(testCapabilities), full: true }));
    }
    const resumed = nextRunAt + 12 * 3_600_000;
    await scheduler.tick(resumed);
    await services.turnCoordinator.waitForIdle(thread.id);
    await scheduler.tick(resumed);
    expect(wake).toHaveBeenCalledExactlyOnceWith(thread.id);
    expect(await repos.turnRuns.listForThread(thread.id)).toEqual([expect.objectContaining({
      status: "succeeded", origin: "web", message_thread_id: null,
    })]);
    const triggered = (await repos.turnRuns.listForThread(thread.id))[0]!;
    expect(turnGate).toHaveBeenCalledWith(expect.objectContaining({ scheduledTurnId: triggered.id }));
    const automatic = testTools({ buildInput: () => ({ config, db, repos, user, thread, device, scheduledTurnId: triggered.id }) })
      .find(t => t.name === "schedule_chat")!;
    expect((await automatic.execute("unauthorized", { request: { action: "update", id: schedule!.id,
      patch: { enabled: true, nextRunAt: resumed + 30_000 } } })).isError).toBe(true);
    const last = (await repos.messages.listThread(thread.id)).at(-1);
    expect(last).toMatchObject({ role: "assistant", text_plain: expect.stringContaining("Run the tests"), tg_message_id: null });
    expect(telegram).not.toHaveBeenCalled();
    expect((await repos.schedules.list(userId))[0]).toMatchObject({
      lastRunAt: resumed, enabled: mode === "full", nextRunAt: mode === "full" ? resumed + 120_000 : nextRunAt,
    });
  } finally {
    await scheduler.stop();
    hub.close();
  }
});

it("drains the active scan once and never schedules a scan after stop", async () => {
  const scan = deferred<Awaited<ReturnType<typeof env.repos.schedules.due>>>();
  const due = vi.spyOn(env.repos.schedules, "due").mockReturnValue(scan.promise);
  const wake = vi.fn();
  const scheduler = new ChatScheduler({ schedules: env.repos.schedules, access: env.services.access, logger: env.services.logger, wake });
  scheduler.start();
  scheduler.start();
  await Promise.resolve();
  expect(due).toHaveBeenCalledOnce();
  const stop = scheduler.stop();
  const again = scheduler.stop();
  scheduler.start();
  scan.resolve([]);
  await Promise.all([stop, again]);
  scheduler.start();
  await scheduler.tick();
  expect(due).toHaveBeenCalledOnce();
});

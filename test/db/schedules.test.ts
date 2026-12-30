import { scheduledInput } from "../../src/scheduling/message.js";
import { messageView } from "../../src/web/message-view.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos, type Repos } from "../../src/db/repos/index.js";
import { CLOUD_MIN_INTERVAL_MS as HOUR } from "../../src/scheduling/types.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { registerComputer } from "../helpers/device.js";

describe("durable scheduled chats", () => {
  let db: AppDatabase;
  let contender: AppDatabase;
  let repos: Repos;
  let directory: string;
  let threadId: string;
  let now: number;
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    now = Date.UTC(2026, 9, 26, 12);
    vi.setSystemTime(now);
    directory = await mkdtemp(path.join(tmpdir(), "scheduled-chats-"));
    const DB_URL = `sqlite:${path.join(directory, "test.db")}`;
    db = createDatabase({ DB_URL });
    await db.initialize();
    contender = createDatabase({ DB_URL });
    repos = createRepos(db.db, db.search);
    await repos.users.ensure({ tgId: 42 });
    await repos.users.ensure({ tgId: 84 });
    threadId = (await repos.threads.create({ userId: 42, title: "Forecast", origin: "web", topicId: 123 })).id;
  });
  afterEach(async () => {
    await contender?.destroy();
    await db?.destroy();
    await rm(directory, { recursive: true, force: true });
    vi.useRealTimers();
  });
  const input = () => ({ threadId, title: "Forecast", prompt: "Check tomorrow's forecast", nextRunAt: now + HOUR, intervalMinutes: 60 });
  const advance = (ms: number) => { now += ms; vi.setSystemTime(now); };
  const finish = async () => { await db.db.execute(sql`update turn_runs set status = 'succeeded', started_at = accepted_at, finished_at = ${now}`); };

  it("validates ownership, one schedule per chat, future time, and the hourly minimum on every write", async () => {
    for (const intervalMinutes of [0, 59, 60.5, 525601]) {
      await expect(repos.schedules.create(42, { ...input(), intervalMinutes })).rejects.toThrow();
    }
    await expect(repos.schedules.create(42, { ...input(), nextRunAt: now })).rejects.toThrow("future");
    await expect(repos.schedules.create(84, input())).rejects.toThrow("not found");
    const schedule = await repos.schedules.create(42, input());
    await expect(repos.schedules.create(42, input())).rejects.toThrow("already has");
    expect(await repos.schedules.list(84)).toEqual([]);
    await expect(repos.schedules.update(84, schedule.id, { enabled: false })).rejects.toThrow("not found");
    await expect(repos.schedules.delete(84, schedule.id)).rejects.toThrow("not found");
    await expect(repos.schedules.update(42, schedule.id, { intervalMinutes: 1 })).rejects.toThrow();
    await repos.schedules.update(42, schedule.id, { enabled: false });
    advance(2 * HOUR);
    expect(await repos.schedules.enqueue(42, schedule.id)).toBeNull();
    await expect(repos.schedules.update(42, schedule.id, { enabled: true })).rejects.toThrow("future");
    await repos.schedules.update(42, schedule.id, { enabled: true, nextRunAt: now + HOUR });
    await repos.schedules.delete(42, schedule.id);
    expect(await repos.schedules.list(42)).toEqual([]);
  });

  it.each(["web", "telegram"] as const)("queues a one-time %s check exactly once across independent workers and restarts", async origin => {
    await db.db.execute(sql`update threads set origin = ${origin} where id = ${threadId}`);
    const saved = await repos.schedules.create(42, { ...input(), intervalMinutes: null });
    expect(await repos.schedules.enqueue(42, saved.id)).toBeNull();
    advance(HOUR);
    const other = createRepos(contender.db, contender.search);
    const queued = await Promise.all([repos.schedules.enqueue(42, saved.id), other.schedules.enqueue(42, saved.id)]);
    expect(queued.filter(Boolean)).toHaveLength(1);
    const turns = await repos.turnRuns.listForThread(threadId);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ origin, status: "queued", message_thread_id: 123, chat_id: 42 });
    expect((await repos.messages.listThread(threadId))[0]?.text_plain).toContain("Check tomorrow's forecast");
    await db.initialize();
    expect(await repos.schedules.list(42)).toEqual([expect.objectContaining({ id: saved.id, enabled: false, lastTurnId: turns[0]!.id, lastRunAt: now })]);
    expect(await other.schedules.enqueue(42, saved.id)).toBeNull();
    expect(await repos.turnRuns.queuedThreadIds()).toEqual([threadId]);
    expect(await db.search.searchMessages([threadId], "forecast", 10)).toHaveLength(1);
  });

  it("skips missed intervals, does not overlap turns, and preserves the hourly cap through edits and recreation", async () => {
    const saved = await repos.schedules.create(42, input());
    advance(25 * HOUR);
    expect(await repos.schedules.enqueue(42, saved.id)).not.toBeNull();
    expect((await repos.schedules.list(42))[0]?.nextRunAt).toBe(now + HOUR);
    advance(2 * HOUR);
    expect(await repos.schedules.due(now)).toEqual([]);
    expect(await repos.schedules.enqueue(42, saved.id)).toBeNull();
    // A slow queue starts much later; the next check is measured from actual start.
    await db.db.execute(sql`update turn_runs set status = 'succeeded', started_at = ${now}`);
    await repos.schedules.update(42, saved.id, { nextRunAt: now + 1 });
    advance(1);
    expect(await repos.schedules.enqueue(42, saved.id)).toBeNull();
    await repos.schedules.delete(42, saved.id);
    const recreated = await repos.schedules.create(42, { ...input(), nextRunAt: now + 1 });
    advance(1);
    expect(await repos.schedules.enqueue(42, recreated.id)).toBeNull();
    advance(HOUR);
    expect(await repos.schedules.enqueue(42, recreated.id)).not.toBeNull();
    expect(await repos.turnRuns.listForThread(threadId)).toHaveLength(2);
  });

  it("upgrades existing hourly schedules without losing their state or indexes", async () => {
    const saved = await repos.schedules.create(42, input());
    const [table] = await db.db.query<{ sql: string }>(sql`select sql from sqlite_master where name = 'chat_schedules'`);
    await db.db.execute(sql`alter table chat_schedules rename to original`);
    await db.db.execute(sql.raw(table!.sql.replace("constraint schedule_interval_range check(interval_minutes between 1",
      "check(interval_minutes is null or interval_minutes between 60")));
    await db.db.execute(sql`insert into chat_schedules select * from original`);
    await db.db.execute(sql`drop table original`);
    await expect(db.db.execute(sql`update chat_schedules set interval_minutes = 2`)).rejects.toThrow();
    await db.initialize();
    await db.initialize();
    expect(await repos.schedules.list(42)).toEqual([saved]);
    expect(await db.db.query(sql`select name from sqlite_master where name in ('chat_schedules_user_idx','chat_schedules_due_idx')`)).toHaveLength(2);
    await db.db.execute(sql`update chat_schedules set interval_minutes = 2`);
  });

  it("runs short computer repeats and one-shot continuations without overlap or a cloud cooldown", async () => {
    const hub = new DeviceHub(db.db, { isAllowed: async () => true });
    const machine = { name: "Laptop", platform: "linux" as const, defaultFolder: "/home/test/Desktop" };
    const { id: deviceId } = await registerComputer(hub, 42, machine);
    const device = { deviceId, name: machine.name, platform: machine.platform, folder: "/project", mode: "auto" as const };
    const local = await repos.threads.create({ userId: 42, topicId: null, title: "Local", device, origin: "web" });
    const saved = await repos.schedules.create(42, { ...input(), threadId: local.id, intervalMinutes: 1, nextRunAt: now + 1 });
    const enqueue = () => repos.schedules.enqueue(42, saved.id, now, () => true);
    // A reconnect 45 seconds after the due time must not trigger a second check 15 seconds later.
    advance(45_001);
    expect(await enqueue()).toBeTruthy();
    expect((await repos.schedules.list(42))[0]?.nextRunAt).toBe(now + 60_000);
    advance(30_000);
    expect(await enqueue()).toBeNull();
    advance(30_000);
    expect(await repos.schedules.due(now)).toEqual([]);
    expect(await enqueue()).toBeNull();
    await db.db.execute(sql`update turn_runs set status = 'succeeded', started_at = ${now}`);
    expect(await repos.schedules.due(now)).toHaveLength(1);
    expect(await enqueue()).toBeTruthy();
    for (let i = 0; i < 2; i++) {
      await repos.schedules.update(42, saved.id, { intervalMinutes: null, enabled: true, nextRunAt: now + 30_000 });
      await db.db.execute(sql`update turn_runs set status = 'succeeded'`);
      advance(30_000);
      expect(await repos.schedules.due(now)).toHaveLength(1);
      expect(await enqueue()).toBeTruthy();
      expect((await repos.schedules.list(42))[0]?.enabled).toBe(false);
    }
    const last = (await repos.messages.listThread(local.id)).at(-1)!;
    expect(scheduledInput(last, true)).toContain("no automatic follow-ups");
    expect(scheduledInput(last, false)).toContain("explicitly requests");
    expect(messageView(last, [])).toMatchObject({ text: saved.prompt, scheduled: { title: saved.title, time: now } });
    const legacy = { ...last, content_json: JSON.stringify({ scheduledTaskId: saved.id, scheduledFor: now }),
      text_plain: '[Scheduled check: "Forecast"]\nRun this saved task now. Only change schedules on request.\n\nCheck weather' };
    expect(messageView(legacy, [])).toMatchObject({ text: "Check weather", scheduled: { title: saved.title, time: now } });
    expect(messageView({ ...legacy, content_json: "{}" }, []).scheduled).toBeUndefined();
    hub.close();
  });

  it("does not run an archived chat or enqueue behind a user turn", async () => {
    const saved = await repos.schedules.create(42, input());
    await repos.turnRuns.accept({ userId: 42, threadId, chatId: 42, messageThreadId: 123, locale: "en",
      kind: "text", content: {}, textPlain: "Manual question", sources: [], webRequestId: randomUUID() });
    advance(HOUR);
    expect(await repos.schedules.enqueue(42, saved.id)).toBeNull();
    await finish();
    await repos.threads.archive(threadId);
    expect(await repos.schedules.due(now)).toEqual([]);
    expect(await repos.schedules.enqueue(42, saved.id)).toBeNull();
    await repos.schedules.update(42, saved.id, { enabled: false });
    await expect(repos.schedules.create(42, input())).rejects.toThrow("archived");
  });

  it("binds scheduled runs to the paired owner, folder and mode and pauses only that computer on removal", async () => {
    const hub = new DeviceHub(db.db, { isAllowed: async () => true });
    const machine = { name: "Laptop", platform: "linux" as const, defaultFolder: "/home/test/Desktop" };
    const { id: deviceId } = await registerComputer(hub, 42, machine);
    const device = { deviceId, name: machine.name, platform: machine.platform, folder: "/project", mode: "full" as const };
    const local = await repos.threads.create({ userId: 42, topicId: null, title: "Local", device, origin: "web" });
    const other = await repos.threads.create({ userId: 84, topicId: null, title: "Invalid", device, origin: "web" });
    const create = { ...input(), threadId: local.id };
    const injected = { device: { ...device, deviceId: randomUUID(), folder: "/elsewhere" } };
    await expect(repos.schedules.create(84, { ...input(), threadId: other.id })).rejects.toMatchObject({ status: 409 });
    await expect(repos.schedules.create(42, { ...create, ...injected })).rejects.toThrow();
    const cloud = await repos.schedules.create(42, input());
    const saved = await repos.schedules.create(42, create);
    expect(saved.device).toEqual({ name: "Laptop", mode: "full" });
    await expect(repos.schedules.update(42, saved.id, { title: "Change", ...injected })).rejects.toThrow();
    await hub.rename(42, deviceId, { name: "Home" });
    expect((await repos.schedules.update(42, saved.id, { title: "Local" })).device).toEqual({ name: "Home", mode: "full" });
    advance(HOUR);
    expect(await repos.schedules.enqueue(42, saved.id)).toBeNull();
    const ready = vi.fn(() => true);
    expect(await repos.schedules.enqueue(42, saved.id, now, ready)).toMatchObject({ threadId: local.id });
    expect(ready).toHaveBeenCalledWith(42, { ...device, name: "Home" });
    await hub.revoke(42, deviceId);
    const items = await repos.schedules.list(42);
    expect(items.find(s => s.id === saved.id)).toMatchObject({ enabled: false, device: { name: "Home" } });
    expect(items.find(s => s.id === cloud.id)?.enabled).toBe(true);
    await expect(repos.schedules.update(42, saved.id, { enabled: true })).rejects.toMatchObject({ status: 409 });
    await repos.schedules.delete(42, saved.id);
    expect(await repos.schedules.list(42)).toEqual([cloud]);
    hub.close();
  });

  it("rolls back the queued message and turn when schedule advancement fails", async () => {
    const saved = await repos.schedules.create(42, input());
    advance(HOUR);
    await db.db.execute(sql`create trigger fail_schedule_update before update on chat_schedules begin select raise(abort, 'disk failure'); end`);
    await expect(repos.schedules.enqueue(42, saved.id)).rejects.toThrow("disk failure");
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([]);
    expect(await repos.messages.listThread(threadId)).toEqual([]);
    expect((await repos.schedules.list(42))[0]?.lastRunAt).toBeNull();
    await db.db.execute(sql`drop trigger fail_schedule_update`);
    expect(await repos.schedules.enqueue(42, saved.id)).not.toBeNull();
  });
});

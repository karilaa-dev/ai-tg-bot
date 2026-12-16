import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { AccessControl } from "../../src/access/control.js";
import { createApplication } from "../../src/application/runtime.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import type { CodexRuntimeService } from "../../src/codex/runtime.js";
import { beginVmOperation, recordInferenceUsage } from "../../src/codex/usage.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { UsagePricing } from "../../src/web/usage-pricing.js";
import { deferred } from "../helpers/async.js";
import { MissingCodexContext } from "../../src/application/errors.js";
import { savedCompactionAction } from "../../src/application/compactionAction.js";

async function setup() {
  const config = loadTestConfig();
  const logger = createLogger(config);
  const db = createDatabase(config, logger);
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const access = new AccessControl(db.db);
  await access.initialize();
  await access.allow(1001);
  await repos.users.ensure({ tgId: 1001, lang: "en", firstName: "Owner" });
  const fork = vi.fn<CodexRuntimeService["fork"]>(async () => undefined);
  const compact = vi.fn<CodexRuntimeService["compact"]>(async () => 2);
  const codex: CodexRuntimeService = {
    runtime: async () => { throw new Error("Model runtime is not used in this test."); },
    generateThreadTitle: async () => "Thread",
    fork, compact, abort: async () => false, dispose: async () => undefined,
  };
  const createWorker = () => createApplication({
    config, db, repos, access, logger, codex, fileResolver: new FileResolver(repos.files),
    t: (_locale, key) => key, awaitProcessingOnAccept: true,
    frontend: {
      activity: { schedule() {}, recover: async () => {}, waitForIdle: async () => {}, shutdown: async () => {} },
      async run(input) {
        if (input.thread.codex_thread_id) await input.onInferenceUsage?.({
          provider: "openai-codex", model: config.CODEX_MODEL, idleCompactionExpiresAt: Date.now() + config.CODEX_PROMPT_CACHE_TTL_MS,
          usage: { inputTokens: 0, cacheReadTokens: 200_000, cacheWriteTokens: 0, outputTokens: 10, totalTokens: 200_010, cacheReadRatio: 1 },
        });
        const message = await repos.messages.insert({ threadId: input.thread.id, role: "assistant",
          kind: input.text === "question" ? "question" : "text",
          textPlain: `Reply: ${input.text}`, content: { text: `Reply: ${input.text}` }, codexTurnId: "checkpoint" });
        await input.onAwaitingDelivery?.({ assistantMessageId: message.id });
        if (!input.onDeliveryStarting?.()) throw new Error("Delivery was cancelled.");
        await input.onDeliveryConfirmed?.({ assistantMessageId: message.id });
      },
    },
  });
  const application = createWorker();
  return { ...application, createWorker, fork, compact, async dispose() { await application.turnCoordinator.shutdown(); await db.destroy(); } };
}

describe("idle compaction", () => {
  let app: Awaited<ReturnType<typeof setup>>;
  let threadId: string;
  const send = (text: string) => app.conversations.accept({ userId: 1001, threadId,
    source: { kind: "web", requestId: randomUUID() }, kind: "text", text, content: { text } });
  const untilDue = 28 * 60_000;
  beforeEach(async () => {
    vi.useFakeTimers();
    app = await setup();
    threadId = (await app.conversations.create({ userId: 1001, title: "Idle", origin: "web" })).id;
    await app.repos.threads.setCodexThread(threadId, "native");
  });
  afterEach(async () => {
    await app.dispose();
    vi.useRealTimers();
  });

  it("resets the deadline on a new reply and lets only one worker consume it after restart", async () => {
    await send("first");
    vi.setSystemTime(Date.now() + 60_000);
    await send("second");
    await app.turnCoordinator.shutdown();
    vi.setSystemTime(Date.now() + untilDue - 65_000);
    const workers = [app.createWorker(), app.createWorker()];
    try {
      await Promise.all(workers.map(w => w.turnCoordinator.waitForIdle()));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(app.compact).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(app.compact).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(app.compact).toHaveBeenCalledOnce();
      const messages = await app.repos.messages.listThread(threadId);
      expect(messages.map(m => m.role)).toEqual(["user", "assistant", "user", "assistant", "system"]);
      expect(savedCompactionAction(messages.at(-1)!.content_json)).toMatchObject({ automatic: true, status: "succeeded" });
    } finally { await Promise.all(workers.map(w => w.turnCoordinator.shutdown())); }
  });

  it.each(["archived", "revoked", "question", "disabled", "expired", "manual", "model change"])("skips %s chats", async reason => {
    await send(reason);
    if (reason === "archived") await app.repos.threads.archive(threadId);
    if (reason === "revoked") await app.access.revoke(1001);
    if (reason === "disabled") app.config.CODEX_IDLE_COMPACTION_MIN_TOKENS = 0;
    if (reason === "model change") app.config.CODEX_MODEL = "another-model";
    if (reason === "manual") await (await app.conversations.compact(1001, threadId)).completion;
    const before = await app.repos.messages.listThread(threadId);
    app.compact.mockClear();
    vi.setSystemTime(Date.now() + (reason === "expired" ? 30 * 60_000 : untilDue));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(app.compact).not.toHaveBeenCalled();
    expect(await app.repos.messages.listThread(threadId)).toEqual(before);
  });

  it("discards a stale scan even if the new turn already finished", async () => {
    await send("first");
    vi.setSystemTime(Date.now() + untilDue);
    const [stale] = await app.repos.turnRuns.dueIdleCompactions(Date.now(), Date.now() + 120_000, app.config.CODEX_MODEL);
    await send("next");
    const run = vi.fn(async () => {});
    await app.turnCoordinator.tryIdleCompaction(stale, run);
    expect(run).not.toHaveBeenCalled();
    expect(await app.repos.messages.listThread(threadId)).toHaveLength(4);
  });

  it("accounts for background work without changing recency or creating an unread reply", async () => {
    const web = new ConversationRepository(app.db.db, app.repos, undefined, new UsagePricing(async () => Response.json({})));
    app.compact.mockImplementationOnce(async () => {
      const finish = beginVmOperation(true);
      recordInferenceUsage({ provider: "openai-codex", model: app.config.CODEX_MODEL,
        inputTokens: 500, outputTokens: 300, cacheReadTokens: 200_000, cacheWriteTokens: 0 });
      finish?.();
      return null;
    });
    await send("first");
    const reply = (await app.repos.messages.listThread(threadId)).at(-1)!;
    await app.repos.threadReads.markRead(1001, threadId, reply.id);
    vi.setSystemTime(Date.now() + untilDue);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await web.threads(1001, 0)).items[0]).toMatchObject({ lastActivity: reply.created_at, unread: false });
    expect((await web.users("", 0)).items[0].lastActivity).toBe(reply.created_at);
    expect((await web.profile(1001)).lastActivity).toBe(reply.created_at);
    expect((await web.usageReport({ threadId })).totals).toMatchObject({
      totalTokens: 400_810, vm: { starts: 1, operations: 1 },
    });
  });

  it("cancels an idle compaction on shutdown and releases the chat", async () => {
    app.compact.mockImplementationOnce((_thread, _user, signal) => new Promise((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }));
    await send("first");
    vi.setSystemTime(Date.now() + untilDue);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.compact).toHaveBeenCalledOnce();
    await app.turnCoordinator.shutdown();
    const action = (await app.repos.messages.listThread(threadId)).at(-1)!;
    expect(savedCompactionAction(action.content_json)).toMatchObject({ automatic: true, status: "failed", reason: "interrupted" });
    expect(await app.db.db.query(sql`select thread_id from thread_operation_barriers`)).toEqual([]);
  });

  it("shares a running compaction with a manual request and releases the queue after failure", async () => {
    const finish = deferred<number>();
    app.compact.mockReturnValueOnce(finish.promise);
    await send("first");
    vi.setSystemTime(Date.now() + untilDue);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.compact).toHaveBeenCalledOnce();
    const manual = await app.conversations.compact(1001, threadId);
    const next = send("next");
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await app.repos.turnRuns.nextQueued(threadId))?.status).toBe("queued");
    finish.reject(new Error("Provider failed"));
    await expect(manual.completion).rejects.toThrow("Provider failed");
    await vi.advanceTimersByTimeAsync(10_000);
    await next;
    expect(app.compact).toHaveBeenCalledOnce();
    expect(savedCompactionAction((await app.repos.messages.get(manual.messageId))!.content_json))
      .toMatchObject({ automatic: true, status: "failed" });
    expect((await app.repos.turnRuns.listForThread(threadId)).map(r => r.status)).toEqual(["succeeded", "succeeded"]);
  });
});

describe("conversation backend without a Telegram client", () => {
  let app: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { app = await setup(); });
  afterEach(async () => { await app.dispose(); });

  it("shares durable turns and settings between frontend sources", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "Shared", origin: "web" });
    expect(thread.topic_id).toBeNull();
    await app.repos.threads.setCodexMemoryRevision(thread.id, 1);
    expect((await app.repos.threads.get(thread.id))!.codex_memory_revision).toBe(1);
    await app.conversations.updateSettings(1001, { language: "ru", memoryEnabled: false });
    await app.repos.threads.setCodexMemoryRevision(thread.id, 2);
    expect((await app.repos.threads.get(thread.id))!.codex_memory_revision).toBeNull();
    const first = await app.conversations.accept({ userId: 1001, threadId: thread.id,
      source: { kind: "web", requestId: randomUUID() }, kind: "text", text: "Website", content: { text: "Website" } });
    const second = await app.conversations.accept({ userId: 1001, threadId: thread.id,
      source: { kind: "telegram", chatId: 1001, updates: [{ updateId: 17, messageId: 19 }] },
      kind: "text", text: "Telegram", content: { text: "Telegram" } });
    expect((await app.repos.messages.listThread(thread.id)).map(message => message.text_plain))
      .toEqual(["Website", "Reply: Website", "Telegram", "Reply: Telegram"]);
    expect(await app.repos.turnRuns.get(first.turnRun.id)).toMatchObject({ status: "succeeded", locale: "ru", origin: "web" });
    expect(await app.repos.turnRuns.get(second.turnRun.id)).toMatchObject({ status: "succeeded", locale: "ru", origin: "telegram" });
    expect((await app.conversations.settings(1001)).memoryEnabled).toBe(false);
  });

  it("keeps fork visibility and compaction consistent across frontends", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "Parent", origin: "web" });
    await app.conversations.accept({ userId: 1001, threadId: thread.id, source: { kind: "web", requestId: randomUUID() },
      kind: "text", text: "Before fork", content: { text: "Before fork" } });
    const point = (await app.repos.messages.latest(thread.id))!;
    const fork = await app.conversations.fork({ userId: 1001, threadId: thread.id, origin: "telegram", messageId: point.id });
    expect(fork).toMatchObject({ parent_thread_id: thread.id, fork_point_message_id: point.id });
    expect(app.fork).toHaveBeenCalledWith(expect.objectContaining({ id: thread.id }), expect.objectContaining({ id: fork.id }),
      expect.objectContaining({ tg_id: 1001 }), "checkpoint", expect.any(AbortSignal));
    expect(await (await app.conversations.compact(1001, fork.id)).completion).toBe(2);
    expect(app.compact).toHaveBeenCalledTimes(1);
  });

  it("reports the fixed fork point before the model checkpoint is copied", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "Point", origin: "telegram" });
    await app.conversations.accept({ userId: 1001, threadId: thread.id, source: { kind: "web", requestId: randomUUID() },
      kind: "text", text: "Before fork", content: { text: "Before fork" } });
    const order: string[] = [];
    app.fork.mockImplementationOnce(async () => { order.push("codex fork"); });
    const fork = await app.conversations.fork({ userId: 1001, threadId: thread.id, origin: "telegram",
      onPointFixed: () => order.push("point fixed") });
    expect(order).toEqual(["point fixed", "codex fork"]);
    expect(fork.fork_point_message_id).toBe((await app.repos.messages.latest(thread.id))!.id);
  });

  it("records progress and duration, coalesces duplicate requests, and preserves the completed action", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "Compact", origin: "web" });
    const finish = deferred<number>();
    app.compact.mockImplementation(() => finish.promise);
    const run = await app.conversations.compact(1001, thread.id);
    const same = await app.conversations.compact(1001, thread.id);
    expect(same.messageId).toBe(run.messageId);
    await vi.waitFor(() => expect(app.compact).toHaveBeenCalledOnce());
    const before = await app.repos.messages.get(run.messageId);
    expect(before?.role).toBe("system");
    const active = savedCompactionAction(before!.content_json);
    expect(active?.status).toBe("running");
    finish.resolve(12);
    expect(await run.completion).toBe(12);
    const saved = savedCompactionAction((await app.repos.messages.get(run.messageId))!.content_json);
    expect(saved).toMatchObject({ status: "succeeded", messagesCompacted: 12 });
    if (saved?.status !== "succeeded") throw new Error("Missing completed action");
    expect(saved.finishedAt).toBeGreaterThanOrEqual(saved.startedAt);
    expect((await app.repos.messages.listThread(thread.id))).toHaveLength(1);
  });

  it("records native compaction without inventing a message count", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "Compact", origin: "web" });
    app.compact.mockResolvedValueOnce(null);
    const run = await app.conversations.compact(1001, thread.id);
    await expect(run.completion).resolves.toBeNull();
    expect(savedCompactionAction((await app.repos.messages.get(run.messageId))!.content_json))
      .toMatchObject({ status: "succeeded", messagesCompacted: null });
  });

  it("distinguishes a missing Codex context from a transient provider failure", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "New", origin: "web" });
    app.compact.mockRejectedValueOnce(new MissingCodexContext());
    const run = await app.conversations.compact(1001, thread.id);
    await expect(run.completion).rejects.toBeInstanceOf(MissingCodexContext);
    expect(savedCompactionAction((await app.repos.messages.get(run.messageId))!.content_json))
      .toMatchObject({ status: "failed", reason: "no_context" });
  });

  it("records a provider failure and permits a retry", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "Retry", origin: "web" });
    app.compact.mockRejectedValueOnce(new Error("Private provider failure detail"));
    const run = await app.conversations.compact(1001, thread.id);
    await expect(run.completion).rejects.toThrow("Private provider failure detail");
    const saved = (await app.repos.messages.get(run.messageId))!;
    expect(savedCompactionAction(saved.content_json)).toMatchObject({ status: "failed", reason: "failed" });
    expect(saved.text_plain).not.toContain("Private provider");
    const retry = await app.conversations.compact(1001, thread.id);
    expect(retry.messageId).not.toBe(run.messageId);
    await retry.completion;
  });

  it("denies revoked accounts and cross-user access before durable writes", async () => {
    const thread = await app.conversations.create({ userId: 1001, title: "Private", origin: "web" });
    await app.access.allow(1002);
    await app.repos.users.ensure({ tgId: 1002, lang: "en" });
    await expect(app.conversations.thread(1002, thread.id)).rejects.toMatchObject({ status: 404 });
    await app.access.revoke(1001);
    await expect(app.conversations.accept({ userId: 1001, threadId: thread.id,
      source: { kind: "telegram", chatId: 1001, updates: [{ updateId: 21, messageId: 22 }] },
      kind: "text", text: "Blocked", content: { text: "Blocked" } })).rejects.toMatchObject({ status: 403 });
    expect(await app.db.db.query(sql`select * from messages`)).toHaveLength(0);
    expect(await app.db.db.query(sql`select * from turn_runs`)).toHaveLength(0);
  });
});

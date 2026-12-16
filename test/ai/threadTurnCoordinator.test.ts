import { telegramTurnFrontend } from "../../src/telegram/turnFrontend.js";
import { fixtureUuid } from "./uuid.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { ThreadTurnCoordinator } from "../../src/ai/threadTurnCoordinator.js";
import type { TurnInput } from "../../src/ai/types.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos, type Repos } from "../../src/db/repos/index.js";
import { createLogger } from "../../src/logger.js";

describe("ThreadTurnCoordinator", () => {
  let db: AppDatabase;
  let repos: Repos;

  beforeEach(async () => {
    db = createDatabase(loadTestConfig());
    await db.initialize();
    repos = createRepos(db.db, db.search);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await db.destroy();
  });

  it("ignores a stale cancellation callback after the next turn starts", async () => {
    const { userId, threadId } = await ownership(repos, 898);
    const started = deferred<TurnInput>();
    let previousCancel: TurnInput["onCancel"];
    const coordinator = createCoordinator(db, repos, async input => {
      if (input.text === "first") {
        previousCancel = input.onCancel;
        await confirmDelivery(input);
      } else {
        started.resolve(input);
        await waitForAbort(input.signal!);
      }
    });
    try {
      await coordinator.accept(request(userId, threadId, 58_001, "first"));
      await coordinator.waitForIdle();
      await coordinator.accept(request(userId, threadId, 58_002, "second"));
      const current = await started.promise;
      expect(await previousCancel?.()).toBe(false);
      expect(current.signal?.aborted).toBe(false);
      expect(await current.onCancel?.()).toBe(true);
      await coordinator.waitForIdle();
      expect((await repos.turnRuns.listForThread(threadId)).map(run => run.status)).toEqual(["succeeded", "cancelled"]);
    } finally { await coordinator.shutdown(); }
  });

  it.each(["failure", "cancel"])("retains inference usage when a turn ends in %s before delivery", async outcome => {
    const { userId, threadId } = await ownership(repos, 899);
    const started = deferred<void>();
    const usage = { inputTokens: 100, outputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 0, totalTokens: 310, cacheReadRatio: 2 / 3 };
    const coordinator = createCoordinator(db, repos, async input => {
      started.resolve();
      if (outcome === "cancel") await waitForAbort(input.signal!);
      await input.onInferenceUsage?.({ provider: "openai-codex", model: "gpt-test", usage });
      if (outcome === "failure") throw new Error("tool failed after inference");
    });
    try {
      await coordinator.accept(request(userId, threadId, 59_001, "work"));
      await started.promise;
      if (outcome === "cancel") await coordinator.cancelActive(threadId);
      await coordinator.waitForIdle();
      const run = (await repos.turnRuns.listForThread(threadId))[0]!;
      expect(run.status).toBe(outcome === "cancel" ? "cancelled" : "failed");
      expect(JSON.parse(run.usage_json!)).toEqual(usage);
      expect(run.model).toBe("gpt-test");
      await repos.turnRuns.recordUsage(run.id, "other-owner", { usage: {} });
      expect((await repos.turnRuns.get(run.id))?.usage_json).toBe(run.usage_json);
    } finally { await coordinator.shutdown(); }
  });

  it.each(["success", "failure", "cancel"])("clears all source reactions after %s", async (outcome) => {
    const { userId, threadId } = await ownership(repos, 850);
    const started = deferred<void>();
    const release = deferred<void>();
    const setMessageReaction = vi.fn(async (_payload: unknown) => true);
    const coordinator = createCoordinator(db, repos, async (input) => {
      started.resolve();
      if (outcome === "cancel") await waitForAbort(input.signal!);
      else {
        await release.promise;
        if (outcome === "failure") throw new Error("generation failed");
        await confirmDelivery(input);
      }
    }, undefined, {}, { raw: { setMessageReaction } } as never);
    await coordinator.accept({
      ...request(userId, threadId, 50_001, "album or burst"),
      sources: [{ updateId: 50_001, messageId: 101 }, { updateId: 50_002, messageId: 102 }],
    });
    await started.promise;
    for (const messageId of [101, 102]) {
      expect(setMessageReaction).toHaveBeenCalledWith({
        chat_id: userId, message_id: messageId, reaction: [{ type: "emoji", emoji: "👀" }],
      }, expect.any(AbortSignal));
    }
    if (outcome === "cancel") await coordinator.cancelActive(threadId);
    else release.resolve();
    await coordinator.waitForIdle();
    expect(setMessageReaction.mock.calls.slice(-2).map(([payload]) => payload)).toEqual([
      { chat_id: userId, message_id: 101, reaction: [] },
      { chat_id: userId, message_id: 102, reaction: [] },
    ]);
    const calls = setMessageReaction.mock.calls.length;
    await coordinator.accept(request(userId, threadId, 50_001, "duplicate"));
    expect(setMessageReaction).toHaveBeenCalledTimes(calls);
    await coordinator.shutdown();
  });

  it("still delivers when Telegram rejects reactions", async () => {
    const { userId, threadId } = await ownership(repos, 851);
    const setMessageReaction = vi.fn(async () => { throw new Error("REACTION_INVALID"); });
    const coordinator = createCoordinator(db, repos, confirmDelivery, undefined, {}, {
      raw: { setMessageReaction },
    } as never);
    await coordinator.accept(request(userId, threadId, 51_001, "hello"));
    await coordinator.waitForIdle();
    expect((await repos.turnRuns.listForThread(threadId))[0]?.status).toBe("succeeded");
    expect(setMessageReaction).toHaveBeenLastCalledWith({ chat_id: userId, message_id: 61_001, reaction: [] }, expect.any(AbortSignal));
    await coordinator.shutdown();
  });

  it("starts generation while a reaction request is stalled", async () => {
    const { userId, threadId } = await ownership(repos, 852);
    const release = deferred<void>();
    const started = deferred<void>();
    const setMessageReaction = vi.fn(async () => { await release.promise; return true; });
    const coordinator = createCoordinator(db, repos, async (input) => {
      started.resolve();
      await confirmDelivery(input);
    }, undefined, {}, { raw: { setMessageReaction } } as never);
    const accepting = coordinator.accept(request(userId, threadId, 52_001, "hello"));
    try {
      expect(await Promise.race([started.promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 200))])).toBe(true);
    } finally {
      release.resolve();
      await accepting;
      await coordinator.shutdown();
    }
  });

  it("recovers cleanup for a turn finalized before the process stopped", async () => {
    const { userId, threadId } = await ownership(repos, 853);
    const accepted = await repos.turnRuns.accept(request(userId, threadId, 53_001, "hello"));
    await repos.turnRuns.markFailed(accepted.turnRun.id, "generation_failed");
    const setMessageReaction = vi.fn(async () => true);
    const coordinator = createCoordinator(db, repos, confirmDelivery, undefined, {}, { raw: { setMessageReaction } } as never);
    await coordinator.waitForIdle();
    expect(setMessageReaction).toHaveBeenCalledWith({ chat_id: userId, message_id: 63_001, reaction: [] }, expect.any(AbortSignal));
    await coordinator.shutdown();
  });

  it("lets only the live owner apply updates and closes steering before delivery", async () => {
    const { userId, threadId } = await ownership(repos, 901);
    const runs = repos.turnRuns;
    const first = await runs.accept(request(userId, threadId, 60_001, "original"));
    const active = (await runs.claimRunning(first.turnRun.id, "owner"))!;
    await runs.openSteering(active, "owner");
    const correction = request(userId, threadId, 60_002, "change it");
    const update = await runs.accept(correction);
    expect(update.queuedBehind).toBe(false);
    expect((await runs.pendingSteering(active, "other", true)).inputs).toEqual([]);
    await expect(runs.markSteered(active, "other", update.turnRun.id, "wrong")).rejects.toThrow();
    expect((await runs.pendingSteering(active, "owner", true)).inputs).toMatchObject([{ message: { id: update.userMessage.id } }]);
    await runs.markSteered(active, "owner", update.turnRun.id, "entry");
    expect(await runs.accept(correction)).toMatchObject({ created: false, turnRun: { status: "steered" } });
    expect(await repos.turnActivity.state(update.turnRun.id)).toMatchObject({ working: 1 });
    expect((await runs.pendingSteering(active, "owner", true)).inputs).toEqual([]);
    const late = await runs.accept(request(userId, threadId, 60_003, "next turn"));
    expect(late).toMatchObject({ queuedBehind: true, turnRun: { steer_into_id: null } });
    await runs.markSucceeded(active.id, null, "owner");
    expect(await repos.turnActivity.state(update.turnRun.id)).toMatchObject({ working: 0 });
    expect(await runs.nextQueued(threadId)).toEqual(late.turnRun);
  });

  it("recovers a pending correction if the owner dies before Codex records it", async () => {
    const { userId, threadId } = await ownership(repos, 902);
    const runs = repos.turnRuns;
    const first = await runs.accept(request(userId, threadId, 61_001, "original"));
    const active = (await runs.claimRunning(first.turnRun.id, "owner"))!;
    await runs.openSteering(active, "owner");
    const update = await runs.accept(request(userId, threadId, 61_002, "change it"));
    expect((await runs.pendingSteering(active, "owner", true)).inputs).toHaveLength(1);
    expect(await runs.claimRunning(update.turnRun.id, "other")).toBeUndefined();
    await runs.interruptStaleRunning({ now: Date.now() + 120_000 });
    expect(await runs.claimRunning(update.turnRun.id, "other")).toMatchObject({
      status: "running", steer_into_id: null, user_message_id: update.userMessage.id,
    });
    await expect(runs.markSteered(active, "owner", update.turnRun.id, "late")).rejects.toThrow();
  });

  it("stops pending corrections along with the active generation", async () => {
    const { userId, threadId } = await ownership(repos, 903);
    const started = deferred<void>();
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async input => {
      executed.push(input.text);
      if (input.text !== "original") return confirmDelivery(input);
      await input.steering!.open();
      started.resolve();
      await waitForAbort(input.signal!);
    });
    try {
      await coordinator.accept(request(userId, threadId, 62_001, "original"));
      await started.promise;
      const update = await coordinator.accept(request(userId, threadId, 62_002, "change it"));
      expect(update.queuedBehind).toBe(false);
      expect(await coordinator.cancelActive(threadId)).toBe(true);
      await coordinator.accept(request(userId, threadId, 62_003, "start again"));
      await coordinator.waitForIdle(threadId);
      expect(executed).toEqual(["original", "start again"]);
      expect((await repos.turnRuns.listForThread(threadId)).map(run => run.status))
        .toEqual(["cancelled", "cancelled", "succeeded"]);
      expect(await repos.turnActivity.pending(Date.now())).toEqual([]);
    } finally { await coordinator.shutdown(); }
  });

  it("runs identical messages with distinct update IDs FIFO and deduplicates a retried update", async () => {
    const { userId, threadId } = await ownership(repos, 801);
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const executed: Array<{ text: string; messageId: number }> = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push({ text: input.text, messageId: input.userMessageId! });
      if (executed.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      await confirmDelivery(input);
    });

    const first = await coordinator.accept(request(userId, threadId, 1001, "same text"));
    await firstStarted.promise;
    const second = await coordinator.accept(request(userId, threadId, 1002, "same text"));
    const duplicate = await coordinator.accept(request(userId, threadId, 1002, "same text"));

    expect(first.created).toBe(true);
    expect(second.created).toBe(true);
    expect(second.queuedBehind).toBe(true);
    expect(duplicate.created).toBe(false);
    expect(duplicate.turnRun.id).toBe(second.turnRun.id);
    expect(first.userMessage.id).not.toBe(second.userMessage.id);

    releaseFirst.resolve();
    await coordinator.waitForIdle();
    expect(executed).toEqual([
      { text: "same text", messageId: first.userMessage.id },
      { text: "same text", messageId: second.userMessage.id },
    ]);
    expect((await repos.turnRuns.listForThread(threadId)).map((run) => run.status))
      .toEqual(["succeeded", "succeeded"]);
    await coordinator.shutdown();
  });

  it("cancels only the active turn and continues with the queued turn", async () => {
    const { userId, threadId } = await ownership(repos, 802);
    const firstStarted = deferred<void>();
    const executed: string[] = [];
    const abort = vi.fn(async () => true);
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      if (input.text === "first") {
        firstStarted.resolve();
        await waitForAbort(input.signal!);
      } else {
        await confirmDelivery(input);
      }
    }, abort);

    await coordinator.accept(request(userId, threadId, 2001, "first"));
    await firstStarted.promise;
    await coordinator.accept(request(userId, threadId, 2002, "second"));
    await expect(coordinator.cancelActive(threadId)).resolves.toBe(true);
    await coordinator.waitForIdle();

    expect(abort).toHaveBeenCalledWith(threadId);
    expect(executed).toEqual(["first", "second"]);
    expect((await repos.turnRuns.listForThread(threadId)).map((run) => run.status))
      .toEqual(["cancelled", "succeeded"]);
    await coordinator.shutdown();
  });

  it("cancels the queued head when stop wins the indexing-to-claim race", async () => {
    const { userId, threadId } = await ownership(repos, 834);
    const indexingStarted = deferred<void>();
    const releaseIndexing = deferred<void>();
    const originalIndex = db.search.indexMessage.bind(db.search);
    let indexCalls = 0;
    vi.spyOn(db.search, "indexMessage").mockImplementation(async (...args) => {
      indexCalls += 1;
      if (indexCalls === 2) {
        indexingStarted.resolve();
        await releaseIndexing.promise;
      }
      return originalIndex(...args);
    });
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });

    await coordinator.accept(request(userId, threadId, 34_001, "cancel before claim"));
    await indexingStarted.promise;
    await expect(coordinator.cancelActive(threadId)).resolves.toBe(true);
    releaseIndexing.resolve();
    await coordinator.waitForIdle(threadId);

    expect(executed).toEqual([]);
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({
        status: "cancelled",
        failure_code: "user_cancelled",
        cancel_requested_at: expect.any(Number),
      }),
    ]);
    await coordinator.shutdown();
  });

  it.each(["indexing", "handoff", "duplicate"])("honors intake cancellation during %s without cancelling an older turn", async stage => {
    const duplicate = stage === "duplicate";
    const { userId, threadId } = await ownership(repos, 835);
    const started = deferred<void>();
    const release = deferred<void>();
    const indexing = deferred<void>();
    const releaseIndexing = deferred<void>();
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async input => {
      executed.push(input.text);
      started.resolve();
      await release.promise;
      await confirmDelivery(input);
    });
    try {
      await coordinator.accept(request(userId, threadId, 35_001, "earlier turn"));
      await started.promise;
      if (stage === "handoff") {
        const accept = repos.turnRuns.accept.bind(repos.turnRuns);
        vi.spyOn(repos.turnRuns, "accept").mockImplementationOnce(async input => {
          const accepted = await accept(input);
          indexing.resolve();
          await releaseIndexing.promise;
          return accepted;
        });
      } else {
        const index = repos.turnRuns.indexMessageForRun.bind(repos.turnRuns);
        vi.spyOn(repos.turnRuns, "indexMessageForRun").mockImplementationOnce(async run => {
          indexing.resolve();
          await releaseIndexing.promise;
          return index(run);
        });
      }
      const controller = new AbortController();
      const accepting = coordinator.accept({
        ...request(userId, threadId, duplicate ? 35_001 : 35_002, "cancelled upload"),
        signal: controller.signal,
      });
      const rejected = expect(accepting).rejects.toThrow("Intake stopped");
      await indexing.promise;
      controller.abort(new Error("Intake stopped"));
      if (stage === "indexing") {
        await vi.waitFor(async () => {
          expect((await repos.turnRuns.listForThread(threadId)).map(run => run.status))
            .toEqual(["running", "cancelled"]);
        });
      }
      releaseIndexing.resolve();
      await rejected;
      release.resolve();
      await coordinator.waitForIdle();
      expect(executed).toEqual(["earlier turn"]);
      expect((await repos.turnRuns.listForThread(threadId)).map(run => run.status))
        .toEqual(duplicate ? ["succeeded"] : ["succeeded", "cancelled"]);
    } finally {
      releaseIndexing.resolve();
      release.resolve();
      await coordinator.shutdown();
    }
  });

  it("marks stale running work interrupted and resumes only queued work", async () => {
    const { userId, threadId } = await ownership(repos, 803);
    const stale = await repos.turnRuns.accept(request(userId, threadId, 3001, "stale"));
    const queued = await repos.turnRuns.accept(request(userId, threadId, 3002, "resume"));
    await repos.turnRuns.claimRunning(stale.turnRun.id, "expired-owner", Date.now() - 1);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });

    await coordinator.waitForIdle();

    expect(executed).toEqual(["resume"]);
    expect((await repos.turnRuns.listForThread(threadId)).map((run) => run.status))
      .toEqual(["interrupted", "succeeded"]);
    expect(queued.turnRun.status).toBe("queued");
    await coordinator.shutdown();
  });

  it("discovers turns accepted by another coordinator after startup", async () => {
    vi.useFakeTimers();
    const target = await ownership(repos, 830);
    const idle = await ownership(repos, 831);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });
    await coordinator.waitForIdle(idle.threadId);

    await repos.turnRuns.accept(request(target.userId, target.threadId, 30_001, "accepted by peer"));
    await vi.advanceTimersByTimeAsync(5_000);
    await coordinator.waitForIdle(target.threadId);

    expect(executed).toEqual(["accepted by peer"]);
    expect(await repos.turnRuns.listForThread(target.threadId)).toEqual([
      expect.objectContaining({ status: "succeeded" }),
    ]);
    await coordinator.shutdown();
  });

  it("registers the same persisted reply once across repeated delivery notifications", async () => {
    const { userId, threadId } = await ownership(repos, 804);
    const register = vi.spyOn(repos.turnRuns, "markAwaitingDelivery");
    const coordinator = createCoordinator(db, repos, async input => {
      const result = { assistantMessageId: input.userMessageId! };
      await Promise.all([input.onAwaitingDelivery?.(result), input.onAwaitingDelivery?.(result)]);
      await input.onAwaitingDelivery?.(result);
      await expect(input.onAwaitingDelivery?.({ assistantMessageId: result.assistantMessageId + 1 })).rejects.toThrow("different reply");
      await input.onDeliveryConfirmed?.(result);
    });
    await coordinator.accept(request(userId, threadId, 8042, "repeat notification"));
    await coordinator.waitForIdle(threadId);
    expect(register).toHaveBeenCalledOnce();
    expect(await repos.turnRuns.listForThread(threadId)).toMatchObject([{ status: "succeeded" }]);
    await coordinator.shutdown();
  });

  it("retains the first delivery outcome when a late callback arrives during a failed write", async () => {
    const { userId, threadId } = await ownership(repos, 804);
    const retry = vi.spyOn(repos.turnRuns, "markSucceeded").mockRejectedValueOnce(new Error("database unavailable"));
    const coordinator = createCoordinator(db, repos, async (input) => {
      await input.onAwaitingDelivery?.({ assistantMessageId: 77 });
      await expect(input.onDeliveryConfirmed?.({ assistantMessageId: 77 })).rejects.toThrow("database unavailable");
      await input.onDeliveryUnknown?.({ assistantMessageId: 78, failureCode: "late_callback" });
    });
    await coordinator.accept(request(userId, threadId, 8041, "first outcome wins"));
    await coordinator.waitForIdle(threadId);

    expect(retry).toHaveBeenCalledTimes(2);
    expect(await repos.turnRuns.listForThread(threadId)).toMatchObject([
      { status: "succeeded", delivery_status: "delivered", result_message_id: 77 },
    ]);
    await coordinator.shutdown();
  });

  it("keeps the specific execution failure when an interruption notice is delivered", async () => {
    const { userId, threadId } = await ownership(repos, 804);
    const coordinator = createCoordinator(db, repos, async input => {
      await input.onExecutionFailure?.("response_truncated");
      await input.onAwaitingDelivery?.({ assistantMessageId: 77 });
      await input.onDeliveryConfirmed?.({ assistantMessageId: 77 });
    });
    await coordinator.accept(request(userId, threadId, 4001, "interrupted"));
    await coordinator.waitForIdle();
    expect(await repos.turnRuns.listForThread(threadId)).toMatchObject([{
      status: "failed", delivery_status: "delivered", failure_code: "response_truncated", result_message_id: 77,
    }]);
    await coordinator.shutdown();
  });

  it.each(["confirmed", "unknown", "rejected"] as const)("persists %s delivery after a transient bookkeeping failure without replaying the turn", async (outcome) => {
    const { userId, threadId } = await ownership(repos, 804);
    vi.spyOn(repos.turnRuns, outcome === "confirmed" ? "markSucceeded" : "markFailed")
      .mockRejectedValueOnce(new Error("temporary database outage"));
    let executions = 0;
    const coordinator = createCoordinator(db, repos, async (input) => {
      executions += 1;
      await input.onAwaitingDelivery?.({ assistantMessageId: 77 });
      try {
        if (outcome === "confirmed") await input.onDeliveryConfirmed?.({ assistantMessageId: 77 });
        else await (outcome === "unknown" ? input.onDeliveryUnknown : input.onDeliveryFailed)?.({
          assistantMessageId: 77,
          failureCode: `telegram_delivery_${outcome}`,
        });
      } catch {
        // The engine reports errors but suppresses a duplicate final send once
        // delivery has begun. Finalization must retain Telegram's actual outcome.
        await input.onExecutionFailure?.("agent_execution_failed");
      }
    });

    await coordinator.accept(request(userId, threadId, 4001, "ambiguous"));
    await coordinator.waitForIdle();

    expect(executions).toBe(1);
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({
        status: outcome === "confirmed" ? "succeeded" : "failed",
        delivery_status: outcome === "confirmed" ? "delivered" : outcome === "unknown" ? "unknown" : "failed",
        result_message_id: 77,
        failure_code: outcome === "confirmed" ? null : `telegram_delivery_${outcome}`,
      }),
    ]);
    await coordinator.shutdown();
  });

  it("commits attachment associations with acceptance and repairs them on a duplicate update", async () => {
    const { userId, threadId } = await ownership(repos, 805);
    const file = await repos.files.insertFile({
      userId,
      threadId,
      type: "pdf",
      mimeType: "application/pdf",
      extractionStatus: "source_only",
      name: "queued.pdf",
      size: 100,
      isInline: false,
    });
    const input = {
      ...request(userId, threadId, 5001, "inspect the PDF"),
      attachments: [{ fileId: file.id, displayName: "queued.pdf", caption: "inspect" }],
    };

    const accepted = await repos.turnRuns.accept(input);
    expect(await repos.files.listForMessage(accepted.userMessage.id)).toEqual([
      expect.objectContaining({ id: file.id }),
    ]);

    await db.db.execute(sql`delete from message_files where message_id = ${accepted.userMessage.id}`);
    await db.db.execute(sql`update files set message_id = null where id = ${file.id}`);
    const duplicate = await repos.turnRuns.accept(input);

    expect(duplicate.created).toBe(false);
    expect(await repos.files.listForMessage(accepted.userMessage.id)).toEqual([
      expect.objectContaining({ id: file.id }),
    ]);
  });

  it("does not recurse on a non-race failure in a mixed existing-source batch", async () => {
    const { userId, threadId } = await ownership(repos, 815);
    await repos.turnRuns.accept(request(userId, threadId, 15_001, "already accepted"));
    const transaction = vi.spyOn(db.db, "transaction");

    await expect(repos.turnRuns.accept({
      ...request(userId, threadId, 15_002, "already accepted\n\nmissing attachment"),
      sources: [
        { updateId: 15_001, messageId: 25_001 },
        { updateId: 15_002, messageId: 25_002 },
      ],
      attachments: [{ fileId: fixtureUuid(999_999), telegramMessageId: 25_002 }],
    })).rejects.toThrow("does not exist");

    expect(transaction).toHaveBeenCalledTimes(1);
    expect(await repos.turnRuns.listForThread(threadId)).toHaveLength(1);
  });

  it("does not claim a later or concurrent turn while a thread owner is active", async () => {
    const { userId, threadId } = await ownership(repos, 806);
    const first = await repos.turnRuns.accept(request(userId, threadId, 6001, "first"));
    const second = await repos.turnRuns.accept(request(userId, threadId, 6002, "second"));

    await expect(repos.turnRuns.claimRunning(second.turnRun.id)).resolves.toBeUndefined();
    await expect(repos.turnRuns.claimRunning(first.turnRun.id)).resolves.toMatchObject({ status: "running" });
    await expect(repos.turnRuns.claimRunning(second.turnRun.id)).resolves.toBeUndefined();
    await repos.turnRuns.markSucceeded(first.turnRun.id);
    await expect(repos.turnRuns.claimRunning(second.turnRun.id)).resolves.toMatchObject({ status: "running" });
  });

  it("interrupts a crashed pre-lease owner after the rolling-deploy grace period", async () => {
    const { userId, threadId } = await ownership(repos, 814);
    const first = await repos.turnRuns.accept(request(userId, threadId, 14_001, "legacy active"));
    const second = await repos.turnRuns.accept(request(userId, threadId, 14_002, "resume after grace"));
    await repos.turnRuns.claimRunning(first.turnRun.id, "old-process", Date.now() + 60_000);
    await db.db.execute(sql`
      update turn_runs set owner_id = null, lease_expires_at = null, updated_at = 100
      where id = ${first.turnRun.id}
    `);

    await expect(repos.turnRuns.claimRunning(
      second.turnRun.id,
      "new-process",
      Date.now() + 60_000,
      101,
    )).resolves.toMatchObject({ status: "running", owner_id: "new-process" });
    expect((await repos.turnRuns.listForThread(threadId)).map((run) => run.status))
      .toEqual(["interrupted", "running"]);
  });

  it.each(["running", "awaiting_delivery"] as const)("recovers a stale legacy %s turn when normal turns are unlimited", async (status) => {
    const { userId, threadId } = await ownership(repos, 834);
    const first = await repos.turnRuns.accept(request(userId, threadId, 34_001, "stale legacy"));
    await repos.turnRuns.accept(request(userId, threadId, 34_002, "queued successor"));
    await repos.turnRuns.claimRunning(first.turnRun.id, "old-process", Date.now() + 60_000);
    await db.db.execute(sql`
      update turn_runs set status = ${status}, owner_id = null, lease_expires_at = null, updated_at = 100
      where id = ${first.turnRun.id}
    `);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });
    try {
      await coordinator.waitForIdle(threadId);
      expect(executed).toEqual(["queued successor"]);
      expect((await repos.turnRuns.listForThread(threadId)).map((run) => run.status))
        .toEqual(["interrupted", "succeeded"]);
    } finally { await coordinator.shutdown(); }
  });

  it.each([0, 120_000])("preserves recent legacy work through its grace period with a %i ms turn timeout", async (turnTimeoutMs) => {
    vi.useFakeTimers();
    const target = await ownership(repos, 832);
    const idle = await ownership(repos, 833);
    const first = await repos.turnRuns.accept(request(target.userId, target.threadId, 32_001, "legacy unlimited"));
    await repos.turnRuns.accept(request(target.userId, target.threadId, 32_002, "queued successor"));
    await repos.turnRuns.claimRunning(first.turnRun.id, "old-process", Date.now() + 60_000);
    await db.db.execute(sql`
      update turn_runs set owner_id = null, lease_expires_at = null, updated_at = ${Date.now()}
      where id = ${first.turnRun.id}
    `);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    }, vi.fn(async () => false), { CODEX_TURN_TIMEOUT_MS: turnTimeoutMs, LEGACY_TURN_RECOVERY_GRACE_MS: 15_000 });
    await coordinator.waitForIdle(idle.threadId);

    const graceMs = turnTimeoutMs > 0 ? turnTimeoutMs + 60_000 : 15_000;
    await vi.advanceTimersByTimeAsync(graceMs - 1_000);

    expect(executed).toEqual([]);
    expect((await repos.turnRuns.listForThread(target.threadId)).map((run) => run.status))
      .toEqual(["running", "queued"]);

    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.waitForIdle(target.threadId);
    expect(executed).toEqual(["queued successor"]);
    expect((await repos.turnRuns.listForThread(target.threadId)).map((run) => run.status))
      .toEqual(["interrupted", "succeeded"]);
    await coordinator.shutdown();
  });

  it("preserves a valid remote ownership lease beyond the legacy recovery grace period", async () => {
    vi.useFakeTimers();
    const target = await ownership(repos, 835);
    const idle = await ownership(repos, 836);
    const first = await repos.turnRuns.accept(request(target.userId, target.threadId, 35_001, "remote leased turn"));
    await repos.turnRuns.accept(request(target.userId, target.threadId, 35_002, "queued successor"));
    await repos.turnRuns.claimRunning(first.turnRun.id, "remote-process", Date.now() + 60_000);
    await db.db.execute(sql`update turn_runs set updated_at = 100 where id = ${first.turnRun.id}`);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    }, undefined, { LEGACY_TURN_RECOVERY_GRACE_MS: 1_000 });
    await coordinator.waitForIdle(idle.threadId);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(executed).toEqual([]);
    expect((await repos.turnRuns.listForThread(target.threadId)).map((run) => run.status))
      .toEqual(["running", "queued"]);
    await repos.turnRuns.markSucceeded(first.turnRun.id, null, "remote-process");
    await vi.advanceTimersByTimeAsync(1_000);
    await coordinator.waitForIdle(target.threadId);
    expect(executed).toEqual(["queued successor"]);
    await coordinator.shutdown();
  });

  it("keeps the first delivery outcome across duplicate callbacks from a live owner", async () => {
    const { userId, threadId } = await ownership(repos, 823);
    const { turnRun, userMessage } = await repos.turnRuns.accept(request(userId, threadId, 23_001, "one outcome"));
    const owner = "live-process";
    await repos.turnRuns.claimRunning(turnRun.id, owner, Date.now() + 60_000);
    const reply = { resultMessageId: userMessage.id };
    expect(await repos.turnRuns.markAwaitingDelivery(turnRun.id, reply, owner)).toBe(true);
    expect(await repos.turnRuns.markAwaitingDelivery(turnRun.id, reply, owner)).toBe(true);
    expect(await repos.turnRuns.markAwaitingDelivery(turnRun.id, reply, "another-process")).toBe(false);
    expect(await repos.turnRuns.markAwaitingDelivery(turnRun.id, { resultMessageId: userMessage.id + 1 }, owner)).toBe(false);
    await repos.turnRuns.markCancelled(turnRun.id, owner);
    expect((await repos.turnRuns.get(turnRun.id))?.status).toBe("awaiting_delivery");
    await repos.turnRuns.markSucceeded(turnRun.id, userMessage.id, owner);
    const completed = await repos.turnRuns.get(turnRun.id);
    expect(completed).toMatchObject({ status: "succeeded", delivery_status: "delivered" });
    await repos.turnRuns.markFailed(turnRun.id, "late_failure", "unknown", owner);
    await repos.turnRuns.markCancelled(turnRun.id);
    await repos.turnRuns.markSucceeded(turnRun.id, null, owner);
    expect(await repos.turnRuns.get(turnRun.id)).toEqual(completed);
  });

  it("refuses a delivery registration lookup that arrives after its lease deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { userId, threadId } = await ownership(repos, 823);
    const { turnRun, userMessage } = await repos.turnRuns.accept(request(userId, threadId, 23_002, "delayed lookup"));
    const owner = "delayed-owner";
    const deadline = Date.now() + 1_000;
    await repos.turnRuns.claimRunning(turnRun.id, owner, deadline);
    const reply = { resultMessageId: userMessage.id };
    expect(await repos.turnRuns.markAwaitingDelivery(turnRun.id, reply, owner)).toBe(true);
    const delayed = createRepos({ ...db.db, async query<T extends object>(statement: ReturnType<typeof sql>) {
      const rows = await db.db.query<T>(statement);
      if (rows.length) vi.setSystemTime(deadline);
      return rows;
    } }, db.search);
    expect(await delayed.turnRuns.markAwaitingDelivery(turnRun.id, reply, owner)).toBe(false);
  });

  it("fences terminal writes from an owner whose lease expired", async () => {
    const { userId, threadId } = await ownership(repos, 822);
    const accepted = await repos.turnRuns.accept(request(userId, threadId, 22_001, "expired owner"));
    await repos.turnRuns.claimRunning(accepted.turnRun.id, "expired-process", Date.now() - 1);

    await repos.turnRuns.markSucceeded(accepted.turnRun.id, accepted.userMessage.id, "expired-process");
    expect(await repos.turnRuns.get(accepted.turnRun.id)).toMatchObject({ status: "running" });
    await repos.turnRuns.interruptStaleRunning();
    await repos.turnRuns.markFailed(accepted.turnRun.id, "late_failure", "failed", "expired-process");

    expect(await repos.turnRuns.get(accepted.turnRun.id)).toMatchObject({
      status: "interrupted",
      owner_id: null,
      lease_expires_at: null,
      failure_code: "process_interrupted",
    });
  });

  it("rejects late cancellation once final delivery has acquired its barrier", async () => {
    const { userId, threadId } = await ownership(repos, 807);
    const deliveryStarted = deferred<void>();
    const release = deferred<void>();
    const coordinator = createCoordinator(db, repos, async (input) => {
      expect(input.onDeliveryStarting?.()).toBe(true);
      deliveryStarted.resolve();
      await release.promise;
      await confirmDelivery(input);
    });

    await coordinator.accept(request(userId, threadId, 7001, "deliver"));
    await deliveryStarted.promise;
    await expect(coordinator.cancelActive(threadId)).resolves.toBe(false);
    release.resolve();
    await coordinator.waitForIdle();

    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({ status: "succeeded" }),
    ]);
    await coordinator.shutdown();
  });

  it("supervises a transient drain failure and later executes the queued turn", async () => {
    const { userId, threadId } = await ownership(repos, 808);
    const originalNextQueued = repos.turnRuns.nextQueued.bind(repos.turnRuns);
    let failOnce = true;
    vi.spyOn(repos.turnRuns, "nextQueued").mockImplementation(async (id) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("temporary database outage");
      }
      return originalNextQueued(id);
    });
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });

    await coordinator.accept(request(userId, threadId, 8001, "retry me"));
    await coordinator.waitForIdle();

    expect(executed).toEqual(["retry me"]);
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({ status: "succeeded" }),
    ]);
    await coordinator.shutdown();
  });

  it("persists the new portion of a mixed duplicate and new-source batch", async () => {
    const { userId, threadId } = await ownership(repos, 809);
    const firstFile = await repos.files.insertFile({
      userId,
      threadId,
      type: "txt",
      name: "first.txt",
      size: 5,
      contentMd: "first",
      isInline: true,
    });
    const secondFile = await repos.files.insertFile({
      userId,
      threadId,
      type: "txt",
      name: "second.txt",
      size: 6,
      contentMd: "second",
      isInline: true,
    });
    const firstInput = {
      ...request(userId, threadId, 9001, "first"),
      attachments: [{ fileId: firstFile.id, telegramMessageId: 19_001 }],
    };
    const first = await repos.turnRuns.accept(firstInput);
    const mixed = await repos.turnRuns.accept({
      ...request(userId, threadId, 9002, "first\n\nsecond"),
      sources: [
        {
          updateId: 9001,
          messageId: 19_001,
          payload: {
            kind: "file",
            textPlain: "first",
            content: { text: "first", captions: [], files: [{ id: firstFile.id }] },
          },
        },
        {
          updateId: 9002,
          messageId: 19_002,
          payload: {
            kind: "file",
            textPlain: "second",
            content: { text: "second", captions: [], files: [{ id: secondFile.id }] },
          },
        },
      ],
      attachments: [
        { fileId: firstFile.id, telegramMessageId: 19_001 },
        { fileId: secondFile.id, telegramMessageId: 19_002 },
      ],
    });

    expect(first.created).toBe(true);
    expect(mixed.created).toBe(true);
    expect(mixed.turnRun.id).not.toBe(first.turnRun.id);
    expect(mixed.userMessage.text_plain).toBe("second");
    expect(JSON.parse(mixed.userMessage.content_json)).toEqual({
      text: "second",
      captions: [],
      files: [{ id: secondFile.id }],
    });
    expect(await repos.files.listForMessage(mixed.userMessage.id)).toEqual([
      expect.objectContaining({ id: secondFile.id }),
    ]);
    const sources = await db.db.query<{ turn_run_id: number; telegram_update_id: number }>(sql`
      select turn_run_id, telegram_update_id from turn_run_sources order by telegram_update_id
    `);
    expect(sources).toEqual([
      { turn_run_id: first.turnRun.id, telegram_update_id: 9001 },
      { turn_run_id: mixed.turnRun.id, telegram_update_id: 9002 },
    ]);
  });

  it.each(["shutdown", "cancel"])("does not accept a turn after %s while recovery is pending", async reason => {
    const { userId, threadId } = await ownership(repos, 810);
    const recoveryStarted = deferred<void>();
    const releaseRecovery = deferred<void>();
    vi.spyOn(repos.turnRuns, "interruptStaleRunning").mockImplementationOnce(async () => {
      recoveryStarted.resolve();
      await releaseRecovery.promise;
      return 0;
    });
    const coordinator = createCoordinator(db, repos, async () => undefined);
    await recoveryStarted.promise;
    const controller = new AbortController();
    const accepting = coordinator.accept({ ...request(userId, threadId, 10_001, "too late"), signal: controller.signal });
    const shuttingDown = reason === "shutdown" ? coordinator.shutdown() : undefined;
    if (reason === "cancel") controller.abort(new Error("Intake stopped"));
    releaseRecovery.resolve();

    await expect(accepting).rejects.toThrow(reason === "shutdown" ? "shutting down" : "Intake stopped");
    await shuttingDown;
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([]);
    await coordinator.shutdown();
  });

  it("retries transient startup recovery failures", async () => {
    const { userId, threadId } = await ownership(repos, 816);
    const recover = repos.turnRuns.interruptStaleRunning.bind(repos.turnRuns);
    const recovery = vi.spyOn(repos.turnRuns, "interruptStaleRunning")
      .mockRejectedValueOnce(new Error("temporary recovery outage"))
      .mockImplementation(recover);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });

    await coordinator.accept(request(userId, threadId, 16_001, "accepted after recovery"));
    await coordinator.waitForIdle();

    expect(recovery.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(executed).toEqual(["accepted after recovery"]);
    await coordinator.shutdown();
  });

  it("preserves a live turn owned by an overlapping coordinator", async () => {
    const { userId, threadId } = await ownership(repos, 811);
    const active = await repos.turnRuns.accept(request(userId, threadId, 11_001, "active elsewhere"));
    await repos.turnRuns.accept(request(userId, threadId, 11_002, "queued here"));
    await repos.turnRuns.claimRunning(active.turnRun.id, "other-process", Date.now() + 60_000);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(executed).toEqual([]);
    expect((await repos.turnRuns.listForThread(threadId)).map((run) => run.status))
      .toEqual(["running", "queued"]);
    await coordinator.shutdown();
  });

  it("aborts a local turn when its renewal remains pending past the owner lease", async () => {
    vi.useFakeTimers();
    const { userId, threadId } = await ownership(repos, 829);
    const started = deferred<void>();
    const aborted = deferred<void>();
    const abort = vi.fn(async () => true);
    vi.spyOn(repos.turnRuns, "renewLease").mockReturnValue(new Promise<boolean>(() => undefined));
    vi.spyOn(repos.turnRuns, "cancellationRequested").mockResolvedValue(false);
    const coordinator = createCoordinator(db, repos, async (input) => {
      started.resolve();
      await waitForAbort(input.signal!);
      aborted.resolve();
    }, abort);
    await coordinator.accept(request(userId, threadId, 29_001, "lease deadline"));
    await started.promise;

    await vi.advanceTimersByTimeAsync(60_000);
    await aborted.promise;

    expect(abort).toHaveBeenCalledWith(threadId);
    await coordinator.waitForIdle();
    await coordinator.shutdown();
  });

  it("waits for an externally owned turn before reporting a thread idle", async () => {
    const { userId, threadId } = await ownership(repos, 812);
    const active = await repos.turnRuns.accept(request(userId, threadId, 12_001, "external"));
    await repos.turnRuns.claimRunning(active.turnRun.id, "other-process", Date.now() + 60_000);
    const coordinator = createCoordinator(db, repos, async () => undefined);
    let settled = false;
    const waiting = coordinator.waitForIdle(threadId).then(() => { settled = true; });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(settled).toBe(false);
    await repos.turnRuns.markSucceeded(active.turnRun.id);
    await waiting;
    expect(settled).toBe(true);
    await coordinator.shutdown();
  });

  it("reaps an expired external owner while waiting for a thread to become idle", async () => {
    const { userId, threadId } = await ownership(repos, 817);
    const active = await repos.turnRuns.accept(request(userId, threadId, 17_001, "owner will disappear"));
    await repos.turnRuns.claimRunning(active.turnRun.id, "other-process", Date.now() + 50);
    const coordinator = createCoordinator(db, repos, async () => undefined);

    await coordinator.waitForIdle(threadId);

    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({ status: "interrupted" }),
    ]);
    await coordinator.shutdown();
  });

  it("routes cancellation to the coordinator that owns the turn", async () => {
    const { userId, threadId } = await ownership(repos, 818);
    const started = deferred<void>();
    const abort = vi.fn(async () => true);
    const owner = createCoordinator(db, repos, async (input) => {
      started.resolve();
      await waitForAbort(input.signal!);
    }, abort);
    await owner.accept(request(userId, threadId, 18_001, "cancel across processes"));
    await started.promise;
    const receiver = createCoordinator(db, repos, async () => undefined);

    await expect(receiver.cancelActive(threadId)).resolves.toBe(true);
    await owner.waitForIdle();

    expect(abort).toHaveBeenCalledWith(threadId);
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({ status: "cancelled", cancel_requested_at: expect.any(Number) }),
    ]);
    await receiver.shutdown();
    await owner.shutdown();
  });

  it("rejects the delivery transition when persisted cancellation wins the race", async () => {
    const { userId, threadId } = await ownership(repos, 819);
    const deliveryStarting = deferred<void>();
    const releaseDelivery = deferred<void>();
    const owner = createCoordinator(db, repos, async (input) => {
      expect(input.onDeliveryStarting?.()).toBe(true);
      deliveryStarting.resolve();
      await releaseDelivery.promise;
      await input.onAwaitingDelivery?.({ assistantMessageId: input.userMessageId! });
    });
    await owner.accept(request(userId, threadId, 19_001, "cancel before delivery"));
    await deliveryStarting.promise;
    const receiver = createCoordinator(db, repos, async () => undefined);

    await expect(receiver.cancelActive(threadId)).resolves.toBe(true);
    releaseDelivery.resolve();
    await owner.waitForIdle();

    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({
        status: "cancelled",
        delivery_status: "pending",
        cancel_requested_at: expect.any(Number),
      }),
    ]);
    await receiver.shutdown();
    await owner.shutdown();
  });

  it("reports local cancellation accepted when its durable write wins delivery", async () => {
    const { userId, threadId } = await ownership(repos, 824);
    const runnerStarted = deferred<void>();
    const startDelivery = deferred<void>();
    const deliveryStarted = deferred<void>();
    const owner = createCoordinator(db, repos, async (input) => {
      runnerStarted.resolve();
      await startDelivery.promise;
      expect(input.onDeliveryStarting?.()).toBe(true);
      deliveryStarted.resolve();
      await input.onAwaitingDelivery?.({ assistantMessageId: input.userMessageId! });
    });
    await owner.accept(request(userId, threadId, 24_001, "local cancellation race"));
    await runnerStarted.promise;
    const requestCancellation = repos.turnRuns.requestCancellation.bind(repos.turnRuns);
    vi.spyOn(repos.turnRuns, "requestCancellation").mockImplementationOnce(async (id) => {
      const requested = await requestCancellation(id);
      startDelivery.resolve();
      await deliveryStarted.promise;
      return requested;
    });

    await expect(owner.cancelActive(threadId)).resolves.toBe(true);
    await owner.waitForIdle();
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({ status: "cancelled", cancel_requested_at: expect.any(Number) }),
    ]);
    await owner.shutdown();
  });

  it("schedules a queued successor exposed while waiting for idle", async () => {
    const { userId, threadId } = await ownership(repos, 820);
    const empty = await ownership(repos, 821);
    const active = await repos.turnRuns.accept(request(userId, threadId, 20_001, "external owner"));
    await repos.turnRuns.claimRunning(active.turnRun.id, "other-process", Date.now() + 50);
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });
    await coordinator.waitForIdle(empty.threadId);
    await repos.turnRuns.accept(request(userId, threadId, 20_002, "take over queued work"));

    await coordinator.waitForIdle(threadId);

    expect(executed).toEqual(["take over queued work"]);
    expect((await repos.turnRuns.listForThread(threadId)).map((run) => run.status))
      .toEqual(["interrupted", "succeeded"]);
    await coordinator.shutdown();
  });

  it("holds a thread barrier across an operation and snapshots its fork point", async () => {
    const { userId, threadId } = await ownership(repos, 823);
    const before = await repos.messages.insert({
      threadId,
      role: "assistant",
      content: { text: "stable fork point" },
      textPlain: "stable fork point",
      codexTurnId: "pi-before",
    });
    const barrierStarted = deferred<void>();
    const releaseBarrier = deferred<void>();
    const executed: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      executed.push(input.text);
      await confirmDelivery(input);
    });
    const operation = coordinator.withThreadBarrier(threadId, "fork", async (snapshotMessageId) => {
      barrierStarted.resolve();
      await releaseBarrier.promise;
      return snapshotMessageId;
    });
    await barrierStarted.promise;

    const accepted = await coordinator.accept(request(userId, threadId, 23_001, "arrived during fork"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(executed).toEqual([]);
    releaseBarrier.resolve();

    await expect(operation).resolves.toBe(before.id);
    await coordinator.waitForIdle(threadId);
    expect(executed).toEqual(["arrived during fork"]);
    expect(accepted.userMessage.id).toBeGreaterThan(before.id);
    await coordinator.shutdown();
  });

  it("cancels a barrier still waiting for a running turn during shutdown", async () => {
    const { userId, threadId } = await ownership(repos, 832);
    const started = deferred<void>(), release = deferred<void>();
    const coordinator = createCoordinator(db, repos, async () => {
      started.resolve();
      await release.promise;
    });
    await coordinator.accept(request(userId, threadId, 32_001, "active"));
    await started.promise;
    const callback = vi.fn();
    const operation = coordinator.withThreadBarrier(threadId, "fork", callback);
    const rejection = expect(operation).rejects.toThrow();
    try {
      await coordinator.shutdown(10);
      await rejection;
      expect(callback).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await coordinator.waitForIdle();
    }
  });

  it.each([false, true])("keeps updates after a compaction request queued (steering enabled: %s)", async steering => {
    const { userId, threadId } = await ownership(repos, 830);
    const started = deferred<void>();
    const release = deferred<void>();
    const order: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      order.push(input.text);
      if (input.text === "active") {
        if (steering) await input.steering!.open();
        started.resolve();
        await release.promise;
        if (steering) {
          for (const { run, message } of await input.steering!.pending(true)) {
            order.push(message.text_plain);
            await input.steering!.applied(run.id, "entry");
          }
        }
      }
      await confirmDelivery(input);
    });
    await coordinator.accept(request(userId, threadId, 30_001, "active"));
    await started.promise;
    const before = await coordinator.accept(request(userId, threadId, 30_002, "before request"));
    expect(before.queuedBehind).toBe(!steering);
    const idle = vi.spyOn(coordinator, "waitForIdle");
    const operation = coordinator.withThreadBarrier(threadId, "compact", async () => { order.push("compact"); });
    await vi.waitFor(() => expect(idle).toHaveBeenCalledWith(threadId, false, before.turnRun.id));
    const after = await coordinator.accept(request(userId, threadId, 30_003, "after request"));
    expect(after.queuedBehind).toBe(true);
    release.resolve();

    await operation;
    await coordinator.waitForIdle(threadId);
    expect(order).toEqual(["active", "before request", "compact", "after request"]);
    await coordinator.shutdown();
  });

  it("still lets a fork wait for turns accepted while it waits", async () => {
    const { userId, threadId } = await ownership(repos, 831);
    const started = deferred<void>();
    const release = deferred<void>();
    const order: string[] = [];
    const coordinator = createCoordinator(db, repos, async (input) => {
      order.push(input.text);
      if (input.text === "active") {
        started.resolve();
        await release.promise;
      }
      await confirmDelivery(input);
    });
    await coordinator.accept(request(userId, threadId, 31_001, "active"));
    await started.promise;
    const operation = coordinator.withThreadBarrier(threadId, "fork", async () => { order.push("fork"); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await coordinator.accept(request(userId, threadId, 31_002, "after request"));
    release.resolve();

    await operation;
    expect(order).toEqual(["active", "after request", "fork"]);
    await coordinator.shutdown();
  });

  it("renews a thread barrier while the operation is still running", async () => {
    vi.useFakeTimers();
    const { threadId } = await ownership(repos, 825);
    const operationStarted = deferred<void>();
    const releaseOperation = deferred<void>();
    const renewBarrier = vi.spyOn(repos.turnRuns, "renewThreadBarrier");
    const coordinator = createCoordinator(db, repos, async (input) => {
      await confirmDelivery(input);
    });
    const operation = coordinator.withThreadBarrier(threadId, "compact", async () => {
      operationStarted.resolve();
      await releaseOperation.promise;
    });
    await operationStarted.promise;
    const [beforeRenewal] = await db.db.query<{ lease_expires_at: number }>(sql`
      select lease_expires_at from thread_operation_barriers where thread_id = ${threadId}
    `);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(renewBarrier).toHaveBeenCalledOnce();
    expect(renewBarrier.mock.calls[0]?.[0]).toBe(threadId);
    const [afterRenewal] = await db.db.query<{ lease_expires_at: number }>(sql`
      select lease_expires_at from thread_operation_barriers where thread_id = ${threadId}
    `);
    expect(afterRenewal!.lease_expires_at).toBeGreaterThan(beforeRenewal!.lease_expires_at);

    releaseOperation.resolve();
    await operation;
    await coordinator.shutdown();
  });

  it("aborts a thread operation when barrier ownership is lost", async () => {
    vi.useFakeTimers();
    const { threadId } = await ownership(repos, 826);
    const operationStarted = deferred<void>();
    vi.spyOn(repos.turnRuns, "renewThreadBarrier").mockResolvedValue(false);
    const coordinator = createCoordinator(db, repos, async (input) => {
      await confirmDelivery(input);
    });
    const operation = coordinator.withThreadBarrier(threadId, "compact", async (_snapshot, signal) => {
      operationStarted.resolve();
      await waitForAbort(signal);
      signal.throwIfAborted();
    });
    const rejection = expect(operation).rejects.toThrow("barrier lease was lost");
    await operationStarted.promise;

    await vi.advanceTimersByTimeAsync(10_000);
    await rejection;
    await coordinator.shutdown();
  });

  it("aborts a thread operation when renewal remains pending past the lease", async () => {
    vi.useFakeTimers();
    const { threadId } = await ownership(repos, 828);
    const operationStarted = deferred<void>();
    vi.spyOn(repos.turnRuns, "renewThreadBarrier").mockReturnValue(new Promise<boolean>(() => undefined));
    const coordinator = createCoordinator(db, repos, async (input) => {
      await confirmDelivery(input);
    });
    const operation = coordinator.withThreadBarrier(threadId, "fork", async (_snapshot, signal) => {
      operationStarted.resolve();
      await waitForAbort(signal);
      signal.throwIfAborted();
    });
    const rejection = expect(operation).rejects.toThrow("barrier lease was lost");
    await operationStarted.promise;

    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    await coordinator.shutdown();
  });

  it("retries a transient thread barrier release failure", async () => {
    const { threadId } = await ownership(repos, 827);
    const releaseBarrier = vi.spyOn(repos.turnRuns, "releaseThreadBarrier")
      .mockRejectedValueOnce(new Error("temporary database outage"));
    const coordinator = createCoordinator(db, repos, async (input) => {
      await confirmDelivery(input);
    });

    await expect(coordinator.withThreadBarrier(threadId, "fork", async () => "done"))
      .resolves.toBe("done");
    expect(releaseBarrier).toHaveBeenCalledTimes(2);
    await expect(db.db.query(sql`
      select thread_id from thread_operation_barriers where thread_id = ${threadId}
    `)).resolves.toEqual([]);
    await coordinator.shutdown();
  });

  it("retries FTS indexing before claiming a durably queued turn", async () => {
    const { userId, threadId } = await ownership(repos, 813);
    const originalIndex = db.search.indexMessage.bind(db.search);
    let failuresRemaining = 2;
    const index = vi.spyOn(db.search, "indexMessage").mockImplementation(async (...args) => {
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        throw new Error("temporary FTS outage");
      }
      return originalIndex(...args);
    });
    const coordinator = createCoordinator(db, repos, async (input) => {
      await confirmDelivery(input);
    });

    const accepted = await coordinator.accept(request(userId, threadId, 13_001, "searchable after retry"));
    await coordinator.waitForIdle();

    expect(index.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(await repos.turnRuns.listForThread(threadId)).toEqual([
      expect.objectContaining({ status: "succeeded" }),
    ]);
    await expect(db.search.searchMessages([threadId], "searchable", 5))
      .resolves.toEqual([expect.objectContaining({ id: accepted.userMessage.id })]);
    await coordinator.shutdown();
  });
});

function createCoordinator(
  db: AppDatabase,
  repos: Repos,
  runner: (input: TurnInput) => Promise<void>,
  abort = vi.fn(async () => false),
  configOverrides: Parameters<typeof loadTestConfig>[0] = {},
  api: TurnInput["api"] = { raw: { setMessageReaction: vi.fn(async () => true) } } as never,
): ThreadTurnCoordinator {
  const config = loadTestConfig(configOverrides);
  const logger = createLogger({ ...config, LOG_LEVEL: "error" });
  const fileResolver = { resolveFile: vi.fn() } as never;
  return new ThreadTurnCoordinator({
    frontend: telegramTurnFrontend({ api, repos, logger, fileResolver, turnRunner: runner }),
    config,
    db,
    repos,
    logger,
    codex: { abort } as never,
    fileResolver,
    t: (_locale, key) => key,
  });
}

async function ownership(repos: Repos, id: number): Promise<{ userId: number; threadId: string }> {
  const user = await repos.users.ensure({ tgId: id, firstName: "Queue", lang: "en" });
  const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
  return { userId: user.tg_id, threadId: thread.id };
}

function request(userId: number, threadId: string, updateId: number, textPlain: string) {
  return {
    userId,
    threadId,
    chatId: userId,
    messageThreadId: null,
    locale: "en" as const,
    kind: "text" as const,
    content: { text: textPlain },
    textPlain,
    sources: [{ updateId, messageId: updateId + 10_000 }],
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
}

async function confirmDelivery(input: TurnInput): Promise<void> {
  const assistantMessageId = input.userMessageId!;
  await input.onAwaitingDelivery?.({ assistantMessageId });
  await input.onDeliveryConfirmed?.({ assistantMessageId });
}

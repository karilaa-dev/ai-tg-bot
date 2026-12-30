import type { TurnFrontend } from "../application/turnFrontend.js";
import { randomUUID } from "node:crypto";
import type { AppConfig } from "../config.js";
import type { AppDatabase } from "../db/index.js";
import type { Repos } from "../db/repos/index.js";
import { turnMessageContent, type AcceptedTurnRun, type DurableTurnAttachment, type IdleCompaction, type TelegramTurnSource } from "../db/repos/turnRuns.js";
import type { Locale, MessageKind, TurnRunRow } from "../db/types.js";
import type { FileResolver } from "../files/resolver.js";
import type { Logger } from "../logger.js";
import type { CodexRuntimeService } from "../codex/runtime.js";
import type { TurnDraft } from "./types.js";
import { TurnFinalizer } from "./turnFinalizer.js";
import { raceWithAbort } from "../files/cancel.js";

interface ActiveTurn {
  run: TurnRunRow;
  controller: AbortController;
  finalizer: TurnFinalizer;
}

export class ThreadTurnCoordinator {
  private readonly draining = new Map<string, Promise<void>>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly drafts = new Map<string, TurnDraft>();
  private readonly barriers = new Set<Promise<unknown>>();
  /**
   * Turn IDs accepted before each pending compaction. Later turns stay queued
   * until it finishes, so new messages are stored without postponing it forever.
   */
  private readonly reservations = new Map<string, number[]>();
  private readonly activity: TurnFrontend["activity"];
  private readonly recovery: Promise<string[]>;
  private readonly ownerId = randomUUID();
  private readonly lifecycle = new AbortController();
  private recoveryPollTimer: NodeJS.Timeout | undefined;
  private recoveryScan: Promise<void> | undefined;
  private get accepting(): boolean { return !this.lifecycle.signal.aborted; }

  private static readonly CLAIM_RETRY_MS = 1_000;
  private static readonly FAILURE_RETRY_MAX_MS = 30_000;
  private static readonly OWNER_LEASE_MS = 60_000;
  private static readonly OWNER_RENEW_MS = 10_000;
  private static readonly BARRIER_LEASE_MS = 60_000;
  private static readonly BARRIER_RENEW_MS = 10_000;
  private static readonly BARRIER_RELEASE_ATTEMPTS = 5;
  private static readonly BARRIER_RELEASE_RETRY_MS = 100;
  private static readonly CANCELLATION_POLL_MS = 500;
  private static readonly RECOVERY_POLL_MS = 5_000;

  constructor(private readonly input: {
    frontend: TurnFrontend;
    config: AppConfig;
    db: AppDatabase;
    repos: Repos;
    logger: Logger;
    codex: CodexRuntimeService;
    fileResolver: FileResolver;
    t(locale: Locale, key: string, params?: Record<string, string | number>): string;
    canUse?(userId: number): Promise<boolean>;
    scanIdleCompactions?(): Promise<void>;
    scheduleThreadTitle?(input: { threadId: string; chatId: number }): void;
    awaitProcessingOnAccept?: boolean;
  }) {
    this.activity = input.frontend.activity;
    this.recovery = this.recoverUntilReady();
    void this.recovery.then((threadIds) => {
      for (const threadId of threadIds) this.schedule(threadId);
      this.armRecoveryPoll();
    }).catch((error) => {
      this.input.logger.error("turn coordinator recovery failed", { error: String(error) });
    });
  }

  async accept(input: {
    userId: number;
    threadId: string;
    chatId: number;
    messageThreadId: number | null;
    locale: Locale;
    kind: MessageKind;
    content: unknown;
    textPlain: string;
    sources: TelegramTurnSource[];
    webRequestId?: string;
    attachments?: DurableTurnAttachment[];
    signal?: AbortSignal;
  }): Promise<AcceptedTurnRun> {
    input.signal?.throwIfAborted();
    if (!this.accepting) throw new Error("Turn coordinator is shutting down.");
    await this.recovery;
    input.signal?.throwIfAborted();
    if (!this.accepting) throw new Error("Turn coordinator is shutting down.");
    const accepted = await this.input.repos.turnRuns.accept({
      ...input, waitForCompaction: this.reservations.has(input.threadId),
    });
    if (accepted.created) this.activity.schedule(accepted.turnRun.id, accepted.turnRun.thread_id);
    if (input.signal?.aborted && accepted.created) {
      await this.input.repos.turnRuns.requestCancellation(input.threadId, accepted.turnRun.id);
    }
    input.signal?.throwIfAborted();
    if (accepted.created) {
      this.input.logger.info("turn accepted", {
        turnRunId: accepted.turnRun.id,
        threadId: accepted.turnRun.thread_id,
        userMessageId: accepted.userMessage.id,
        sourceCount: input.sources.length,
        queuedBehind: accepted.queuedBehind,
        steerInto: accepted.turnRun.steer_into_id ?? undefined,
      });
    } else {
      this.input.logger.info("duplicate Telegram update resolved to existing turn", {
        turnRunId: accepted.turnRun.id,
        threadId: accepted.turnRun.thread_id,
      });
    }
    if (accepted.turnRun.status === "queued") this.schedule(accepted.turnRun.thread_id);
    if (this.input.awaitProcessingOnAccept) await this.waitForIdle(accepted.turnRun.thread_id);
    return accepted;
  }

  /** Wake work that another producer has already committed to the durable queue. */
  wake(threadId: string): void {
    if (this.accepting) this.schedule(threadId);
  }

  async cancelActive(threadId: string, turnRunId?: number): Promise<boolean> {
    await this.recovery;
    const current = this.active.get(threadId);
    const active = turnRunId === undefined || current?.run.id === turnRunId ? current : undefined;
    if (active && !active.finalizer.canCancel()) return false;
    const requested = await this.input.repos.turnRuns.requestCancellation(threadId, turnRunId);
    if (!requested) return false;
    if (requested.status === "cancelled") {
      this.activity.schedule(requested.id, threadId);
      this.schedule(threadId);
    }
    if (active) {
      if (active.finalizer.requestCancellation()) {
        active.controller.abort(new Error("Turn cancelled by user."));
        await this.input.codex.abort(threadId);
      }
    }
    this.input.logger.info(requested.status === "cancelled"
      ? "queued head turn cancelled"
      : active
        ? "active turn cancellation requested"
        : "remote turn cancellation requested", {
      turnRunId: requested.id,
      threadId,
    });
    return true;
  }

  draft(threadId: string): TurnDraft | null {
    return this.drafts.get(threadId) ?? null;
  }

  async waitForIdle(threadId?: string, includeActivity = true, maxQueuedId?: number): Promise<void> {
    await this.recovery;
    const signal = includeActivity ? undefined : this.lifecycle.signal;
    while (true) {
      signal?.throwIfAborted();
      const tasks = threadId === undefined
        ? [...this.draining.values()]
        : [this.draining.get(threadId)].filter((task): task is Promise<void> => Boolean(task));
      if (tasks.length) {
        await raceWithAbort(Promise.allSettled(tasks), signal);
        continue;
      }
      if (threadId !== undefined) {
        const now = Date.now();
        await this.input.repos.turnRuns.interruptStaleRunning({
          now,
          legacyStaleBefore: this.legacyStaleBefore(now),
          threadId,
        });
      }
      if (threadId !== undefined && await this.input.repos.turnRuns.hasUnfinished(threadId, maxQueuedId)) {
        if (!this.draining.has(threadId) && await this.input.repos.turnRuns.nextQueued(threadId)) {
          this.schedule(threadId);
        }
        await delay(ThreadTurnCoordinator.CLAIM_RETRY_MS, signal);
        continue;
      }
      if (includeActivity) await this.activity.waitForIdle(threadId);
      return;
    }
  }

  withThreadBarrier<T>(
    threadId: string,
    operation: "fork" | "compact",
    callback: (snapshotMessageId: number | null, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return this.trackBarrier(this.startThreadBarrier(threadId, operation, callback));
  }

  /** Background work must never reserve a place ahead of incoming messages. */
  async tryIdleCompaction(idle: IdleCompaction, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const threadId = idle.thread_id;
    if (!this.accepting || this.reservations.has(threadId) || this.active.has(threadId)) return;
    await this.trackBarrier(this.tryThreadBarrier(threadId, "compact", (_, signal) => run(signal), { idle }));
  }

  private trackBarrier<T>(task: Promise<T>): Promise<T> {
    this.barriers.add(task);
    void task.then(() => this.barriers.delete(task), () => this.barriers.delete(task));
    return task;
  }

  private async startThreadBarrier<T>(
    threadId: string,
    operation: "fork" | "compact",
    callback: (snapshotMessageId: number | null, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    this.lifecycle.signal.throwIfAborted();
    await this.recovery;
    this.lifecycle.signal.throwIfAborted();
    const maxQueuedId = operation === "compact" ? await this.input.repos.turnRuns.latestId(threadId) : undefined;
    const release = maxQueuedId === undefined ? () => undefined : this.reserve(threadId, maxQueuedId);
    try {
      while (this.accepting) {
        await this.waitForIdle(threadId, false, maxQueuedId);
        this.lifecycle.signal.throwIfAborted();
        const acquired = await this.tryThreadBarrier(threadId, operation, callback, { releaseReservation: release, maxQueuedId });
        if (acquired) return acquired.result;
        await delay(ThreadTurnCoordinator.CLAIM_RETRY_MS, this.lifecycle.signal);
      }
      throw new Error("Turn coordinator is shutting down.");
    } finally {
      release();
    }
  }

  private reserve(threadId: string, maxQueuedId: number): () => void {
    const cutoffs = this.reservations.get(threadId) ?? [];
    cutoffs.push(maxQueuedId);
    this.reservations.set(threadId, cutoffs);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      cutoffs.splice(cutoffs.indexOf(maxQueuedId), 1);
      if (!cutoffs.length) this.reservations.delete(threadId);
    };
  }

  /** Whether a queued turn must wait for a compaction requested before it was accepted. */
  private reserved(run: Pick<TurnRunRow, "id" | "thread_id">): boolean {
    const cutoffs = this.reservations.get(run.thread_id);
    return Boolean(cutoffs?.length && run.id > Math.min(...cutoffs));
  }

  private async tryThreadBarrier<T>(
    threadId: string,
    operation: "fork" | "compact",
    callback: (snapshotMessageId: number | null, signal: AbortSignal) => Promise<T>,
    options: { releaseReservation?: () => void; maxQueuedId?: number; idle?: IdleCompaction },
  ): Promise<{ result: T } | undefined> {
    const barrierOwnerId = `${this.ownerId}:${randomUUID()}`;
    const barrierLeaseExpiresAt = Date.now() + ThreadTurnCoordinator.BARRIER_LEASE_MS;
    const barrier = await this.input.repos.turnRuns.tryAcquireThreadBarrier({
      threadId,
      ownerId: barrierOwnerId,
      operation,
      leaseExpiresAt: barrierLeaseExpiresAt,
      maxQueuedId: options.maxQueuedId,
      idle: options.idle,
    });
    if (!barrier) return undefined;
    this.input.logger.info("thread operation barrier acquired", {
      threadId,
      operation,
      snapshotMessageId: barrier.snapshotMessageId,
    });
    let renewingBarrier: Promise<void> | undefined;
    let barrierMonitoring = true;
    const operationController = new AbortController();
    const onShutdown = () => operationController.abort(new Error("Turn coordinator is shutting down."));
    this.lifecycle.signal.addEventListener("abort", onShutdown, { once: true });
    if (this.lifecycle.signal.aborted) onShutdown();
    const abortBarrierOperation = (message: string) => {
      if (operationController.signal.aborted || !barrierMonitoring) return;
      this.input.logger.error(message, { threadId, operation });
      operationController.abort(new Error("Thread operation barrier lease was lost."));
    };
    const barrierDeadline = new LeaseDeadline(barrierLeaseExpiresAt, () => {
      abortBarrierOperation("thread operation barrier lease expired locally");
    });
    const renewalTimer = setInterval(() => {
      if (renewingBarrier) return;
      const renewedLeaseExpiresAt = Date.now() + ThreadTurnCoordinator.BARRIER_LEASE_MS;
      renewingBarrier = this.input.repos.turnRuns.renewThreadBarrier(
        threadId,
        barrierOwnerId,
        renewedLeaseExpiresAt,
      ).then((renewed) => {
        if (!barrierMonitoring) return;
        if (renewed) {
          barrierDeadline.confirm(renewedLeaseExpiresAt);
          return;
        }
        abortBarrierOperation("thread operation barrier lease was lost");
      }).catch((error) => {
        if (!barrierMonitoring) return;
        this.input.logger.warn("thread operation barrier renewal failed", {
          threadId,
          operation,
          error: String(error),
        });
      }).finally(() => {
        renewingBarrier = undefined;
      });
    }, ThreadTurnCoordinator.BARRIER_RENEW_MS);
    renewalTimer.unref();
    let result!: T;
    let operationError: unknown;
    let operationFailed = false;
    try {
      operationController.signal.throwIfAborted();
      result = await callback(barrier.snapshotMessageId, operationController.signal);
      operationController.signal.throwIfAborted();
    } catch (error) {
      operationFailed = true;
      operationError = error;
    } finally {
      barrierMonitoring = false;
      clearInterval(renewalTimer);
      barrierDeadline.stop();
      this.lifecycle.signal.removeEventListener("abort", onShutdown);
      const released = await this.releaseThreadBarrierWithRetry(threadId, barrierOwnerId, operation);
      if (released === false) {
        this.input.logger.error("thread operation barrier ownership was lost", {
          threadId,
          operation,
        });
      } else if (released) {
        this.input.logger.info("thread operation barrier released", { threadId, operation });
      }
      options.releaseReservation?.();
      try {
        if (this.accepting && await this.input.repos.turnRuns.nextQueued(threadId)) this.schedule(threadId);
      } catch (error) {
        this.input.logger.warn("queued turn lookup after thread operation failed", {
          threadId,
          operation,
          error: String(error),
        });
      }
    }
    if (operationFailed) throw operationError;
    operationController.signal.throwIfAborted();
    return { result };
  }

  async shutdown(timeoutMs = 5_000): Promise<void> {
    this.lifecycle.abort();
    if (this.recoveryPollTimer) clearTimeout(this.recoveryPollTimer);
    this.recoveryPollTimer = undefined;
    await this.recovery.catch(() => undefined);
    await this.recoveryScan;
    await Promise.all([...this.active.keys()].map((threadId) => this.cancelActive(threadId)));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.waitForIdle(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    // Barrier callbacks own rollback and remote-topic cleanup. Keep the database
    // alive until that work settles, even if the ordinary turn grace period expires.
    await Promise.allSettled(this.barriers);
    await this.activity.shutdown();
  }

  private async recoverUntilReady(): Promise<string[]> {
    let consecutiveFailures = 0;
    while (this.accepting) {
      try {
        return await this.recover();
      } catch (error) {
        consecutiveFailures += 1;
        const retryMs = Math.min(
          ThreadTurnCoordinator.FAILURE_RETRY_MAX_MS,
          ThreadTurnCoordinator.CLAIM_RETRY_MS * 2 ** Math.min(5, consecutiveFailures - 1),
        );
        this.input.logger.error("turn coordinator recovery failed; retrying", {
          consecutiveFailures,
          retryMs,
          error: String(error),
        });
        await delay(retryMs, this.lifecycle.signal);
      }
    }
    return [];
  }

  private async recover(): Promise<string[]> {
    const now = Date.now();
    const interrupted = await this.input.repos.turnRuns.interruptStaleRunning({
      now,
      // Pre-lease deployments cannot heartbeat. Give their possible live work
      // a finite rollout grace period, independent of unlimited current turns.
      legacyStaleBefore: this.legacyStaleBefore(now),
    });
    const threadIds = await this.input.repos.turnRuns.queuedThreadIds();
    await this.activity.recover();
    const metadata = { interruptedTurns: interrupted, queuedThreads: threadIds.length };
    if (interrupted || threadIds.length) {
      this.input.logger.info("turn coordinator discovered durable work", metadata);
    } else {
      this.input.logger.debug("turn coordinator recovery scan complete", metadata);
    }
    return threadIds;
  }

  private armRecoveryPoll(): void {
    if (!this.accepting || this.recoveryPollTimer || this.recoveryScan) return;
    this.recoveryPollTimer = setTimeout(() => {
      this.recoveryPollTimer = undefined;
      const scan = this.scanForDurableWork();
      this.recoveryScan = scan;
      void scan.finally(() => {
        if (this.recoveryScan === scan) this.recoveryScan = undefined;
        this.armRecoveryPoll();
      });
    }, ThreadTurnCoordinator.RECOVERY_POLL_MS);
    this.recoveryPollTimer.unref();
  }

  private async scanForDurableWork(): Promise<void> {
    try {
      const threadIds = await this.recover();
      if (!this.accepting) return;
      for (const threadId of threadIds) this.schedule(threadId);
      await this.input.scanIdleCompactions?.();
    } catch (error) {
      this.input.logger.warn("turn coordinator periodic recovery failed", {
        error: String(error),
      });
    }
  }

  private schedule(threadId: string): void {
    if (this.draining.has(threadId)) return;
    const task = this.drainThread(threadId);
    this.draining.set(threadId, task);
    void task.then(
      () => this.finishDrain(threadId),
      (error) => {
        // drainThread is defensive and should not reject. Keep this terminal
        // guard so a future regression still cannot become an unhandled rejection.
        this.input.logger.error("turn drain escaped its supervisor", { threadId, error: String(error) });
        return this.finishDrain(threadId, true);
      },
    ).catch((error) => {
      this.input.logger.error("turn drain completion handler failed", {
        threadId,
        error: String(error),
      });
      setTimeout(() => {
        if (this.accepting) this.schedule(threadId);
      }, ThreadTurnCoordinator.CLAIM_RETRY_MS).unref();
    });
  }

  private async drainThread(threadId: string): Promise<void> {
    let consecutiveFailures = 0;
    while (this.accepting) {
      try {
        const queued = await this.input.repos.turnRuns.nextQueued(threadId);
        if (!queued || this.reserved(queued)) return;
        await this.input.repos.turnRuns.indexMessageForRun(queued);
        const now = Date.now();
        const run = await this.input.repos.turnRuns.claimRunning(
          queued.id,
          this.ownerId,
          now + ThreadTurnCoordinator.OWNER_LEASE_MS,
          this.legacyStaleBefore(now),
        );
        if (!run) {
          // Another process owns this thread or is ahead of us in the FIFO.
          await delay(ThreadTurnCoordinator.CLAIM_RETRY_MS);
          continue;
        }
        consecutiveFailures = 0;
        await this.execute(run);
      } catch (error) {
        consecutiveFailures += 1;
        const retryMs = Math.min(
          ThreadTurnCoordinator.FAILURE_RETRY_MAX_MS,
          ThreadTurnCoordinator.CLAIM_RETRY_MS * 2 ** Math.min(5, consecutiveFailures - 1),
        );
        this.input.logger.error("turn drain operation failed; retrying", {
          threadId,
          consecutiveFailures,
          retryMs,
          error: String(error),
        });
        await delay(retryMs);
      }
    }
  }

  private async finishDrain(threadId: string, retry = false): Promise<void> {
    this.draining.delete(threadId);
    if (!this.accepting) return;
    try {
      const next = retry ? undefined : await this.input.repos.turnRuns.nextQueued(threadId);
      if (retry || (next && !this.reserved(next))) this.schedule(threadId);
    } catch (error) {
      this.input.logger.error("failed to verify turn queue after drain; rescheduling", {
        threadId,
        retryMs: ThreadTurnCoordinator.CLAIM_RETRY_MS,
        error: String(error),
      });
      setTimeout(() => {
        if (this.accepting) this.schedule(threadId);
      }, ThreadTurnCoordinator.CLAIM_RETRY_MS).unref();
    }
  }

  private async execute(run: TurnRunRow): Promise<void> {
    const controller = new AbortController();
    const finalizer = new TurnFinalizer({
      repos: this.input.repos,
      logger: this.input.logger,
      turnRunId: run.id,
      threadId: run.thread_id,
      ownerId: this.ownerId,
    });
    const active: ActiveTurn = {
      run,
      controller,
      finalizer,
    };
    this.active.set(run.thread_id, active);
    let renewingLease = false;
    let leaseMonitoring = true;
    const abortOwnedTurn = (message: string) => {
      if (controller.signal.aborted || !leaseMonitoring) return;
      this.input.logger.error(message, {
        turnRunId: run.id,
        threadId: run.thread_id,
      });
      controller.abort(new Error("Turn owner lease was lost."));
      void this.input.codex.abort(run.thread_id);
    };
    const leaseDeadline = new LeaseDeadline(
      run.lease_expires_at ?? Date.now() + ThreadTurnCoordinator.OWNER_LEASE_MS,
      () => abortOwnedTurn("turn owner lease expired locally; aborting local execution"),
    );
    const leaseTimer = setInterval(() => {
      if (renewingLease) return;
      renewingLease = true;
      const renewedLeaseExpiresAt = Date.now() + ThreadTurnCoordinator.OWNER_LEASE_MS;
      void this.input.repos.turnRuns.renewLease(
        run.id,
        this.ownerId,
        renewedLeaseExpiresAt,
      ).then((renewed) => {
        if (!leaseMonitoring) return;
        if (renewed) {
          leaseDeadline.confirm(renewedLeaseExpiresAt);
          return;
        }
        abortOwnedTurn("turn owner lease was lost; aborting local execution");
      }).catch((error) => {
        if (!leaseMonitoring) return;
        this.input.logger.warn("turn owner lease renewal failed", {
          turnRunId: run.id,
          threadId: run.thread_id,
          error: String(error),
        });
      }).finally(() => {
        renewingLease = false;
      });
    }, ThreadTurnCoordinator.OWNER_RENEW_MS);
    leaseTimer.unref();
    let pollingCancellation = false;
    const cancellationTimer = setInterval(() => {
      if (pollingCancellation || finalizer.cancelRequested) return;
      pollingCancellation = true;
      void this.input.repos.turnRuns.cancellationRequested(run.id, this.ownerId).then((requested) => {
        if (!requested || !leaseMonitoring || !finalizer.requestCancellation()) return;
        this.input.logger.info("remote turn cancellation received", {
          turnRunId: run.id,
          threadId: run.thread_id,
        });
        controller.abort(new Error("Turn cancelled by user."));
        void this.input.codex.abort(run.thread_id);
      }).catch((error) => {
        if (!leaseMonitoring) return;
        this.input.logger.warn("turn cancellation polling failed", {
          turnRunId: run.id,
          threadId: run.thread_id,
          error: String(error),
        });
      }).finally(() => {
        pollingCancellation = false;
      });
    }, ThreadTurnCoordinator.CANCELLATION_POLL_MS);
    cancellationTimer.unref();
    const queueWaitMs = Math.max(0, (run.started_at ?? Date.now()) - run.accepted_at);
    const startedAt = Date.now();
    const steeringIds: number[] = [];
    let steeringOpen = false;
    this.input.logger.info("queued turn execution starting", {
      turnRunId: run.id,
      threadId: run.thread_id,
      queueWaitMs,
    });
    try {
      if (this.input.canUse && !await this.input.canUse(run.user_id)) throw new Error("User access was revoked before this turn started.");
      this.activity.schedule(run.id, run.thread_id);
      const [user, thread, message] = await Promise.all([
        this.input.repos.users.get(run.user_id),
        this.input.repos.threads.get(run.thread_id),
        this.input.repos.messages.get(run.user_message_id),
      ]);
      if (!user || !thread || !message) throw new Error("Durable turn ownership records are incomplete.");
      await this.input.frontend.run({
        config: this.input.config,
        db: this.input.db,
        repos: this.input.repos,
        logger: this.input.logger,
        user,
        thread,
        text: message.text_plain,
        userMessageKind: message.kind,
        userMessageContent: turnMessageContent(message),
        userMessageId: message.id,
        turnRunId: run.id,
        scheduledTurnId: run.schedule_id ? run.id : undefined,
        origin: run.origin,
        signal: controller.signal,
        steering: {
          open: async () => { steeringOpen = await this.input.repos.turnRuns.openSteering(run, this.ownerId); },
          available: () => steeringOpen && !this.reservations.has(thread.id),
          pending: async final => {
            const cutoffs = this.reservations.get(thread.id);
            const { inputs, blocked } = await this.input.repos.turnRuns.pendingSteering(run, this.ownerId, final,
              cutoffs?.length ? Math.min(...cutoffs) : undefined);
            if (blocked && !inputs.length) steeringOpen = false;
            for (const child of inputs) await this.input.repos.turnRuns.indexMessageForRun(child.run);
            return inputs;
          },
          applied: async (id, turnId) => {
            await this.input.repos.turnRuns.markSteered(run, this.ownerId, id, turnId);
            steeringIds.push(id);
          },
        },
        onCancel: () => this.cancelActive(thread.id, run.id),
        onDraft: (draft) => {
          if (!controller.signal.aborted) this.drafts.set(thread.id, {
            text: draft.text.slice(-64_000), thinking: draft.thinking.slice(-32_000),
            ...(draft.toolActivity ? { toolActivity: draft.toolActivity } : {}),
          });
        },
        resolveFile: (file, signal) => this.input.fileResolver.resolveFile(file, signal),
        fileResolver: this.input.fileResolver,
        codex: this.input.codex,
        t: (key, params, locale) => this.input.t(locale ?? run.locale, key, params),
        onInferenceUsage: (result) => this.input.repos.turnRuns.recordUsage(run.id, this.ownerId, result),
        onAwaitingDelivery: (result) => {
          this.drafts.delete(thread.id);
          return finalizer.awaitingDelivery(result);
        },
        onDeliveryStarting: () => finalizer.beginDelivery(),
        onDeliveryConfirmed: (result) => finalizer.confirmDelivery(result.assistantMessageId),
        onDeliveryUnknown: (result) => finalizer.unknownDelivery(result.assistantMessageId, result.failureCode),
        onDeliveryFailed: (result) => finalizer.rejectDelivery(result.assistantMessageId, result.failureCode),
        onExecutionFailure: async (code) => finalizer.recordExecutionFailure(code),
      }, { run, message });
      const outcome = await finalizer.finishEngine();
      if (outcome.deliveredSuccessfully) {
        this.input.scheduleThreadTitle?.({ threadId: run.thread_id, chatId: run.chat_id });
      }
    } catch (error) {
      await finalizer.finishException();
      this.input.logger.error("queued turn execution failed", {
        turnRunId: run.id,
        threadId: run.thread_id,
        error: String(error),
      });
    } finally {
      leaseMonitoring = false;
      this.drafts.delete(run.thread_id);
      clearInterval(leaseTimer);
      leaseDeadline.stop();
      clearInterval(cancellationTimer);
      this.active.delete(run.thread_id);
      this.activity.schedule(run.id, run.thread_id);
      // Stop may also have cancelled corrections that Codex had yet to read.
      const updates = finalizer.cancelRequested ? await this.input.repos.turnActivity.steeringIds(run.id) : steeringIds;
      for (const id of updates) this.activity.schedule(id, run.thread_id);
      this.input.logger.info("queued turn execution finished", {
        turnRunId: run.id,
        threadId: run.thread_id,
        runMs: Date.now() - startedAt,
        cancelled: finalizer.cancelRequested || undefined,
        deliveryUnknown: finalizer.deliveryUnknown || undefined,
      });
    }
  }

  private legacyStaleBefore(now: number): number {
    const finiteTurnWindow = this.input.config.CODEX_TURN_TIMEOUT_MS > 0
      ? Math.max(this.input.config.CODEX_TURN_TIMEOUT_MS, 60_000) + 60_000
      : 0;
    return now - Math.max(this.input.config.LEGACY_TURN_RECOVERY_GRACE_MS, finiteTurnWindow);
  }

  private async releaseThreadBarrierWithRetry(
    threadId: string,
    ownerId: string,
    operation: "fork" | "compact",
  ): Promise<boolean | undefined> {
    for (let attempt = 1; attempt <= ThreadTurnCoordinator.BARRIER_RELEASE_ATTEMPTS; attempt += 1) {
      try {
        return await this.input.repos.turnRuns.releaseThreadBarrier(threadId, ownerId);
      } catch (error) {
        if (attempt === ThreadTurnCoordinator.BARRIER_RELEASE_ATTEMPTS) {
          this.input.logger.error("thread operation barrier release failed", {
            threadId,
            operation,
            attempts: attempt,
            error: String(error),
          });
          return undefined;
        }
        this.input.logger.warn("thread operation barrier release failed; retrying", {
          threadId,
          operation,
          attempt,
          error: String(error),
        });
        await delay(ThreadTurnCoordinator.BARRIER_RELEASE_RETRY_MS * 2 ** (attempt - 1));
      }
    }
    return undefined;
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

class LeaseDeadline {
  private timer: NodeJS.Timeout | undefined;

  constructor(expiresAt: number, private readonly onExpired: () => void) {
    this.confirm(expiresAt);
  }

  confirm(expiresAt: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.onExpired();
    }, Math.max(0, expiresAt - Date.now()));
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

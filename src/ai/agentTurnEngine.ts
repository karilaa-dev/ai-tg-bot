import type { TurnInput, TurnRunner } from "./types.js";
import { sendFinal, sendFinalVisible, refreshFinalThinkingVisible, normalizeTelegramAttachmentDeliveries, sendPlainWithThreadFallback } from "./responseDelivery.js";
import { formatMarkdownListItem } from "./turnOutput.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { MessageRow, UserRow } from "../db/types.js";
import { PreviewQueue } from "../telegram/previewQueue.js";
import { TurnPreview } from "../telegram/turnPreview.js";
import { isThreadNotFound } from "../telegram/richApi.js";
import { MAX_CREATED_FILES_PER_ANSWER } from "../files/limits.js";
import { StreamShaper } from "./shaper.js";
import type { CreatedFileAttachment } from "../files/types.js";
import type { PiRuntimeLease, PiRuntimeService } from "../pi/runtime.js";
import { asRecord, safeJson } from "../util/records.js";
import { escapeHtml } from "../util/text.js";
import {
  inferenceUsageFromEntries,
  InferenceUsageCollector,
  type InferenceUsageDelta,
} from "../pi/usage.js";
import { budgetReasonText } from "../pi/turnBudget.js";
import { currentTurnAssistantResult } from "./currentTurnResult.js";
import { resolveTurnAnswer } from "./turnOutput.js";
import { threadAllowsOpenUi } from "./openui.js";
import { ToolActivityCollector, type ToolActivity } from "./toolActivity.js";
import { TurnCancelledError } from "./turnFinalizer.js";

const TYPING_ACTION_INTERVAL_MS = 5000;

export const runTurn: TurnRunner = async (input) => {
  const startedAt = Date.now();
  let activeBridge: Awaited<ReturnType<PiRuntimeService["runtime"]>>["bridge"] | undefined;
  // Pins the runtime from before turn preparation until delivery and cleanup finish, not just while streaming.
  let runtimeLease: PiRuntimeLease | undefined;
  const afterCommandRelease = <T>(callback: ((result: T) => Promise<void>) | undefined) => async (result: T) => {
    // A terminal write lets another worker claim this thread. Finish sandbox
    // cleanup and its provider timeout update before handing ownership over.
    await activeBridge?.releaseCommandActivity();
    await callback?.(result);
  };
  input = {
    ...input,
    deliveryTiming: { startedAt },
    onDeliveryConfirmed: afterCommandRelease(input.onDeliveryConfirmed),
    onDeliveryUnknown: afterCommandRelease(input.onDeliveryUnknown),
    onDeliveryFailed: afterCommandRelease(input.onDeliveryFailed),
  };
  input.logger.info("turn starting", {
    turnRunId: input.turnRunId,
    threadId: input.thread.id,
    userId: input.user.tg_id,
    kind: input.userMessageKind ?? "text",
    textChars: input.text.length,
    streamMode: input.user.stream_mode,
  });
  const toolActivity = new ToolActivityCollector(input.config);
  const shaper = new StreamShaper(text => toolActivity.sanitizeText(text));
  const { streamer, status, stop } = createTurnPresenter(input, startedAt);
  let inferenceUsage: InferenceUsageDelta | undefined;
  let inferenceBackend: { inferenceProvider: string; inferenceModel: string } | undefined;
  let currentTurnMessages: AgentMessage[] = [];
  let completionEntryId: string | undefined;
  let deliveryStarted = false;
  let cancelledToolsSaved = false;

  const saveCancelledTools = async () => {
    if (deliveryStarted || cancelledToolsSaved) return;
    const activity = toolActivity.snapshot(shaper.runSummary().reasoningSummaries, "cancelled");
    if (!activity) return;
    await input.repos.messages.insert({
      threadId: input.thread.id, role: "assistant", textPlain: "", thinking: "",
      content: { text: "", toolActivity: activity },
    }).then(() => { cancelledToolsSaved = true; }).catch(error => input.logger.warn("failed to persist cancelled tool activity", {
      threadId: input.thread.id, turnRunId: input.turnRunId, error: String(error),
    }));
  };

  try {
    input.signal?.throwIfAborted();
    if (!input.pi) throw new Error("Pi runtime is not configured.");
    await input.steering?.open();
    const userMessage = await resolveTurnUserMessage(input);
    const currentFiles = userMessage ? await input.repos.files.listForMessage(userMessage.id) : [];
    const pi: Pick<PiRuntimeService, "runtime"> & Pick<PiRuntimeService, "acquireRuntime"> = input.pi;
    runtimeLease = await pi.acquireRuntime?.(input.thread, input.user);
    const runtime = runtimeLease?.runtime ?? await pi.runtime(input.thread, input.user);
    activeBridge = runtime.bridge;
    await runtime.bridge.beginTurn({
      fileResolver: input.fileResolver,
      api: input.api,
      chatId: input.chatId,
      messageThreadId: input.messageThreadId,
      resolveFile: async (file, signal) => {
        if (!input.resolveFile) throw new Error("Chat file resolution is unavailable.");
        return input.resolveFile(file, signal);
      },
      currentFileIds: currentFiles.map((file) => file.id),
      userMessageId: userMessage?.id,
    });
    input.outgoingBuffers = runtime.bridge.outgoingBuffers;
    await status?.start(buildThinkingStatus(input.t("thinking-placeholder"), shaper.toolStatusMd()));
    input.logger.info("Pi turn starting", {
      turnRunId: input.turnRunId,
      threadId: input.thread.id,
      modelRole: runtime.session.model?.id,
      sessionId: runtime.session.sessionId,
    });
    streamer?.start();
    input.signal?.throwIfAborted();
    const stats = createPiStreamLoop(input, shaper, streamer, status, toolActivity);
    // Pi appends entries even for compaction and context edits. The boundary
    // avoids rebuilding a set and summing the entire session on each turn.
    const startEntry = runtime.session.sessionManager.getEntryCount();
    const usageCollector = new InferenceUsageCollector();
    const unsubscribe = runtime.session.subscribe(stats.onEvent);
    const stopSteering = bindSteering(input, runtime, stats.resetAnswer);
    try {
      await usageCollector.run(() => runPiPromptWithTimeout(runtime.session, input.text, input.config.PI_TURN_TIMEOUT_MS, input.signal));
    } finally {
      stopSteering?.();
      unsubscribe();
      const newEntries = runtime.session.sessionManager.getEntries().slice(startEntry);
      // A successful finish_response before a correction was never delivered.
      // Only the latest request can supply a reply or its fork checkpoint.
      const lastUser = newEntries.findLastIndex(entry => entry.type === "message" && entry.message.role === "user");
      const responseEntries = lastUser < 0 ? newEntries : newEntries.slice(lastUser + 1);
      currentTurnMessages = responseEntries.flatMap((entry) =>
        entry.type === "message" ? [entry.message] : []);
      const finalAssistant = responseEntries.findLast(entry => entry.type === "message" && entry.message.role === "assistant");
      // A terminal tool is the last persisted entry. Fork after its result so
      // the next session retains the final text and a complete tool exchange.
      completionEntryId = responseEntries.findLast((entry) =>
        entry.type === "message" && entry.message.role === "toolResult"
        && entry.message.toolName === "finish_response" && !entry.message.isError
        && asRecord(entry.message.details)?.completed === true)?.id ?? finalAssistant?.id;
      // All bot provider transports record into this turn's collector. It also
      // retains failed attempts and helper calls absent from the session log.
      // Entries are only a fallback: adding them would count the same calls twice.
      const capturedUsage = usageCollector.usage();
      inferenceUsage = capturedUsage.calls?.length ? capturedUsage : inferenceUsageFromEntries(newEntries);
      if (finalAssistant?.type === "message" && finalAssistant.message.role === "assistant") {
        inferenceBackend = {
          inferenceProvider: finalAssistant.message.provider,
          inferenceModel: finalAssistant.message.model,
        };
      }
      // Save even if cancellation, a tool failure, or delivery failure follows.
      await input.onInferenceUsage?.({
        provider: inferenceBackend?.inferenceProvider,
        model: inferenceBackend?.inferenceModel,
        usage: inferenceUsage,
      }).catch(error => input.logger.warn("failed to persist inference usage", {
        turnRunId: input.turnRunId, error: String(error),
      }));
      const userEntry = newEntries.find(entry => entry.type === "message" && entry.message.role === "user");
      if (userMessage && userEntry) {
        await input.repos.messages.setPiEntryId(userMessage.id, userEntry.id).catch((err) => {
          input.logger.warn("failed to persist Pi entry id for user message", {
            threadId: input.thread.id,
            messageId: userMessage.id,
            err: String(err),
          });
        });
      }
    }
    input.logger.debug("Pi turn complete", {
      turnRunId: input.turnRunId,
      threadId: input.thread.id,
      contentEvents: stats.counts.contentEvents,
      toolCalls: stats.counts.toolCalls,
      toolResults: stats.counts.toolResults,
    });
    input.signal?.throwIfAborted();
    const assistantResult = currentTurnAssistantResult(currentTurnMessages);
    let answer = assistantResult.completed ? assistantResult.text : assistantResult.text || shaper.finalAnswer();
    const budgetSnapshot = runtime.bridge.currentTurnBudget()?.snapshot();
    const budgetReason = budgetSnapshot?.terminationReason;
    if (assistantResult.stopReason === "aborted" && !budgetReason) {
      await saveCancelledTools();
      await status?.cancel(shaper.toolStatusMd());
      await streamer?.finish();
      input.logger.info("Pi turn cancelled", {
        threadId: input.thread.id,
        ...inferenceBackend,
        ...inferenceUsage,
      });
      return;
    }
    // Only the final cycle decides completion. Pi may have already recovered
    // from truncated tool arguments in an earlier cycle.
    let failureCode: string | undefined = budgetReason;
    if (budgetReason) {
      answer = appendBudgetNotice(answer, budgetReasonText(budgetReason, input.user.lang), input.user.lang);
    } else if (assistantResult.error || assistantResult.stopReason !== "stop") {
      if (assistantResult.error && !answer.trim()) throw new Error(assistantResult.error);
      failureCode = assistantResult.stopReason === "length" ? "response_truncated" : "response_interrupted";
      if (answer.trim()) answer = `${input.t("answer-incomplete")}\n\n${answer}`;
    } else if (!assistantResult.completed && !answer.trim()) {
      // Only a successful finish_response may explicitly complete with files alone.
      failureCode = "empty_answer";
    }
    const canPublish = !failureCode;
    if (canPublish) await runtime.bridge.outgoingFiles.verifyOfficeAttachments(input.signal);
    const pendingFileErrors = runtime.bridge.outgoingFiles.unresolved;
    const ready = runtime.bridge.attachments;
    const createdFiles = canPublish ? ready : [];
    if (pendingFileErrors.length || (!canPublish && ready.length)) {
      failureCode ??= "attachment_preparation_failed";
      answer = [answer, input.t("files-withheld")].filter(Boolean).join("\n\n");
    }
    normalizeTelegramAttachmentDeliveries(createdFiles);
    const resolvedAnswer = resolveTurnAnswer({
      answer,
      attachmentCount: createdFiles.length,
      emptyAnswer: input.t("empty-answer"),
    });
    if (resolvedAnswer.usedEmptyFallback) failureCode ??= "empty_answer";
    if (failureCode) await input.onExecutionFailure?.(failureCode);
    let finalAnswer = resolvedAnswer.answer;
    if (resolvedAnswer.usedEmptyFallback) {
      input.logger.warn("turn produced empty final answer", {
        threadId: input.thread.id,
        userId: input.user.tg_id,
        toolStatus: shaper.toolStatusMd(),
      });
    }
    finalAnswer = appendPublishedWebsiteNotice(
      finalAnswer,
      runtime.bridge.publishedWebsites.map((website) => website.url),
      input.user.lang,
    );
    let finalThinking = buildFinalThinkingSummary({
      t: input.t,
      shaper,
      // List only confirmed deliveries so the visible summary never promises a
      // pending source that may fail its lazy reload.
      attachments: createdFiles.filter((file) => file.telegramDelivery),
      extraReasoning: [],
    });
    input.signal?.throwIfAborted();
    const thinkingDelivery = await streamer?.finish({ thinkingMd: finalThinking, answerMd: finalAnswer });
    input.signal?.throwIfAborted();
    const finalDelivery = await sendFinalVisible(
      input,
      finalThinking,
      finalAnswer,
      Date.now() - startedAt,
      createdFiles,
      completionEntryId,
      thinkingDelivery,
      {
        provider: inferenceBackend?.inferenceProvider,
        model: inferenceBackend?.inferenceModel,
        usage: inferenceUsage,
        openui: !failureCode && threadAllowsOpenUi(input.thread) ? assistantResult.openui : undefined,
        openuiLanguage: threadAllowsOpenUi(input.thread) ? assistantResult.openuiLanguage : undefined,
        toolActivity: toolActivity.snapshot(shaper.runSummary().reasoningSummaries),
      },
      () => { deliveryStarted = true; },
    );
    const deliveredFinalThinking = buildFinalThinkingSummary({
      t: input.t,
      shaper,
      attachments: createdFiles.filter((file) => file.telegramDelivery),
      requestedAttachmentCount: createdFiles.length,
      extraReasoning: [],
    });
    if (deliveredFinalThinking !== finalThinking) {
      finalThinking = deliveredFinalThinking;
      let thinkingMessageId = finalDelivery.thinkingMessageIds.find((id) => id > 0);
      if (thinkingMessageId !== undefined) {
        try {
          const thinkingMessageIds = await refreshFinalThinkingVisible(
            input,
            finalDelivery.thinkingMessageIds,
            finalThinking,
            Date.now() - startedAt,
          );
          thinkingMessageId = thinkingMessageIds.find((id) => id > 0);
        } catch (error) {
          input.logger.warn("failed to refresh finalized attachment thinking summary", {
            threadId: input.thread.id,
            messageId: finalDelivery.assistantMessageId,
            err: String(error),
          });
        }
      }
      await input.repos.messages.setThinking(
        finalDelivery.assistantMessageId,
        finalThinking,
        thinkingMessageId,
      ).catch((error) => {
        input.logger.warn("failed to persist finalized attachment thinking summary", {
          threadId: input.thread.id,
          messageId: finalDelivery.assistantMessageId,
          err: String(error),
        });
      });
    }
    await status?.finish(shaper.toolStatusMd(), !!failureCode);
    input.logger.info("turn complete", {
      turnRunId: input.turnRunId,
      threadId: input.thread.id,
      answerChars: finalAnswer.length,
      thinkingChars: finalThinking.length,
      ms: Date.now() - startedAt,
      ...inferenceBackend,
      ...inferenceUsage,
      modelCycles: budgetSnapshot?.modelCycles,
      toolCalls: budgetSnapshot?.toolCalls,
      budgetTerminationReason: budgetReason,
      failureCode,
      ...stats.counts.modelTiming,
      ...input.deliveryTiming,
      ...input.outgoingBuffers?.snapshot(),
    });
  } catch (err) {
    if (input.signal?.aborted || err instanceof TurnCancelledError) {
      await saveCancelledTools();
      await status?.cancel(shaper.toolStatusMd());
      await streamer?.finish();
      input.logger.info("turn cancelled", {
        threadId: input.thread.id,
        turnRunId: input.turnRunId,
        ms: Date.now() - startedAt,
      });
      return;
    }
    const budgetReason = activeBridge?.currentTurnBudget()?.snapshot().terminationReason;
    if (budgetReason && !deliveryStarted) {
      await input.onExecutionFailure?.(budgetReason);
      await status?.finish(shaper.toolStatusMd(), true);
      await streamer?.finish();
      const partial = appendBudgetNotice(shaper.finalAnswer(), budgetReasonText(budgetReason, input.user.lang), input.user.lang);
      await sendFinal(input, "", partial, 0, [], {
        toolActivity: toolActivity.snapshot(shaper.runSummary().reasoningSummaries, "cancelled"),
      });
      input.logger.warn("turn stopped by loop budget", {
        threadId: input.thread.id,
        turnRunId: input.turnRunId,
        budgetTerminationReason: budgetReason,
      });
      return;
    }
    input.logger.error("turn failed", {
      turnRunId: input.turnRunId,
      threadId: input.thread.id,
      err: String(err),
      ms: Date.now() - startedAt,
      ...inferenceBackend,
      ...inferenceUsage,
    });
    await input.onExecutionFailure?.("agent_execution_failed");
    await status?.finish(shaper.toolStatusMd(), true);
    await streamer?.finish();
    if (deliveryStarted) {
      await status?.fail();
      input.logger.warn("turn failed after final delivery began; suppressing duplicate error reply", {
        threadId: input.thread.id,
        turnRunId: input.turnRunId,
      });
      return;
    }
    const reference = input.turnRunId ? `#${input.turnRunId}` : "unavailable";
    const label = input.user.lang === "uk" ? "Код звернення" : input.user.lang === "ru" ? "Код обращения" : "Turn reference";
    await sendFinal(input, "", `${input.t("error-generic")}\n\n${label}: ${reference}`, 0, [], {
      toolActivity: toolActivity.snapshot(shaper.runSummary().reasoningSummaries),
    });
  } finally {
    try {
      await activeBridge?.endTurn();
    } catch (err) {
      input.logger.error("Pi bridge cleanup failed", {
        threadId: input.thread.id,
        err: String(err),
      });
    } finally {
      try {
        await runtimeLease?.release();
      } catch (err) {
        input.logger.error("Pi runtime release failed", {
          threadId: input.thread.id,
          err: String(err),
        });
      } finally {
        await stop();
      }
    }
  }
};

function bindSteering(
  input: TurnInput,
  runtime: PiRuntimeLease["runtime"],
  resetAnswer: () => void,
): (() => void) | undefined {
  const { steering } = input;
  const { agent } = runtime.session;
  if (!steering || !agent) return;

  // Agent listeners are awaited before Pi drains its steering queue. Session
  // listeners are fire-and-forget and would race the final model cycle.
  const queued = new WeakMap<AgentMessage, number>();
  const unsubscribe = agent.subscribe(async (event, signal) => {
    if (event.type === "message_end" && event.message.role === "user") {
      const id = queued.get(event.message);
      if (id === undefined) return;
      // AgentSession's own listener has just persisted this exact message.
      const entry = runtime.session.sessionManager.getLeafEntry();
      if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Missing Pi steering entry.");
      await steering.applied(id, entry.id);
      return;
    }
    if (event.type !== "agent_start" && event.type !== "turn_end") return;
    if (signal.aborted || input.signal?.aborted || runtime.bridge.currentTurnBudget()?.snapshot().terminationReason) return;
    let final = false;
    if (event.type === "turn_end") {
      if (event.message.role !== "assistant" || ["error", "aborted"].includes(event.message.stopReason)) return;
      final = event.toolResults.every(result =>
        result.toolName === "finish_response" && !result.isError && asRecord(result.details)?.completed === true);
    }
    const pending = await steering.pending(final);
    if (!pending.length || signal.aborted || input.signal?.aborted) return;
    resetAnswer();
    const ids = pending.map(item => item.message.id);
    await runtime.bridge.applySteering(ids);
    input.userMessageId = ids.at(-1);
    input.outgoingBuffers = runtime.bridge.outgoingBuffers;
    if (signal.aborted || input.signal?.aborted) return;
    agent.steer({
      role: "custom", customType: "turn-steering", display: false, timestamp: Date.now(),
      content: "Apply the following updates to the current task. The user has received no final reply yet. The attachment queue was cleared. Include all still-requested files in your final response.",
    });
    for (const { run, message } of pending) {
      const update: AgentMessage = { role: "user", content: [{ type: "text", text: message.text_plain }], timestamp: message.created_at };
      queued.set(update, run.id);
      agent.steer(update);
    }
  });
  return () => {
    unsubscribe();
    agent.clearSteeringQueue();
  };
}

export function appendPublishedWebsiteNotice(
  answer: string,
  urls: string[],
  locale: UserRow["lang"],
): string {
  const unique = [...new Set(urls.map((url) => url.trim()).filter(Boolean))];
  if (!unique.length) return answer;
  const links = unique.map((url) => `- ${url}`).join("\n");
  const notice = locale === "uk"
    ? [
        "Сайт опубліковано за загальнодоступним посиланням",
        links,
        "Кожен, хто має посилання, може відкрити сайт. Через 15 хвилин після цієї відповіді пісочницю буде призупинено й посилання перестане працювати. Щоб відновити роботу й знову опублікувати сайт, напишіть мені в цьому чаті. Якщо сервер працює справно, адреса не зміниться.",
      ].join("\n\n")
    : locale === "ru"
    ? [
        "Сайт опубликован по публичной ссылке:",
        links,
        "Любой, у кого есть ссылка, сможет открыть сайт. Песочница останется активной 15 минут после этого ответа, затем будет приостановлена и ссылка перестанет отвечать. Попросите меня в этой ветке возобновить и снова опубликовать сайт; если сервер всё ещё исправен, адрес останется тем же.",
      ].join("\n\n")
    : [
        "The website is available at this public link:",
        links,
        "Anyone with the link can access it. The sandbox will remain active for 15 minutes after this response, then pause and the link will stop responding. Ask me in this thread to resume and publish it again; if the server is still healthy, the URL will stay the same.",
      ].join("\n\n");
  return answer.trim() ? `${answer.trimEnd()}\n\n${notice}` : notice;
}

export async function runPiPromptWithTimeout(
  session: Awaited<ReturnType<PiRuntimeService["runtime"]>>["session"],
  text: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let timer: NodeJS.Timeout | undefined;
  let rejectAbort!: (reason?: unknown) => void;
  let shutdownRequested = false;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => {
    shutdownRequested = true;
    rejectAbort(signal?.reason ?? new Error("Turn cancelled."));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  let prompt: ReturnType<typeof session.prompt> | undefined;
  try {
    prompt = session.prompt(text, { expandPromptTemplates: false, source: "extension" });
    const operations: Promise<unknown>[] = [
      prompt,
      abortPromise,
    ];
    if (timeoutMs > 0) {
      operations.push(new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          shutdownRequested = true;
          reject(new Error(`Pi turn timed out after ${timeoutMs} ms.`));
        }, timeoutMs);
      }));
    }
    await Promise.race(operations);
  } catch (error) {
    if (shutdownRequested) {
      await session.abort().catch(() => undefined);
      await prompt?.catch(() => undefined);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

function appendBudgetNotice(answer: string, reason: string, locale: UserRow["lang"]): string {
  const notice = locale === "uk" ? `Роботу зупинено, бо ${reason}` : locale === "ru"
    ? `Остановлено безопасным лимитом цикла: ${reason}`
    : `Stopped by an agent-loop safety limit: ${reason}`;
  return answer.trim() ? `${answer.trimEnd()}\n\n${notice}` : notice;
}

interface TurnPresenter {
  streamer: TurnPreview | undefined;
  status: TurnStatusMessage | undefined;
  stop: () => Promise<void>;
}

function createTurnPresenter(input: TurnInput, startedAt: number): TurnPresenter {
  const streamer = input.user.stream_mode && input.origin !== "web"
    ? new TurnPreview(input, startedAt)
    : undefined;
  const status = streamer ? undefined : new TurnStatusMessage(input);
  const onAbort = () => { void streamer?.stop(); };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  input.logger.debug("turn response mode selected", {
    threadId: input.thread.id,
    streamMode: Boolean(streamer),
    statusMessage: Boolean(status),
  });
  let typingThreadId = input.messageThreadId;
  let typing: NodeJS.Timeout | undefined;
  if (!streamer && input.origin !== "web") {
    typing = setInterval(() => {
      void input.api.sendChatAction(input.chatId, "typing", { message_thread_id: typingThreadId }).catch((err) => {
        if (typingThreadId && isThreadNotFound(err)) {
          input.logger.warn("telegram topic send failed; retrying typing action without message_thread_id", {
            threadId: input.thread.id,
            topicId: typingThreadId,
          });
          typingThreadId = undefined;
        }
      });
    }, TYPING_ACTION_INTERVAL_MS);
  }
  return {
    streamer,
    status,
    stop: async () => {
      input.signal?.removeEventListener("abort", onAbort);
      if (typing) clearInterval(typing);
      await streamer?.stop();
    },
  };
}

interface TurnStreamStats {
  modelTiming: { modelMs: number; peakContextTokens: number };
  contentEvents: number;
  toolCalls: number;
  toolResults: number;
}

function createPiStreamLoop(
  input: TurnInput,
  shaper: StreamShaper,
  streamer: TurnPreview | undefined,
  status: TurnStatusMessage | undefined,
  toolActivity: ToolActivityCollector,
): { counts: TurnStreamStats; onEvent: (event: AgentSessionEvent) => void; resetAnswer: () => void } {
  const counts: TurnStreamStats = {
    modelTiming: { modelMs: 0, peakContextTokens: 0 },
    contentEvents: 0,
    toolCalls: 0,
    toolResults: 0,
  };
  let cycleStartedAt = Date.now();
  let cycle = 0;
  const toolStartedAt = new Map<string, number>();
  let liveActivity: ToolActivity | undefined;
  let draftThinking = "", telegramThinking = "";
  const refreshActivity = () => { liveActivity = toolActivity.snapshot(shaper.runSummary().reasoningSummaries, "running"); };
  const updatePresenter = (textOnly = false) => {
    // Text deltas change only the answer. Refresh both views on any reasoning
    // or tool event, which may also introduce new values to redact.
    if (!textOnly) {
      if (input.onDraft && input.user.stream_mode) draftThinking = shaper.runSummary().reasoningSummaries.join("\n\n");
      if (streamer) telegramThinking = shaper.streamingThinkingMd();
    }
    const text = shaper.finalAnswer();
    input.onDraft?.({ text: input.user.stream_mode ? text : "",
      thinking: draftThinking,
      ...(liveActivity ? { toolActivity: liveActivity } : {}) });
    streamer?.update({ thinkingMd: telegramThinking, answerMd: text });
  };
  const updateStatus = () => {
    status?.update(buildThinkingStatus(input.t("thinking-placeholder"), shaper.toolStatusMd()));
  };
  const onEvent = (event: AgentSessionEvent) => {
    if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
      toolActivity.onEvent(event, input.signal?.aborted,
        event.type === "tool_execution_start" ? shaper.runSummary().reasoningSummaries.length : undefined);
      refreshActivity();
    }
    if (event.type === "turn_start") { cycleStartedAt = Date.now(); cycle++; }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const usage = event.message.usage;
      const ms = Date.now() - cycleStartedAt;
      const contextTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      counts.modelTiming.modelMs += ms;
      counts.modelTiming.peakContextTokens = Math.max(counts.modelTiming.peakContextTokens, contextTokens);
      input.logger.info("Pi model cycle complete", {
        threadId: input.thread.id, turnRunId: input.turnRunId, cycle, ms,
        provider: event.message.provider, model: event.message.model,
        inputTokens: usage.input, outputTokens: usage.output,
        cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite,
        cacheReadRatio: contextTokens ? usage.cacheRead / contextTokens : null,
        contextTokens, stopReason: event.message.stopReason,
      });
    }

    if (event.type === "message_update") {
      const update = event.assistantMessageEvent;
      const commentary = update.type === "text_delta" && "phase" in update && update.phase === "commentary";
      if (update.type === "toolcall_start" && shaper.finalAnswer()) {
        // Some models emit unlabelled provisional text before a tool call.
        shaper.resetAnswer();
      } else if (update.type === "text_delta" && !commentary) {
        shaper.onTextDelta(update.delta);
        counts.contentEvents += 1;
      } else if (update.type === "thinking_start") {
        shaper.resetAnswer();
        shaper.onReasoningStart();
      } else if (update.type === "thinking_delta" || commentary) {
        shaper.resetAnswer();
        shaper.onReasoningDelta(update.delta);
        counts.contentEvents += 1;
      } else if (update.type === "thinking_end") {
        shaper.onReasoningEnd();
        refreshActivity();
      } else {
        // Provider framing and partial tool JSON never change the visible draft.
        return;
      }
      updatePresenter(update.type === "text_delta" && !commentary);
      return;
    }
    if (event.type === "tool_execution_update") {
      updatePresenter();
      return;
    }
    if (event.type === "tool_execution_start") {
      toolStartedAt.set(event.toolCallId, Date.now());
      // Telegram status is visible before completion. Keep arbitrary argument
      // text in the redacted activity view only.
      shaper.onToolCall(event.toolName);
      counts.toolCalls += 1;
      input.logger.info("Pi tool call started", {
        threadId: input.thread.id,
        turnRunId: input.turnRunId,
        toolName: event.toolName,
      });
      updatePresenter();
      updateStatus();
      return;
    }
    if (event.type === "tool_execution_end") {
      const startedAt = toolStartedAt.get(event.toolCallId);
      toolStartedAt.delete(event.toolCallId);
      shaper.onToolResult(event.toolName, summarizeToolOutput(event.toolName, event.result));
      counts.toolResults += 1;
      input.logger.info("Pi tool call finished", {
        threadId: input.thread.id,
        turnRunId: input.turnRunId,
        toolName: event.toolName,
        error: event.isError || undefined,
        latencyMs: startedAt === undefined ? undefined : Math.max(0, Date.now() - startedAt),
      });
      updatePresenter();
      updateStatus();
    }
  };
  return { counts, onEvent, resetAnswer: () => { shaper.resetAnswer(); updatePresenter(); } };
}

async function resolveTurnUserMessage(input: TurnInput): Promise<MessageRow | undefined> {
  if (input.userMessageId !== undefined) {
    const accepted = await input.repos.messages.get(input.userMessageId);
    if (!accepted || accepted.thread_id !== input.thread.id || accepted.role !== "user") {
      throw new Error(`Accepted user message #${input.userMessageId} is unavailable for this turn.`);
    }
    return accepted;
  }
  const inserted = await input.repos.messages.insert({
    threadId: input.thread.id,
    role: "user",
    kind: input.userMessageKind,
    content: input.userMessageContent ?? { text: input.text },
    textPlain: input.text,
  });
  input.logger.debug("user message persisted for turn", {
    threadId: input.thread.id,
    messageId: inserted.id,
    kind: inserted.kind,
  });
  await input.onUserMessagePersisted?.(inserted);
  return inserted;
}

class TurnStatusMessage {
  private messageId?: number;
  private updates?: PreviewQueue;

  constructor(private readonly input: TurnInput) {}

  async start(text: string): Promise<void> {
    try {
      const sent = await sendPlainWithThreadFallback(this.input, text, { parse_mode: "HTML" });
      this.messageId = sent.message_id;
      if (this.input.origin === "web" && sent.message_id > 0) {
        this.input.telegramPlaceholder = { messageId: sent.message_id, state: "pending" };
      }
      if (this.input.origin !== "web" && sent.message_id > 0) {
        const { api, chatId } = this.input;
        this.updates = PreviewQueue.progress(api, chatId, (text, signal) => api.editMessageText(
          chatId, sent.message_id, text, { parse_mode: "HTML" }, signal as Parameters<typeof api.editMessageText>[4],
        ));
      }
      this.input.logger.debug("thinking status message sent", {
        threadId: this.input.thread.id,
        telegramMessageId: sent.message_id,
      });
    } catch (err) {
      this.input.logger.warn("failed to send thinking status message", { err: String(err) });
    }
  }

  update(text: string): void {
    this.updates?.update(text);
  }

  async finish(toolStatusMd: string, incomplete = false): Promise<void> {
    if (this.input.origin === "web") {
      if (this.input.signal?.aborted) await this.closePlaceholder(this.input.user.lang === "uk" ? "🛑 Зупинено." : this.input.user.lang === "ru" ? "🛑 Остановлено." : "🛑 Stopped.");
      return;
    }
    this.updates?.stop();
    if (!this.messageId) return;
    const text = buildThinkingStatus(this.input.t(incomplete ? "thinking-incomplete" : "thinking-done"), toolStatusMd);
    try {
      await this.input.api.editMessageText(this.input.chatId, this.messageId, text, { parse_mode: "HTML" });
    } catch (err) {
      this.input.logger.warn("failed to finish thinking status message", { err: String(err) });
    }
  }

  async fail(): Promise<void> {
    await this.closePlaceholder(this.input.t("error-generic"));
  }

  async cancel(toolStatusMd: string): Promise<void> {
    if (this.input.origin === "web") await this.closePlaceholder(this.input.user.lang === "uk" ? "🛑 Зупинено." : this.input.user.lang === "ru" ? "🛑 Остановлено." : "🛑 Stopped.");
    else await this.finish(toolStatusMd, true);
  }

  private async closePlaceholder(text: string): Promise<void> {
    const placeholder = this.input.telegramPlaceholder;
    if (!placeholder || placeholder.state !== "pending") return;
    placeholder.state = "attempted";
    try { await this.input.api.editMessageText(this.input.chatId, placeholder.messageId, text); }
    catch (error) { this.input.logger.warn("failed to close web turn placeholder", { threadId: this.input.thread.id, err: String(error) }); }
  }
}

function buildThinkingStatus(heading: string, toolStatusMd: string): string {
  const tools = toolStatusMd.trim();
  return tools ? `${heading}\n\n${tools}` : heading;
}

export function buildFinalThinkingSummary(input: {
  t: TurnInput["t"];
  shaper: StreamShaper;
  attachments: CreatedFileAttachment[];
  requestedAttachmentCount?: number;
  extraReasoning?: string[];
}): string {
  const summary = input.shaper.runSummary();
  const deliveredFiles = Math.min(input.attachments.length, MAX_CREATED_FILES_PER_ANSWER);
  const requestedFiles = input.requestedAttachmentCount ?? input.attachments.length;
  const filesWereCapped = requestedFiles > MAX_CREATED_FILES_PER_ANSWER;
  const extraReasoning = (input.extraReasoning ?? []).map((item) => item.trim()).filter(Boolean);
  const reasoningSummaries = [...summary.reasoningSummaries, ...extraReasoning];
  if (!reasoningSummaries.length && !summary.toolCallCount && !deliveredFiles && !filesWereCapped) return "";

  const counters = [
    input.t("thinking-final-tool-calls", {
      count: summary.toolCallCount,
    }),
  ];

  if (reasoningSummaries.length) {
    counters.push(input.t("thinking-final-reasoning", { count: reasoningSummaries.length }));
  }

  const sections = [counters.join(" · ")];

  if (deliveredFiles || filesWereCapped) {
    const sentNames = input.attachments
      .slice(0, deliveredFiles)
      .map((file) => `<code>${escapeHtml(file.name)}</code>`)
      .join(", ");
    const filesLabel =
      filesWereCapped
        ? input.t("thinking-final-files-capped", {
            sent: deliveredFiles,
            requested: requestedFiles,
            limit: MAX_CREATED_FILES_PER_ANSWER,
          })
        : input.t("thinking-final-files", { count: deliveredFiles });
    // Keep confirmed deliveries ahead of verbose reasoning/tool sections. The
    // Telegram final-thinking renderer caps long summaries from the end, so this
    // ordering guarantees that file outcomes survive that cap.
    sections.push(sentNames ? `${filesLabel}\n\n${sentNames}` : filesLabel);
  }

  if (reasoningSummaries.length) {
    sections.push(reasoningSummaries.map(formatMarkdownListItem).join("\n\n"));
  }

  if (summary.toolCounts.length) {
    // Telegram can retain the preceding loose reasoning list without an explicit block boundary.
    const toolsHeading = `<p>${escapeHtml(input.t("thinking-final-tools"))}</p>`;
    sections.push([
      toolsHeading,
      summary.toolCounts.map((tool) => `- ${tool.label}: ${tool.count}`).join("\n"),
    ].join("\n\n"));
  }

  return sections.join("\n\n");
}

function summarizeToolOutput(toolName: string, value: unknown): string {
  const wrapper = asRecord(value);
  const record = asRecord(wrapper?.details) ?? wrapper;
  if (toolName === "bash" && record) {
    if (record.timed_out === true) return "timed out";
    if (typeof record.exit_code === "number") return `exit ${record.exit_code}`;
  }
  if (record?.error) return "error";

  if (toolName === "create_file" && record) {
    return record.file_id === undefined ? "done" : formatCount(1, "file");
  }

  if (toolName === "generate_image" && record) {
    if (record.pending === true) return "generating";
    return record.generated_image === true ? "image saved" : "done";
  }

  if (toolName === "render_office_preview" && record) {
    if (Array.isArray(record.previously_passed_pages) && record.previously_passed_pages.length) {
      const reused = `${record.previously_passed_pages.length} already reviewed`;
      return Array.isArray(record.images) && record.images.length ? `${formatCount(record.images.length, "page")}, ${reused}` : reused;
    }
    return Array.isArray(record.images) ? formatCount(record.images.length, "page") : "done";
  }

  if (toolName === "validate_office_file" && record) {
    return record.approved === true ? "approved" : "review required";
  }

  if (toolName === "inspect_workspace_images" && record && Array.isArray(record.images)) {
    return formatCount(record.images.length, "image");
  }

  if (toolName === "browser_list_tabs" && record && Array.isArray(record.tabs)) {
    return formatCount(record.tabs.length, "tab");
  }

  if (toolName === "browser_list_downloads" && record && Array.isArray(record.downloads)) {
    return formatCount(record.downloads.length, "file");
  }

  if ((toolName === "browser_screenshot" || toolName === "browser_send_file") && record?.attached === true) {
    return formatCount(1, "file");
  }

  if (toolName === "browser_close_session" && record) {
    if (record.already_closed === true) return "already closed";
    if (record.closed === true && typeof record.tabs_closed === "number") {
      return formatCount(record.tabs_closed, "tab");
    }
  }

  const results = Array.isArray(record?.results) ? record.results : undefined;
  if (results) {
    return formatCount(results.length, "result");
  }

  if (toolName === "load_message" && record) {
    return formatCount(1, "result");
  }

  if (toolName === "read_file_section" && record) {
    if (Array.isArray(record.outline)) return formatCount(record.outline.length, "result");
    if (typeof record.content === "string") return formatCount(countLoadedFileSections(record.content), "result");
  }

  const text = typeof value === "string" ? value : safeJson(value);
  return text && text !== "{}" ? formatCount(1, "result") : "done";
}

function formatCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function countLoadedFileSections(content: string): number {
  return Math.max(1, content.match(/^# chunk /gm)?.length ?? 0);
}

import { DeviceError } from "../devices/errors.js";
import type { TurnInput, TurnRunner } from "./types.js";
import { sendFinal, sendFinalVisible, refreshFinalThinkingVisible, normalizeTelegramAttachmentDeliveries, sendPlainWithThreadFallback } from "./responseDelivery.js";
import { formatMarkdownListItem } from "./turnOutput.js";
import type { Emit } from "../codex/turn.js";
import type { MessageRow } from "../db/types.js";
import { PreviewQueue } from "../telegram/previewQueue.js";
import { TurnPreview } from "../telegram/turnPreview.js";
import { isThreadNotFound } from "../telegram/richApi.js";
import { MAX_CREATED_FILES_PER_ANSWER } from "../files/limits.js";
import { withoutChatFileMarkers } from "../files/contextMarker.js";
import { StreamShaper } from "./shaper.js";
import type { CreatedFileAttachment } from "../files/types.js";
import type { CodexRuntimeService } from "../codex/runtime.js";
import { asRecord, safeJson } from "../util/records.js";
import { escapeHtml } from "../util/text.js";
import {
  InferenceUsageCollector,
  type InferenceUsageDelta,
} from "../codex/usage.js";
import { resolveTurnAnswer } from "./turnOutput.js";
import { checkOpenUiAttachments, turnAllowsOpenUi } from "./openui.js";
import { ToolActivityCollector, type ToolActivity } from "./toolActivity.js";
import { ConversationError, SandboxStartupError } from "../application/errors.js";
import { isQuestionReceipt } from "../application/question.js";
import { TurnCancelledError } from "./turnFinalizer.js";

const TYPING_ACTION_INTERVAL_MS = 5000;

export const runTurn: TurnRunner = async (input) => {
  const startedAt = Date.now();
  let activeBridge: Awaited<ReturnType<CodexRuntimeService["runtime"]>>["bridge"] | undefined;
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
  let inferenceBackend: { inferenceProvider: string; inferenceModel: string; idleCompactionExpiresAt?: number } | undefined;
  let completionTurnId: string | undefined;
  let deliveryStarted = false;
  let cancelledToolsSaved = false;

  const saveCancelledTools = async () => {
    if (deliveryStarted || cancelledToolsSaved) return;
    const activity = toolActivity.snapshot(shaper.runSummary(), "cancelled");
    if (!activity) return;
    await input.repos.messages.insert({
      threadId: input.thread.id, role: "assistant", textPlain: "", thinking: "",
      content: { text: "", toolActivity: activity },
      toolImageIds: activity.calls.flatMap(call => call.imageIds ?? []),
    }).then(() => { cancelledToolsSaved = true; }).catch(error => input.logger.warn("failed to persist cancelled tool activity", {
      threadId: input.thread.id, turnRunId: input.turnRunId, error: String(error),
    }));
  };

  try {
    input.signal?.throwIfAborted();
    if (!input.codex) throw new Error("Codex runtime is not configured.");
    await input.steering?.open();
    const userMessage = await resolveTurnUserMessage(input);
    const currentFiles = userMessage ? await input.repos.files.listForMessage(userMessage.id) : [];
    const runtime = await input.codex.runtime(input.thread, input.user, input.origin);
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
    streamer?.start();
    const emit = createStreamPresenter(input, shaper, streamer, status, toolActivity);
    const usage = new InferenceUsageCollector();
    let answer: string;
    try {
      const result = await usage.run(() => runtime.run(input, userMessage, emit));
      completionTurnId = result.turnId;
      inferenceBackend = { inferenceProvider: result.provider, inferenceModel: result.model, idleCompactionExpiresAt: result.idleCompactionExpiresAt };
      answer = withoutChatFileMarkers(result.text) || withoutChatFileMarkers(runtime.bridge.responseDraft.text);
    } finally {
      inferenceUsage = usage.usage();
      const last = inferenceUsage.calls?.at(-1);
      await input.onInferenceUsage?.({
        provider: inferenceBackend?.inferenceProvider ?? last?.provider,
        model: inferenceBackend?.inferenceModel ?? last?.model,
        idleCompactionExpiresAt: inferenceBackend?.idleCompactionExpiresAt,
        usage: inferenceUsage,
      }).catch(error => input.logger.warn("failed to persist inference usage", {
        turnRunId: input.turnRunId, error: String(error),
      }));
    }
    input.signal?.throwIfAborted();
    let failureCode: string | undefined;
    const assistantResult = runtime.bridge.responseDraft;
    await runtime.bridge.outgoingFiles.verifyOfficeAttachments(input.signal);
    checkOpenUiAttachments(runtime.bridge);
    const createdFiles = runtime.bridge.attachments;
    if (runtime.bridge.outgoingFiles.unresolved.length) {
      failureCode = "attachment_preparation_failed";
      answer = [answer, input.t("files-withheld")].filter(Boolean).join("\n\n");
    }
    // Reuse the already delivered question for accounting and forks. Avoid
    // creating a second assistant message while the user fills in the card.
    const questionId = input.asyncQuestionId ?? (!answer.trim() ? input.asyncNoticeId : undefined);
    if (questionId && !assistantResult.browserHandoff && !failureCode && !createdFiles.length && !assistantResult.openui && isQuestionReceipt(answer)) {
      if (input.onDeliveryStarting && !input.onDeliveryStarting()) throw new TurnCancelledError();
      deliveryStarted = true;
      await streamer?.stop();
      await status?.remove();
      const activity = input.thread.device_workspace && toolActivity.snapshot(shaper.runSummary());
      if (activity) await input.repos.messages.finishComputerPrompt(input.thread.id, questionId, completionTurnId, activity);
      else await input.repos.messages.setCodexTurnId(questionId, completionTurnId);
      await input.onAwaitingDelivery?.({
        assistantMessageId: questionId, provider: inferenceBackend.inferenceProvider,
        model: inferenceBackend.inferenceModel, usage: inferenceUsage,
      });
      await input.onDeliveryConfirmed?.({ assistantMessageId: questionId });
      return;
    }
    if (!input.thread.device_workspace) normalizeTelegramAttachmentDeliveries(createdFiles);
    const resolvedAnswer = resolveTurnAnswer({
      answer,
      attachmentCount: createdFiles.length,
      emptyAnswer: input.t("empty-answer"),
    });
    if (resolvedAnswer.usedEmptyFallback) failureCode ??= "empty_answer";
    if (failureCode) await input.onExecutionFailure?.(failureCode);
    const finalAnswer = resolvedAnswer.answer;
    if (resolvedAnswer.usedEmptyFallback) {
      input.logger.warn("turn produced empty final answer", {
        threadId: input.thread.id,
        userId: input.user.tg_id,
        toolStatus: shaper.toolStatusMd(),
      });
    }
    let finalThinking = buildFinalThinkingSummary({
      t: input.t,
      shaper,
      // List only confirmed deliveries so the visible summary never promises a
      // pending source that may fail its lazy reload.
      attachments: createdFiles.filter((file) => input.thread.device_workspace || file.telegramDelivery),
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
      completionTurnId,
      thinkingDelivery,
      {
        provider: inferenceBackend?.inferenceProvider,
        model: inferenceBackend?.inferenceModel,
        usage: inferenceUsage,
        browserHandoff: assistantResult.browserHandoff,
        openui: !assistantResult.browserHandoff && !failureCode && turnAllowsOpenUi(input) ? assistantResult.openui : undefined,
        openuiLanguage: turnAllowsOpenUi(input) ? assistantResult.openuiLanguage : undefined,
        toolActivity: toolActivity.snapshot(shaper.runSummary()),
      },
      () => { deliveryStarted = true; },
    );
    const deliveredFinalThinking = buildFinalThinkingSummary({
      t: input.t,
      shaper,
      attachments: createdFiles.filter((file) => input.thread.device_workspace || file.telegramDelivery),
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
      toolCalls: shaper.runSummary().toolCallCount,
      failureCode,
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
    input.logger.error("turn failed", {
      turnRunId: input.turnRunId,
      threadId: input.thread.id,
      err: String(err),
      ms: Date.now() - startedAt,
      ...inferenceBackend,
      ...inferenceUsage,
    });
    const startupFailed = err instanceof SandboxStartupError;
    await input.onExecutionFailure?.(startupFailed ? "sandbox_startup_failed" : "agent_execution_failed");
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
    const explanation = input.thread.device_workspace && err instanceof ConversationError
      ? err instanceof DeviceError ? err.localized(input.user.lang) : err.message
      : input.t(startupFailed ? "error-sandbox-startup" : "error-generic");
    await sendFinal(input, "", `${explanation}\n\n${label}: ${reference}`, 0, [], {
      toolActivity: toolActivity.snapshot(shaper.runSummary()),
    });
  } finally {
    try {
      await activeBridge?.endTurn();
    } catch (err) {
      input.logger.error("Codex bridge cleanup failed", { threadId: input.thread.id, err: String(err) });
    } finally {
      await stop();
    }
  }
};

interface TurnPresenter {
  streamer: TurnPreview | undefined;
  status: TurnStatusMessage | undefined;
  stop: () => Promise<void>;
}

function createTurnPresenter(input: TurnInput, startedAt: number): TurnPresenter {
  if (input.thread.device_workspace) return { streamer: undefined, status: undefined, stop: async () => {} };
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

function createStreamPresenter(
  input: TurnInput,
  shaper: StreamShaper,
  streamer: TurnPreview | undefined,
  status: TurnStatusMessage | undefined,
  toolActivity: ToolActivityCollector,
): Emit {
  let liveActivity: ToolActivity | undefined;
  let draftThinking = "", telegramThinking = "";
  const showProgress = input.user.stream_mode || input.thread.device_workspace || input.user.cloud_activity;
  const updatePresenter = (change: "text" | "reasoning" | "tool" = "reasoning") => {
    if (change !== "text") {
      if (input.onDraft && (showProgress || change === "tool")) {
        const summary = shaper.runSummary(true);
        if (showProgress) draftThinking = summary.reasoningSummaries.join("\n\n");
        liveActivity = change === "tool" ? toolActivity.snapshot(summary, "running") : toolActivity.updateDraft(liveActivity, summary);
      }
      if (streamer) telegramThinking = shaper.streamingThinkingMd();
    }
    // Wait for the complete result to distinguish a receipt from real work.
    if (input.asyncQuestionId) return;
    const text = shaper.finalAnswer();
    input.onDraft?.({ text: input.user.stream_mode ? text : "",
      thinking: draftThinking,
      ...(liveActivity ? { toolActivity: liveActivity } : {}) });
    streamer?.update({ thinkingMd: telegramThinking, answerMd: text });
  };
  const updateStatus = () => {
    status?.update(buildThinkingStatus(input.t("thinking-placeholder"), shaper.toolStatusMd()));
  };
  return event => {
    if (event.type === "reset") {
      shaper.resetAnswer();
      shaper.onReasoningEnd();
      updatePresenter();
    } else if (event.type === "answer") {
      shaper.onTextDelta(event.delta);
      updatePresenter("text");
    } else if (event.type === "commentary") {
      shaper.onReasoningDelta(event.delta, event.summary);
      updatePresenter();
    } else if ("toolName" in event) {
      if (event.toolName === "prepare_response") return;
      toolActivity.onEvent(event, input.signal?.aborted,
        event.type === "tool_execution_start" ? shaper.runSummary(true).reasoningSummaries.length : undefined);
      if (event.type === "tool_execution_start") shaper.onToolCall(event.toolName);
      if (event.type === "tool_execution_end") {
        shaper.onToolResult(event.toolName, summarizeToolOutput(event.toolName, event.result, event.isError));
      }
      updatePresenter("tool");
      updateStatus();
    }
  };
}

async function resolveTurnUserMessage(input: TurnInput): Promise<MessageRow> {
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

  async remove(): Promise<void> {
    this.updates?.stop();
    if (!this.messageId) return;
    if (this.input.telegramPlaceholder) this.input.telegramPlaceholder.state = "attempted";
    const { api, chatId } = this.input;
    await api.deleteMessage(chatId, this.messageId, AbortSignal.timeout(3_000) as Parameters<typeof api.deleteMessage>[2])
      .catch(() => this.input.logger.warn("Could not clear question progress", { messageId: this.messageId }));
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

function summarizeToolOutput(toolName: string, value: unknown, failed = false): string {
  const wrapper = asRecord(value);
  const record = asRecord(wrapper?.details) ?? wrapper;
  if (toolName === "exec_command" && record) {
    if (record.timed_out === true) return "timed out";
    if (typeof record.exit_code === "number") return `exit ${record.exit_code}`;
  }
  if (failed || record?.error) return "error";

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

  if (toolName === "view_image" && record && Array.isArray(record.images)) {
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

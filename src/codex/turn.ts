import type { ToolEvent } from "../ai/toolActivity.js";
import type { TurnInput } from "../ai/types.js";
import type { CodexProvider, ImageGeneration } from "../ai/tools/types.js";
import { TurnCancelledError } from "../ai/turnFinalizer.js";
import { isQuestionReceipt } from "../application/question.js";
import { withoutChatFileMarkers } from "../files/contextMarker.js";
import { raceWithAbort } from "../files/cancel.js";
import { detectImageMediaType } from "../files/mediaType.js";
import { MAX_FILE_BYTES } from "../files/limits.js";
import { asRecord, stringArrayField, stringField } from "../util/records.js";
import { DeviceCodexRpc } from "./device.js";
import { Interactions } from "./interactions.js";
import { RpcError, type CodexRpc, type Params } from "./rpc.js";
import type { ThreadBridge } from "./threadBridge.js";
import { callTool } from "./tools.js";
import { codexUsageUpdate, recordInferenceUsage } from "./usage.js";
import { codexCacheModel } from "./cache-policy.js";
import type { AppAccess } from "./apps.js";
import { soundAccess, soundActivity, saveSoundFiles } from "./sound.js";
import { videoAccess, videoActivity } from "./video.js";
import { possibleFileRequest } from "./fileReuse.js";

export type TurnEvent = ToolEvent | { type: "reset" } | { type: "answer" | "commentary"; delta: string; summary?: boolean };
export type Emit = (event: TurnEvent) => void;
type Prompt = { bridge: ThreadBridge; input: TurnInput; emit: Emit };

// A failure with an observed, empty turn is different from a dropped connection.
// Never replay an ambiguous operation or undo a tool, edit, question or correction.
export class RetryableCodexFailure extends Error {
  constructor(readonly turnId?: string) { super("Codex authentication or inference unavailable."); }
}

function httpError(info: unknown) {
  const entry = asRecord(info);
  return asRecord(entry?.httpConnectionFailed) ?? asRecord(entry?.responseStreamConnectionFailed)
    ?? asRecord(entry?.responseTooManyFailedAttempts);
}

export function unauthorized(info: unknown) {
  return info === "unauthorized" || httpError(info)?.httpStatusCode === 401;
}

export function unavailable(info: unknown) {
  if (typeof info === "string") return [
    "unauthorized", "usageLimitExceeded", "rateLimitExceeded", "serverOverloaded",
    "flexUnavailable", "modelNotFound", "internalServerError",
  ].includes(info);
  const status = httpError(info)?.httpStatusCode;
  return status === null || status === 401 || status === 429 || (typeof status === "number" && status >= 500);
}

const orderedTools = new Set(["create_file", "prepare_response", "generate_image", "generate_speech"]);

const nativeTools: Record<string, string> = {
  commandExecution: "exec_command", fileChange: "apply_patch", webSearch: "web_search",
  imageView: "view_image", imageGeneration: "generate_image", contextCompaction: "compact",
  mcpToolCall: "mcp",
};

// Web activity is visible in live drafts and persisted. Keep signed URL
// parameters, userinfo and fragments out of both, including in free text.
function activityUrl(value: string) {
  const url = URL.parse(value);
  return url && (url.protocol === "https:" || url.protocol === "http:")
    ? url.origin + url.pathname : "[redacted-url]";
}

function searchText(value: string) {
  return value.replace(/https?:\/\/[^\s"'<>]+/gi, activityUrl);
}

// Native searches can start with an empty query and action "other". Only
// project the completed action's inputs, never the raw provider response.
function webSearchArgs(item: Params) {
  const action = asRecord(item.action);
  if (action?.type === "openPage" || action?.type === "findInPage") {
    const url = stringField(action, "url");
    const pattern = stringField(action, "pattern");
    return { action: action.type, ...(url && { url: activityUrl(url) }), ...(pattern && { pattern: searchText(pattern) }) };
  }
  const queries = stringArrayField(action, "queries");
  const query = stringField(action, "query") ?? stringField(item, "query") ?? queries[0];
  if (query) return { query: searchText(query), ...(queries.length > 1 && { queries: queries.map(searchText) }) };
}

async function attachImage(rpc: CodexRpc, bridge: ThreadBridge, item: Params, signal: AbortSignal) {
  if (item.failure || item.status !== "completed") return;
  let data = stringField(item, "result");
  const saved = stringField(item, "savedPath");
  if (!bridge.device && !data && saved && /^\/home\/user\/\.codex\/generated_images\/(?:[\w-]+\/)*[\w-]+\.(?:png|webp|jpe?g)$/i.test(saved)) {
    data = stringField(await rpc.request("fs/readFile", { path: saved }, signal), "dataBase64");
  }
  if (!data || data.length > MAX_FILE_BYTES * 1.4) throw new Error("Codex generated image is unavailable.");
  const bytes = Buffer.from(data.replace(/^data:image\/[\w.+-]+;base64,/, ""), "base64");
  const mime = detectImageMediaType(bytes);
  if (!mime || bytes.length > MAX_FILE_BYTES) throw new Error("Invalid generated image.");
  await bridge.outgoingFiles.bytes(async () => ({
    bytes, mime, name: `image-${bridge.attachments.length + 1}.${mime.split("/")[1]}`, origin: "generated_image", summary: "Generated by Codex",
  }), signal);
}

type TurnOptions = {
  rpc: CodexRpc; threadId: string; signal: AbortSignal; model: string; provider: CodexProvider; fastMode: boolean;
  prompt?: Prompt; start?: Params; allowRetry: boolean; onStarted?: (turnId: string, corrected: () => void) => Promise<void>;
  // A tool-only workspace supplies its own restricted dispatcher and storage.
  // Its RPC observer also receives events for its nested and social threads.
  workspace?: {
    emit: Emit;
    config: Pick<TurnInput["config"], "CODEX_IDLE_COMPACTION_MIN_TOKENS" | "CODEX_PROMPT_CACHE_TTL_MS">;
    tool(params: Params, signal: AbortSignal): Promise<unknown>;
  };
  onCompacted?: () => Promise<void>;
  imageGeneration: ImageGeneration; apps?: AppAccess;
  recordAuth?: (accepted: boolean) => void;
  refreshFailed: () => boolean;
};

export async function executeTurn(options: TurnOptions) {
  const initial = await runNativeTurn(options);
  const { prompt } = options;
  if (!initial.needsFileCorrection || !prompt) return initial;

  // Continue from the completed turn. Do not replay its input, tool calls or
  // media, impersonate the user, or reopen the closed steering queue.
  const { bridge, input, emit } = prompt;
  input.logger.info("Withheld a file request for review", { threadId: input.thread.id });
  emit({ type: "reset" });
  bridge.responseDraft = { text: "" };
  const continuation = { ...input, steering: undefined };
  const corrected = await runNativeTurn({
    ...options, allowRetry: false, onStarted: undefined,
    apps: options.apps && {
      ...options.apps,
      video: videoAccess(path => bridge.canUseReadOnlyPath(path)),
      sound: options.apps.sound && soundAccess(),
    },
    prompt: { ...prompt, input: continuation },
    start: {
      input: [], parentTurnId: initial.turnId, turnTrigger: "file_reuse",
      toolOutput: {
        name: "check_file_request", namespace: null, kind: "toolResult",
        output: "The previous request for a file was withheld. Check existing uploads, assistant attachments and workspace files. "
          + "Continue the original task using those sources. Follow this turn's transcription instructions for speech. "
          + "Preserve completed work and queued deliverables. Do not repeat external actions. If blocked, explain the precise limitation without requesting the same file.",
      },
    },
  });
  input.asyncQuestionId = continuation.asyncQuestionId;
  input.asyncNoticeId = continuation.asyncNoticeId;
  if (corrected.needsFileCorrection) {
    bridge.responseDraft = { text: "" };
    corrected.text = input.t("file-reuse-blocked");
    await input.onExecutionFailure?.("file_reuse_blocked");
  }
  return { ...corrected, compacted: initial.compacted || corrected.compacted };
}

async function runNativeTurn(options: TurnOptions) {
  const { rpc, threadId, signal, prompt, model, provider, fastMode, imageGeneration } = options;
  const bridge = prompt?.bridge;
  const emit = prompt?.emit ?? options.workspace?.emit;
  const controller = new AbortController();
  const active = AbortSignal.any([signal, rpc.signal, controller.signal]);
  const effects = new Set<Promise<unknown>>();
  let activeTurnId: string | undefined;
  let totalUsage: number | undefined;
  let responseStartedAt: number | undefined;
  let idleCompactionExpiresAt: number | undefined;
  let answer = "";
  let seenWork = false;
  let compacted = false;
  const messages = new Map<string, { commentary: boolean; async: boolean; sent: number; tail: string; held: boolean }>();
  const images = new Map<string, Params>();
  let finish!: (turn: Params) => void;
  const completed = new Promise<Params>(resolve => { finish = resolve; });
  let handOver!: () => void;
  const handoff = new Promise<void>(resolve => { handOver = resolve; });

  const corrected = () => {
    seenWork = true;
    answer = "";
    images.clear();
    emit?.({ type: "reset" });
  };
  const interactions = prompt && new Interactions(rpc, threadId, prompt.input, prompt.bridge, {
    model, imageGeneration, nativeVideo: !!options.apps?.video, nativeSound: !!options.apps?.sound,
  }, corrected, active);
  const waiting = interactions ? AbortSignal.any([active, interactions.failed.signal]) : active;

  function track<T>(task: Promise<T>) {
    effects.add(task);
    void task.then(() => effects.delete(task), error => {
      effects.delete(task);
      if (!active.aborted) controller.abort(error);
    });
    return task;
  }

  const previous = rpc.onRequest;
  const observer = rpc.onNotification;
  rpc.onRequest = async (method, params, cancelled) => {
    if (method === "account/chatgptAuthTokens/refresh") return previous?.(method, params, cancelled);
    const current = params.threadId === threadId && !!activeTurnId && params.turnId === activeTurnId;
    if (method === "mcpServer/elicitation/request") {
      const allowed = current
        && !active.aborted && !cancelled.aborted && (options.apps?.video?.allow(params) || options.apps?.sound?.allow(params));
      if (allowed) seenWork = true;
      return { action: allowed ? "accept" : "decline", content: allowed ? {} : null, _meta: null };
    }
    if (options.workspace && method === "item/tool/call") {
      if (params.threadId !== threadId) return previous?.(method, params, cancelled);
      if (!current || active.aborted || !options.start) return;
      seenWork = true;
      return track(options.workspace.tool(params, AbortSignal.any([active, cancelled])));
    }
    if (!prompt || !current) return;
    seenWork = true;
    if (method === "item/tool/requestUserInput") return interactions!.request(params, cancelled);
    if (method === "item/tool/call") {
      const callSignal = AbortSignal.any([active, cancelled]);
      const run = async () => {
        callSignal.throwIfAborted();
        if (params.tool === "browser_request_user_action") {
          const text = stringField(asRecord(params.arguments), "message");
          if (text && prompt.bridge.withholdFileRequest(text)) {
            return { success: false, contentItems: [{ type: "inputText", text: "Reuse the existing file without a browser handoff." }] };
          }
        }
        const tools = prompt.bridge.buildInput(imageGeneration);
        tools.scheduledTurnId = prompt.input.scheduledTurnId;
        const result = await callTool(tools, params, callSignal, prompt.emit, prompt.bridge.toolImages);
        if (result.success && prompt.bridge.responseDraft.browserHandoff) handOver();
        return result;
      };
      const task = orderedTools.has(String(params.tool)) || String(params.tool).startsWith("browser_") ? interactions!.ordered(run) : run();
      return track(task.catch(error => { if (!callSignal.aborted) throw error; }));
    }
    // No automatic grants for new or unrecognized permission requests.
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      return { decision: "decline" };
    }
    if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
  };

  rpc.onNotification = (method, params) => {
    if (options.workspace) observer?.(method, params);
    if (params.threadId !== threadId) return;
    const turn = asRecord(params.turn);
    if (method === "turn/started") activeTurnId ??= stringField(turn, "id");
    if (activeTurnId && (params.turnId ?? turn?.id ?? activeTurnId) !== activeTurnId) return;
    if (method === "turn/completed" && turn) {
      finish(turn);
      return;
    }
    if (method === "thread/tokenUsage/updated" && activeTurnId) {
      const usage = codexUsageUpdate(params.tokenUsage);
      if (!usage || usage.total === totalUsage) return;
      totalUsage = usage.total;
      // Codex reports usage per model call, without a cache deadline. Use the
      // first output event so streaming a long reply doesn't extend the estimate.
      const config = prompt?.input.config ?? options.workspace?.config;
      idleCompactionExpiresAt = config && config.CODEX_IDLE_COMPACTION_MIN_TOKENS > 0 && codexCacheModel(model)
        && usage.lastTokens >= config.CODEX_IDLE_COMPACTION_MIN_TOKENS && (usage.counts.cacheReadTokens || usage.counts.cacheWriteTokens)
        ? (responseStartedAt ?? Date.now()) + config.CODEX_PROMPT_CACHE_TTL_MS : undefined;
      responseStartedAt = undefined;
      if (bridge) bridge.modelCycle++;
      if (!options.workspace) recordInferenceUsage({
        provider, model, fastMode, ...(fastMode ? { requestedServiceTier: "priority" } : {}),
        ...(!prompt && { source: "compaction" }),
        ...usage.counts,
      });
      return;
    }
    if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
      const message = messages.get(String(params.itemId));
      if (message && !message.async && !message.held) {
        // A verb can span several deltas. Hold the rest of a possible file
        // request until we can check it against the full message.
        const fragment = message.tail + params.delta;
        message.held = !!bridge?.hasFiles && possibleFileRequest(fragment);
        if (message.held) return;
        message.tail = fragment.slice(-24);
        message.sent += params.delta.length;
        emit?.({ type: message.commentary ? "commentary" : "answer", delta: params.delta });
      }
      return;
    }
    if (method !== "item/started" && method !== "item/completed") return;
    const item = asRecord(params.item);
    if (!item) return;
    const id = String(item.id), kind = String(item.type);
    const starting = method === "item/started";
    if (starting && (kind === "reasoning" || kind === "agentMessage")) responseStartedAt ??= Date.now();
    if (kind === "mcpToolCall" && !starting && activeTurnId && params.turnId === activeTurnId) {
      options.apps?.video?.completed(item);
      const files = options.apps?.sound?.completed(item);
      if (files?.length && bridge) track(saveSoundFiles(bridge, files, active));
    }
    // Codex announces compaction before the provider checks authentication.
    // Only a completed compaction changes the checkpoint.
    if (kind === "contextCompaction") {
      if (starting) return;
      compacted = true;
      seenWork = true;
      if (options.onCompacted) track(options.onCompacted());
      emit?.({ type: "tool_execution_start", toolName: nativeTools.contextCompaction, toolCallId: id, args: {} });
    } else if (kind !== "userMessage" && kind !== "reasoning") seenWork = true;
    if (kind === "agentMessage") {
      const commentary = item.phase === "commentary" || item.phase === "partial_answer";
      const async = item.delivery === "async" || Array.isArray(item.questions);
      if (starting) {
        // After a hidden question, wait for the complete answer so a receipt
        // for a question the user never saw cannot leak into the preview.
        messages.set(id, { commentary, async, sent: 0, tail: "", held: !!bridge?.withheldFileRequest });
        if (!async) emit?.({ type: "reset" });
      } else {
        const text = typeof item.text === "string" ? item.text : "";
        if (async && interactions) track(interactions.announce(item));
        else {
          const delta = text.slice(messages.get(id)?.sent ?? 0);
          const body = withoutChatFileMarkers(text);
          const withheld = bridge?.withholdFileRequest(body)
            || (bridge?.withheldFileRequest && isQuestionReceipt(body));
          if (delta && !withheld) {
            emit?.({ type: commentary ? "commentary" : "answer", delta });
          }
          if (!commentary) answer = text;
        }
        messages.delete(id);
      }
      return;
    }
    if (!starting && kind === "reasoning" && Array.isArray(item.summary)) {
      // Never persist raw model reasoning or encrypted protocol data.
      const delta = item.summary.filter(v => typeof v === "string").join("\n");
      if (delta && !bridge?.requestsExistingFile(delta)) {
        seenWork = true;
        emit?.({ type: "commentary", delta: "\n" + delta, summary: true });
      }
    }
    if (kind === "imageGeneration" && imageGeneration === "native" && !starting) images.set(id, item);
    if (!Object.hasOwn(nativeTools, kind)) return;
    const toolName = kind === "mcpToolCall" ? videoActivity(item) ?? soundActivity(item) ?? nativeTools[kind] : nativeTools[kind];
    const common = { toolName, toolCallId: id };
    if (starting) {
      const args = kind === "commandExecution" ? { command: item.command, cwd: item.cwd }
        : kind === "webSearch" ? webSearchArgs(item) : kind === "imageView" ? { path: item.path } : {};
      emit?.({ ...common, type: "tool_execution_start", args });
    } else {
      const isError = !!item.failure || item.status === "failed" || item.status === "declined";
      const details = kind === "commandExecution" ? { exit_code: item.exitCode, stdout: item.aggregatedOutput }
        : { status: item.status ?? "completed" };
      // Consume the evidence immediately, before the capture queue can
      // observe another read of this filename. Discard failed views too.
      const read = kind === "imageView" && typeof item.path === "string" && rpc instanceof DeviceCodexRpc
        ? rpc.imageReads?.take(item.path) : undefined;
      if (kind === "imageView" && !isError && !["cancelled", "canceled", "error"].includes(String(item.status))
        && typeof item.path === "string" && bridge?.toolImages) {
        const filePath = item.path;
        track(bridge.toolImages.preview(filePath, active, read?.digest, read?.bytes).then(preview => {
          if (!active.aborted) emit?.({ ...common, type: "tool_execution_end", isError, args: { path: filePath },
            result: { details }, ...preview });
        }));
        return;
      }
      emit?.({ ...common, type: "tool_execution_end", isError, result: { details },
        ...(kind === "webSearch" && { args: webSearchArgs(item) }) });
    }
  };

  let ended = false;
  let retry = false;
  try {
    if (options.start) {
      const started = await rpc.request("turn/start", { threadId, ...options.start }, waiting);
      activeTurnId ??= stringField(asRecord(started.turn), "id");
      if (!activeTurnId) throw new Error("Codex returned no turn id.");
      await options.onStarted?.(activeTurnId, corrected);
      interactions?.start(activeTurnId);
    } else {
      await rpc.request("thread/compact/start", { threadId }, waiting);
    }
    const turn = await raceWithAbort(Promise.race([completed, handoff]), waiting);
    // The handoff itself is the complete answer. Interrupt the native turn in
    // finally before publishing it, so no model work overlaps the user's login.
    if (!turn && bridge && activeTurnId) {
      waiting.throwIfAborted();
      options.recordAuth?.(true);
      return { turnId: activeTurnId, text: bridge.responseDraft.text, compacted, idleCompactionExpiresAt: undefined };
    }
    if (!turn) throw new Error("Missing browser handoff turn.");
    ended = true;
    const turnId = activeTurnId ?? stringField(turn, "id");
    if (!turnId) throw new Error("Codex returned no completion id.");
    if (turn.status === "interrupted") throw new TurnCancelledError();
    if (turn.status !== "completed") {
      const code = asRecord(turn.error)?.codexErrorInfo;
      if (unauthorized(code)) options.recordAuth?.(false);
      if (options.allowRetry && !seenWork && (options.refreshFailed() || unavailable(code))) {
        if (options.start) await rpc.request("thread/revert", { threadId, beforeTurnId: turnId }, signal);
        retry = true;
        throw new RetryableCodexFailure(turnId);
      }
      throw new Error(`Codex turn failed (${typeof code === "string" ? code : "provider error"}).`);
    }
    options.recordAuth?.(true);
    await Promise.all(effects);
    waiting.throwIfAborted();
    if (!options.start && !compacted) throw new Error("Codex did not confirm compaction.");
    if (bridge) for (const item of images.values()) await attachImage(rpc, bridge, item, waiting);
    const text = withoutChatFileMarkers(answer) || withoutChatFileMarkers(bridge?.responseDraft.text ?? "");
    // Only an actual question can explain a waiting receipt. A progress
    // notice alone cannot complete the task.
    const hasVisibleOutcome = prompt?.input.asyncQuestionId
      || (!text.trim() && (bridge?.hasFileAnswer || bridge?.responseDraft.openui));
    const needsFileCorrection = bridge?.checkFileRequests(text)
      || (bridge?.withheldFileRequest && !hasVisibleOutcome && isQuestionReceipt(text));
    return { turnId, text: answer, compacted, needsFileCorrection, idleCompactionExpiresAt: compacted ? undefined : idleCompactionExpiresAt };
  } catch (error) {
    if (options.allowRetry && !seenWork && !activeTurnId && error instanceof RpcError && unavailable(error.data?.codexErrorInfo)) {
      if (unauthorized(error.data?.codexErrorInfo)) options.recordAuth?.(false);
      retry = true;
      throw new RetryableCodexFailure();
    }
    throw error;
  } finally {
    if (!ended && activeTurnId && !rpc.signal.aborted) {
      await rpc.request("turn/interrupt", { threadId, turnId: activeTurnId }, undefined, 5_000).catch(() => undefined);
      await raceWithAbort(completed, AbortSignal.any([rpc.signal, AbortSignal.timeout(5_000)])).catch(() => undefined);
    }
    controller.abort();
    rpc.onNotification = observer;
    rpc.onRequest = previous;
    await interactions?.stop(!retry);
    await Promise.allSettled(effects);
  }
}

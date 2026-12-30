import { questionsEnabled } from "../application/question.js";
import { MissingCodexContext } from "../application/errors.js";
import type { AppConfig } from "../config.js";
import type { AppDatabase } from "../db/index.js";
import type { Repos } from "../db/repos/index.js";
import type { MessageRow, ThreadRow, UserRow } from "../db/types.js";
import type { Logger } from "../logger.js";
import type { TurnInput } from "../ai/types.js";
import { renderSystemPrompt } from "../ai/prompt.js";
import type { CodexProvider, ImageGeneration } from "../ai/tools/types.js";
import { isBrowserUseConfigured } from "../config.js";
import { BrowserUseRuntimeManager } from "../browserUse/runtime.js";
import { SANDBOX_WORKSPACE } from "../sandbox/paths.js";
import type { CommandRuntime } from "../sandbox/types.js";
import { asRecord, stringField } from "../util/records.js";
import { CodexCredentials, NoChatGPTLogin, type Login } from "./credentials.js";
import { IDLE_COMPACTION_LEAD_MS } from "./cache-policy.js";
import { additionalContext, startupMemory, userInput } from "./inputs.js";
import { RpcError, type CodexRpc, type Params } from "./rpc.js";
import { DeviceCodexRpc } from "./device.js";
import { ThreadBridge } from "./threadBridge.js";
import { buildThreadTitlePrompt, THREAD_TITLE_SYSTEM_PROMPT, type ThreadTitlePromptInput } from "./threadTitle.js";
import { dynamicTools } from "./tools.js";
import { executeTurn, RetryableCodexFailure, unauthorized, unavailable, type Emit } from "./turn.js";
import { appAccess, type AppAccess } from "./apps.js";

type ThreadRuntime = {
  bridge: ThreadBridge;
  run(input: TurnInput, message: MessageRow, emit: Emit): Promise<{
    text: string; turnId: string; provider: string; model: string; idleCompactionExpiresAt?: number;
  }>;
};

export type IdleCompactionWindow = { expiresAt: number; provider: string };

export interface CodexRuntimeService {
  runtime(thread: ThreadRow, user: UserRow, origin?: ThreadRow["origin"]): Promise<ThreadRuntime>;
  compact(thread: ThreadRow, user: UserRow, signal?: AbortSignal, idle?: IdleCompactionWindow): Promise<number | null>;
  fork(source: ThreadRow, target: ThreadRow, user: UserRow, lastTurnId?: string | null, signal?: AbortSignal): Promise<void>;
  generateThreadTitle(input: ThreadTitlePromptInput & { threadId: string }): Promise<string>;
  abort(threadId: string): Promise<boolean>;
  dispose(): Promise<void>;
}

type Connection = {
  rpc: CodexRpc; provider: CodexProvider; imageGeneration: ImageGeneration; signal: AbortSignal; allowRetry: boolean;
  recordAuth?: (accepted: boolean) => void;
  refreshFailed: () => boolean;
};
type Dependencies = { config: AppConfig; db: AppDatabase; repos: Repos; logger: Logger; commandRuntime?: CommandRuntime };

function threadId(response: Params) {
  const id = stringField(asRecord(response.thread), "id");
  if (!id) throw new Error("Codex returned no thread id.");
  return id;
}

function timeout(signal: AbortSignal | undefined, ms: number) {
  return AbortSignal.any([...(signal ? [signal] : []), ...(ms ? [AbortSignal.timeout(ms)] : [])]);
}

export class CodexRuntimeManager implements CodexRuntimeService {
  readonly credentials: CodexCredentials;
  readonly browserRuntime?: BrowserUseRuntimeManager;
  private readonly active = new Map<string, AbortController>();
  private readonly shutdown = new AbortController();

  constructor(private readonly deps: Dependencies) {
    this.credentials = new CodexCredentials(deps.config);
    if (isBrowserUseConfigured(deps.config)) {
      this.browserRuntime = new BrowserUseRuntimeManager({ config: deps.config, repos: deps.repos, logger: deps.logger });
    }
  }

  async initialize() {
    const status = await this.credentials.status();
    this.deps.logger.info("Codex app-server configured", {
      oauth: status, openaiApiFallback: !!this.deps.config.OPENAI_API_KEY,
    });
    if (status !== "available" && !this.deps.config.OPENAI_API_KEY) {
      this.deps.logger.warn("Sign in to Codex from the admin panel or configure OPENAI_API_KEY before chatting.");
    }
  }

  private async settings(imageGeneration: ImageGeneration, rpc: CodexRpc, apps?: AppAccess) {
    const { config } = this.deps;
    const device = rpc instanceof DeviceCodexRpc ? rpc.device : undefined;
    return {
      // Codex rebuilds the developer message from this configuration when compacting.
      developerInstructions: await renderSystemPrompt(config, device),
      model: config.CODEX_MODEL,
      ...(device ? {} : { cwd: SANDBOX_WORKSPACE, permissions: "chat" }),
      approvalPolicy: apps ? { granular: {
        sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true,
      } } : "never",
      // ChatGPT apps and plugin bundles are independent. Apply the full policy
      // on every start, resume and fork, including on a previous Modal image.
      useSearchMcp: false,
      config: {
        // agents.enabled covers the original backend. V2 takes precedence
        // when enabled, so explicitly turn both off for every thread operation.
        "agents.enabled": false,
        "features.multi_agent_v2": false,
        "features.goals": false,
        "tools.update_plan.enabled": false,
        // Astra exposes both question tools independently of the default-mode flag.
        "tools.experimental_request_user_input.enabled": questionsEnabled(config.CODEX_QUESTIONS_ENABLED, !!device),
        "features.default_mode_request_user_input": questionsEnabled(config.CODEX_QUESTIONS_ENABLED, !!device),
        "features.image_generation": imageGeneration === "native",
        "features.plugins": false,
        "features.remote_plugin": false,
        "features.recommended_plugins": false,
        "features.skill_mcp_dependency_install": false,
        plugins: { _default: { enabled: false } },
        "features.apps": !!apps,
        apps: { _default: { enabled: false }, ...apps?.video?.apps, ...apps?.sound?.apps },
        // Rollouts can retain the former local video tools. The native
        // connector uses codex_apps and is independent of this namespace.
        "features.code_mode.excluded_tool_namespaces": imageGeneration === "api"
          ? ["video_understanding"] : ["video_understanding", "images"],
        skills: device ? { include_instructions: false } : { config: [
          { path: "/etc/codex/skills/video-understanding/SKILL.md", enabled: false },
          ...(apps?.sound ? [] : [{ name: "generate-audio", enabled: false }]),
          // The bundled skill describes native imagegen and a standalone CLI.
          // Neither is a valid generation path when signed in with an API key.
          ...(imageGeneration === "native" ? [] : [{ name: "imagegen", enabled: false }]),
        ] },
      },
      serviceTier: config.CODEX_FAST_MODE ? "priority" : "default",
    };
  }

  private async connect<T>(
    thread: ThreadRow, external: AbortSignal, operation: (connection: Connection) => Promise<T>,
    options: { retryStartup?: boolean; commandRuntime?: CommandRuntime } = {},
  ) {
    const { config, logger } = this.deps;
    const commandRuntime = options.commandRuntime ?? this.deps.commandRuntime;
    if (!commandRuntime?.withCodex) throw new Error("Codex requires an App Server runtime.");
    const signal = AbortSignal.any([external, this.shutdown.signal]);
    signal.throwIfAborted();
    const apiKey = config.OPENAI_API_KEY;
    // An invalid login or a failed token refresh is still an OAuth setup.
    // The API key may recover chat but must never silently pay for images.
    let apiOnly = false;
    const oauth = await this.credentials.oauth(signal).catch(error => {
      signal.throwIfAborted();
      apiOnly = error instanceof NoChatGPTLogin;
      return undefined;
    });
    const scope = { userId: thread.user_id, threadId: thread.id, signal, retryStartup: options.retryStartup };
    const run = (login: Login) => commandRuntime.withCodex!(scope, async rpc => {
      if (!!thread.device_workspace !== (rpc instanceof DeviceCodexRpc)) throw new Error("Unexpected Codex workspace.");
      let current = login;
      let refreshing: Promise<typeof current> | undefined;
      let refreshFailed = false;
      const recordAuth = (accepted: boolean) => {
        if (current.type === "chatgptAuthTokens") this.credentials.recordAuth(current.accessToken, accepted);
      };
      rpc.onRequest = async (method, params, cancelled) => {
        if (method !== "account/chatgptAuthTokens/refresh" || current.type !== "chatgptAuthTokens") return;
        if (params.previousAccountId && params.previousAccountId !== current.chatgptAccountId) {
          throw new Error("Unexpected Codex account.");
        }
        const active = AbortSignal.any([signal, cancelled]);
        refreshing ??= this.credentials.oauth(active, current).catch(error => {
          if (!active.aborted) {
            refreshFailed = true;
            recordAuth(false);
          }
          throw error;
        });
        current = await refreshing;
        refreshing = undefined;
        if (current.type !== "chatgptAuthTokens") throw new Error("Expected a ChatGPT login.");
        return { accessToken: current.accessToken, chatgptAccountId: current.chatgptAccountId, chatgptPlanType: null };
      };
      const chatgpt = login.type === "chatgptAuthTokens";
      try {
        const result = await rpc.request("account/login/start", login, signal);
        if (result.type !== login.type) throw new RetryableCodexFailure();
        return await operation({
          rpc, signal, recordAuth, refreshFailed: () => refreshFailed,
          provider: chatgpt ? "openai-codex" : "openai", allowRetry: chatgpt && !!apiKey,
          imageGeneration: chatgpt ? "native" : apiOnly ? "api" : "off",
        });
      } catch (error) {
        if (chatgpt && error instanceof RpcError) {
          if (unauthorized(error.data?.codexErrorInfo)) recordAuth(false);
          if (error.method === "account/login/start" || (error.method === "thread/sample" && refreshFailed)) {
            throw new RetryableCodexFailure();
          }
        }
        throw error;
      }
    });
    if (oauth) {
      try { return await run(oauth); }
      catch (error) {
        signal.throwIfAborted();
        if (!apiKey || !(error instanceof RetryableCodexFailure
          || (error instanceof RpcError && ["thread/start", "thread/resume", "thread/sample"].includes(error.method)
            && unavailable(error.data?.codexErrorInfo)))) throw error;
        logger.warn("Codex OAuth unavailable, using the OpenAI API", { threadId: thread.id });
      }
    }
    if (!apiKey) throw new Error("Codex login and OpenAI API credentials unavailable.");
    // A fresh process prevents an API key and external ChatGPT tokens sharing an auth store.
    return run({ type: "apiKey", apiKey });
  }

  private async owned(thread: ThreadRow, user: UserRow) {
    const current = await this.deps.repos.threads.get(thread.id);
    if (!current || current.user_id !== user.tg_id) throw new Error("Invalid Codex conversation owner.");
    return current;
  }

  async runtime(thread: ThreadRow, user: UserRow, origin?: ThreadRow["origin"]): Promise<ThreadRuntime> {
    const current = await this.owned(thread, user);
    const paired = current.device_workspace
      ? await this.deps.commandRuntime?.deviceTurn?.(current.user_id, current.id) : undefined;
    if (current.device_workspace && !paired) throw new Error("The connected computer is unavailable.");
    const device = paired?.device;
    const bridge = new ThreadBridge({ ...this.deps, ...paired, browserRuntime: this.browserRuntime, user, thread: current, origin });
    return { bridge, run: async (input, message, emit) => {
      if (this.active.has(thread.id)) throw new Error("This conversation already has an active turn.");
      const controller = new AbortController();
      this.active.set(thread.id, controller);
      const { config, repos } = this.deps;
      const signal = timeout(AbortSignal.any([controller.signal, ...(input.signal ? [input.signal] : [])]), config.CODEX_TURN_TIMEOUT_MS);
      try {
        const start = await userInput(bridge, message, signal);
        let saved = current.codex_thread_id;
        let memory: Awaited<ReturnType<typeof startupMemory>> | undefined;
        return await this.connect(current, signal, async connection => {
          const { rpc, signal, provider, imageGeneration } = connection;
          const apps = !device && provider === "openai-codex" ? await appAccess(rpc, signal, path => bridge.canUseReadOnlyPath(path)) : undefined;
          const settings = await this.settings(imageGeneration, rpc, apps);
          const response = saved
            ? await rpc.request("thread/resume", { ...settings, threadId: saved, excludeTurns: true }, signal)
            : await rpc.request("thread/start", {
              ...settings, historyMode: "paginated", dynamicTools: dynamicTools(bridge.buildInput(imageGeneration)),
            }, signal);
          const id = threadId(response);
          if (saved && id !== saved) throw new Error("Codex resumed a different thread.");
          const model = stringField(response, "model") ?? config.CODEX_MODEL;
          const additional = await additionalContext(bridge, {
            model, imageGeneration, nativeVideo: !!apps?.video, nativeSound: !!apps?.sound,
          });
          memory = await startupMemory(bridge, signal, memory);
          if (memory.output) additional.memory = { kind: "untrusted", value: "Private memo wake output\n" + memory.output };
          const { turnId, text, compacted, idleCompactionExpiresAt } = await executeTurn({
            ...connection, threadId: id, model, apps, fastMode: config.CODEX_FAST_MODE, prompt: { input, bridge, emit },
            start: { ...start, effort: config.CODEX_REASONING_EFFORT, additionalContext: additional },
            onCompacted: () => repos.threads.setCodexMemoryRevision(current.id, null),
            // A new thread has no resumable rollout until Codex accepts a turn.
            onStarted: async () => {
              if (saved) return;
              await repos.threads.setCodexThread(current.id, id);
              saved = id;
            },
          });
          await repos.messages.setCodexTurnId(message.id, turnId).catch(error =>
            this.deps.logger.warn("Could not save user turn checkpoint", { messageId: message.id, error: String(error) }));
          if (!compacted && memory.revision !== current.codex_memory_revision) {
            await repos.threads.setCodexMemoryRevision(current.id, memory.revision);
          }
          return { turnId, text, model, provider, idleCompactionExpiresAt };
        }, { retryStartup: true, commandRuntime: bridge.commandRuntime });
      } finally {
        this.active.delete(thread.id);
      }
    } };
  }

  async compact(thread: ThreadRow, user: UserRow, signal?: AbortSignal, idle?: IdleCompactionWindow) {
    const current = await this.owned(thread, user);
    const id = current.codex_thread_id;
    if (!id) throw new MissingCodexContext("No native context to compact.");
    if (idle && Date.now() >= idle.expiresAt) throw new Error("The estimated prompt cache has expired.");
    const { config } = this.deps;
    // An unattended request must not hold the chat indefinitely if the provider stalls.
    const timeoutMs = config.CODEX_TURN_TIMEOUT_MS || (idle ? IDLE_COMPACTION_LEAD_MS : 0);
    return this.connect(current, timeout(signal, timeoutMs), async connection => {
      if (idle && connection.provider !== idle.provider) throw new Error("The cached provider changed.");
      const resumed = await connection.rpc.request("thread/resume", { ...await this.settings(connection.imageGeneration, connection.rpc), threadId: id, excludeTurns: true }, connection.signal);
      // Provisioning a fresh VM can outlast the remaining cache window.
      if (idle && (Date.now() >= idle.expiresAt || resumed.model !== config.CODEX_MODEL)) {
        throw new Error("The estimated prompt cache is no longer available.");
      }
      await executeTurn({
        ...connection, threadId: id, model: config.CODEX_MODEL, fastMode: config.CODEX_FAST_MODE,
        allowRetry: !idle && connection.allowRetry,
        onCompacted: () => this.deps.repos.threads.setCodexMemoryRevision(current.id, null),
      });
      // The protocol confirms the checkpoint, but doesn't report a message count.
      return null;
    });
  }

  async fork(source: ThreadRow, target: ThreadRow, user: UserRow, lastTurnId?: string | null, signal?: AbortSignal) {
    const current = await this.owned(source, user);
    const destination = await this.owned(target, user);
    if (destination.parent_thread_id !== source.id || destination.codex_thread_id) throw new Error("Invalid Codex fork target.");
    if (!current.codex_thread_id) {
      if (lastTurnId) throw new Error("Missing Codex source checkpoint.");
      return;
    }
    await this.connect(destination, timeout(signal, 0), async ({ rpc, signal, imageGeneration }) => {
      const response = await rpc.request("thread/fork", {
        ...await this.settings(imageGeneration, rpc), threadId: current.codex_thread_id, lastTurnId, excludeTurns: true,
      }, signal);
      await this.deps.repos.threads.setCodexThread(destination.id, threadId(response));
    });
  }

  async generateThreadTitle(input: ThreadTitlePromptInput & { threadId: string }) {
    const { config, repos } = this.deps;
    const thread = await repos.threads.get(input.threadId);
    const id = thread?.codex_thread_id;
    if (!thread || !id) throw new Error("No completed Codex conversation for a title.");
    return this.connect(thread, timeout(undefined, config.THREAD_TITLE_TIMEOUT_MS), async ({ rpc, signal, imageGeneration, recordAuth }) => {
      await rpc.request("thread/resume", { ...await this.settings(imageGeneration, rpc), threadId: id, excludeTurns: true }, signal);
      const page = await rpc.request("thread/turns/list", { threadId: id, limit: 1 }, signal);
      const last = Array.isArray(page.data) ? asRecord(page.data[0]) : undefined;
      if (!last?.id) throw new Error("No turn available for title generation.");
      const result = await rpc.request("thread/sample", {
        threadId: id, expectedTurnId: last.id, disableMcp: true, model: config.CODEX_HELPER_MODEL,
        prompt: THREAD_TITLE_SYSTEM_PROMPT + "\n" + buildThreadTitlePrompt(input),
      }, signal, 0);
      recordAuth?.(true);
      return stringField(result, "text") ?? "";
    });
  }

  async abort(threadId: string) {
    const active = this.active.get(threadId);
    active?.abort();
    return !!active;
  }

  async dispose() {
    this.shutdown.abort();
    for (const controller of this.active.values()) controller.abort();
    await this.browserRuntime?.dispose();
  }
}

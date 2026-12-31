import type { AppConfig } from "../config.js";
import type { CodexCredentials, Login } from "./credentials.js";
import type { CodexRpc, Params } from "./rpc.js";
import { RetryableCodexFailure } from "./turn.js";

// Both ordinary chats and tool-only conversations authenticate the app server
// over the same private RPC channel. One refresh can serve concurrent requests.
export async function loginCodex(rpc: CodexRpc, credentials: CodexCredentials, login: Login, signal: AbortSignal) {
  let current = login;
  let refreshing: Promise<typeof current> | undefined;
  let refreshFailed = false;
  const recordAuth = (accepted: boolean) => {
    if (current.type === "chatgptAuthTokens") credentials.recordAuth(current.accessToken, accepted);
  };
  rpc.onRequest = async (method, params, cancelled) => {
    if (method !== "account/chatgptAuthTokens/refresh" || current.type !== "chatgptAuthTokens") return;
    if (params.previousAccountId && params.previousAccountId !== current.chatgptAccountId) {
      throw new Error("Unexpected Codex account.");
    }
    const active = AbortSignal.any([signal, cancelled]);
    refreshing ??= credentials.oauth(active, current).catch(error => {
      if (!active.aborted) {
        refreshFailed = true;
        recordAuth(false);
      }
      throw error;
    });
    const pending = refreshing;
    try {
      current = await pending;
      refreshFailed = false;
    } finally {
      if (refreshing === pending) refreshing = undefined;
    }
    if (current.type !== "chatgptAuthTokens") throw new Error("Expected a ChatGPT login.");
    return { accessToken: current.accessToken, chatgptAccountId: current.chatgptAccountId, chatgptPlanType: null };
  };
  const result = await rpc.request("account/login/start", login, signal);
  if (result.type !== login.type) throw new RetryableCodexFailure();
  return { recordAuth, refreshFailed: () => refreshFailed };
}

export function turnSignal(signal: AbortSignal | undefined, ms: number) {
  return AbortSignal.any([...(signal ? [signal] : []), ...(ms ? [AbortSignal.timeout(ms)] : [])]);
}

export function threadDefaults(config: Pick<AppConfig, "CODEX_MODEL" | "CODEX_FAST_MODE">) {
  return {
    model: config.CODEX_MODEL,
    serviceTier: config.CODEX_FAST_MODE ? "priority" : "default",
    useSearchMcp: false,
  };
}

export function openThread(rpc: CodexRpc, settings: Params, saved: string | null | undefined,
  start: () => Params, signal?: AbortSignal) {
  return saved
    ? rpc.request("thread/resume", { ...settings, threadId: saved, excludeTurns: true }, signal)
    : rpc.request("thread/start", { ...settings, historyMode: "paginated", ...start() }, signal);
}

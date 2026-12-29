import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Loader } from "@cloudflare/kumo/components/loader";
import { IconAlertCircle, IconBrandTelegram, IconFingerprint, IconLock, IconRefresh } from "@tabler/icons-react";
import type { ChatProfile } from "../../chat-types.js";
import { desktopLogin, loginReturnPath, type LoginFailure } from "../../login-return.js";
import { BrandMark } from "../brand.js";
import { localizeServerError, UiLanguageContext, useUiLanguage } from "../i18n.js";
import { useLoginFailure } from "../login-failure.js";
import type { PasskeyError } from "../passkeys.js";
import { usePasskeySignIn } from "../use-passkey-sign-in.js";
import { CHAT_SESSION_EXPIRED_EVENT, ChatApiError, bindChatRequests, chatApi, invalidateChatRequests } from "./api.js";
import { clearStoredDrafts, DraftStore } from "./drafts.js";
import { deviceLanguage, DocumentLanguage } from "./preferences.js";
import { useChatStrings } from "./strings.js";
import { clearComputerLink, computerLink, watchComputerLink } from "./computer-link.js";

// Lets the page start downloading the workspace while the session is checked. It holds no account data.
const SIGNED_IN_HINT = "chat-signed-in";
const SIGN_OUT_INTENT = "chat-sign-out";
const FIRST_RECONNECT_DELAY_MS = 1_500;
const MAX_RECONNECT_DELAY_MS = 30_000;
export function probablySignedIn(): boolean {
  try { return localStorage.getItem(SIGNED_IN_HINT) === "1"; } catch { return false; }
}
function rememberSignedIn(signedIn: boolean) {
  try { if (signedIn) localStorage.setItem(SIGNED_IN_HINT, "1"); else localStorage.removeItem(SIGNED_IN_HINT); } catch { /* Storage can be disabled. */ }
}

function pendingSignOut(): number | undefined {
  try {
    const userId = Number(sessionStorage.getItem(SIGN_OUT_INTENT));
    if (Number.isSafeInteger(userId) && userId > 0) return userId;
  } catch { /* Storage can be disabled. */ }
}

function rememberSignOut(userId: number | null) {
  try {
    if (userId === null) sessionStorage.removeItem(SIGN_OUT_INTENT);
    else sessionStorage.setItem(SIGN_OUT_INTENT, String(userId));
  } catch { /* Keep the intent in memory while this page is open. */ }
}

export interface SignedIn { user: ChatProfile; botUsername: string; maxFileBytes: number; admin: boolean; passkeyAvailable?: boolean; drafts: DraftStore }

type Notice = "none" | "signed-out" | "session-ended";
type GateState =
  | { kind: "checking" | "signing-out" }
  | { kind: "unreachable"; notice: Notice }
  | { kind: "sign-out-failed"; userId: number }
  | { kind: "signed-out"; loginAvailable: boolean; passkeyAvailable: boolean; notice: Notice }
  | { kind: "signed-in"; session: SignedIn };

/** The signed-out frame; the workspace reuses it while it learns the account's language. */
function AccessFrame({ busy, children, title, description }: { busy: boolean; children: ReactNode; title?: string; description?: string }) {
  const t = useChatStrings();
  return <main className="chat-access">
    <section className="chat-access-panel" aria-labelledby="chat-access-title" aria-busy={busy}>
      <BrandMark className="chat-access-logo" />
      <h1 id="chat-access-title">{title ?? t.appName}</h1>
      <p className="chat-access-lede">{description ?? t.signInDescription}</p>
      <div className="chat-access-slot">{children}</div>
    </section>
  </main>;
}

export function AdminAccessFrame({ busy, children }: { busy: boolean; children: ReactNode }) {
  return <AccessFrame busy={busy} title="Admin" description="AI KaRiLaA conversations, usage, and connections.">{children}</AccessFrame>;
}

export function WorkspaceLoading() {
  const t = useChatStrings();
  return <AccessFrame busy><p className="chat-access-status" role="status"><Loader size="sm" /> {t.loadingWorkspace}</p></AccessFrame>;
}

/** Shown when the workspace code could not be downloaded; retrying requests it again. */
export function WorkspaceLoadFailed({ retry, updateReady }: { retry: () => void; updateReady: boolean }) {
  const t = useChatStrings();
  const controlled = typeof location !== "undefined" && location.pathname === "/chat/" && navigator.serviceWorker?.controller;
  return <AccessFrame busy={false}>
    <p className="chat-access-note is-error" role="alert"><IconAlertCircle size={16} aria-hidden="true" /><span><strong>{t.serverUnreachable}.</strong> {t.checkConnection}</span></p>
    {updateReady && <p className="chat-access-note" role="status">{t.appUpdateReady}</p>}
    <Button size="lg" variant="secondary" className="chat-access-button" icon={<IconRefresh size={18} aria-hidden="true" />} onClick={retry}>{t.tryAgain}</Button>
    {controlled
      ? <LinkButton size="lg" variant="ghost" className="chat-access-button" href={`/${location.search}`}>{t.openChatInBrowser}</LinkButton>
      : <Button size="lg" variant="ghost" className="chat-access-button" onClick={() => location.reload()}>{t.reloadPage}</Button>}
  </AccessFrame>;
}

export function ChatGate({ children }: { children: (session: SignedIn, signOut: () => Promise<void>) => ReactNode }) {
  const loginFailure = useLoginFailure();
  const [unfinishedSignOut] = useState(pendingSignOut);
  const [state, setState] = useState<GateState>(() => unfinishedSignOut === undefined
    ? { kind: "checking" } : { kind: "sign-out-failed", userId: unfinishedSignOut });
  const [sessionRequest, setSessionRequest] = useState<{ notice: Notice } | null>(() => unfinishedSignOut === undefined ? { notice: "none" } : null);
  const operation = useRef<{ kind: "idle" | "checking" | "signing-out" | "sign-out-failed" }>({
    kind: unfinishedSignOut === undefined ? "idle" : "sign-out-failed",
  });
  const reconnectDelay = useRef(FIRST_RECONNECT_DELAY_MS);
  const drafts = useRef<DraftStore | null>(null);
  const endSession = useCallback(() => {
    if (drafts.current) clearComputerLink();
    invalidateChatRequests();
    drafts.current?.close();
    drafts.current = null;
    clearStoredDrafts();
  }, []);

  const check = useCallback(async (signal: AbortSignal, notice: Notice = "none") => {
    if (operation.current.kind === "signing-out" || operation.current.kind === "sign-out-failed") return;
    const attempt = { kind: "checking" } as const;
    operation.current = attempt;
    try {
      const session = await chatApi.session(signal);
      if (signal.aborted || operation.current !== attempt) return;
      reconnectDelay.current = FIRST_RECONNECT_DELAY_MS;
      if (session.authenticated) {
        if (drafts.current?.userId !== session.user.id) {
          if (drafts.current) endSession();
          drafts.current = new DraftStore(session.user.id);
          bindChatRequests(session.user.id);
        }
        rememberSignedIn(true);
        setState({ kind: "signed-in", session: { ...session, drafts: drafts.current } });
      } else {
        endSession();
        rememberSignedIn(false);
        setState({ kind: "signed-out", loginAvailable: session.loginAvailable, passkeyAvailable: session.passkeyAvailable === true, notice });
      }
    } catch (error) {
      if (signal.aborted || operation.current !== attempt) return;
      if (error instanceof ChatApiError && error.status === 401) {
        reconnectDelay.current = FIRST_RECONNECT_DELAY_MS;
        endSession();
        rememberSignedIn(false);
        setState({ kind: "signed-out", loginAvailable: true, passkeyAvailable: false, notice });
      } else {
        setState({ kind: "unreachable", notice });
      }
    } finally {
      if (operation.current === attempt) operation.current = { kind: "idle" };
    }
  }, [endSession]);

  useEffect(() => {
    if (!sessionRequest) return;
    const controller = new AbortController();
    void check(controller.signal, sessionRequest.notice);
    return () => controller.abort();
  }, [check, sessionRequest]);

  const retry = useCallback((notice: Notice, automatic = false) => {
    reconnectDelay.current = automatic
      ? Math.min(reconnectDelay.current * 2, MAX_RECONNECT_DELAY_MS)
      : FIRST_RECONNECT_DELAY_MS;
    setState({ kind: "checking" });
    setSessionRequest({ notice });
  }, []);

  useEffect(() => {
    if (state.kind !== "unreachable") return;
    let checking = false;
    const reconnect = () => {
      if (checking || document.hidden || !navigator.onLine) return;
      checking = true;
      retry(state.notice, true);
    };
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", reconnect);
    // The service can recover without a browser connectivity event.
    const timer = !document.hidden ? setTimeout(reconnect, reconnectDelay.current) : undefined;
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", reconnect);
      document.removeEventListener("visibilitychange", reconnect);
    };
  }, [state, retry]);

  useEffect(() => {
    const controller = new AbortController();
    const expired = () => {
      if (operation.current.kind === "signing-out" || operation.current.kind === "sign-out-failed") return;
      reconnectDelay.current = FIRST_RECONNECT_DELAY_MS;
      endSession();
      setState({ kind: "checking" });
      void check(controller.signal, "session-ended");
    };
    window.addEventListener(CHAT_SESSION_EXPIRED_EVENT, expired);
    return () => { controller.abort(); window.removeEventListener(CHAT_SESSION_EXPIRED_EVENT, expired); };
  }, [check, endSession]);

  useEffect(() => () => { endSession(); }, [endSession]);

  const signOut = useCallback(async (userId = drafts.current?.userId) => {
    if (userId === undefined || operation.current.kind === "signing-out") return;
    operation.current = { kind: "signing-out" };
    rememberSignOut(userId);
    const logout = chatApi.logout(userId);
    endSession();
    rememberSignedIn(false);
    setState({ kind: "signing-out" });
    let passkeyAvailable = false;
    try {
      const result = await logout;
      passkeyAvailable = typeof result === "object" && result !== null && "passkeyAvailable" in result && result.passkeyAvailable === true;
    } catch (error) {
      if (!(error instanceof ChatApiError) || error.status !== 401) {
        operation.current = { kind: "sign-out-failed" };
        setState({ kind: "sign-out-failed", userId });
        return;
      }
    }
    operation.current = { kind: "idle" };
    rememberSignOut(null);
    history.replaceState(null, "", location.pathname);
    setState({ kind: "signed-out", loginAvailable: true, passkeyAvailable, notice: "signed-out" });
  }, [endSession]);

  if (state.kind === "signed-in") {
    const query = new URLSearchParams(location.search);
    const desktop = desktopLogin(query);
    const outcome = query.get("desktop");
    if (outcome === "complete" || outcome === "failed" || outcome === "cancelled") {
      const language = deviceLanguage();
      const t = desktopCopy[language];
      return <UiLanguageContext.Provider value={language}>
        <DocumentLanguage language={language} />
        <AccessFrame busy={false} title="AI KaRiLaA Chat" description={outcome === "complete" ? t.success : outcome === "failed" ? t.error : t.cancelled}>
          <LinkButton href="/chat/" size="lg" variant="secondary" className="chat-access-button">AI KaRiLaA</LinkButton>
        </AccessFrame>
      </UiLanguageContext.Provider>;
    }
    if (desktop) {
      const language = deviceLanguage();
      return <UiLanguageContext.Provider value={language}>
        <DocumentLanguage language={language} />
        <DesktopApproval user={state.session.user} request={desktop} />
      </UiLanguageContext.Provider>;
    }
    return children(state.session, signOut);
  }
  // Before an account is known, use the last interface language on this device.
  const language = deviceLanguage();
  return <UiLanguageContext.Provider value={language}>
    <DocumentLanguage language={language} />
    <SignedOut state={state} retry={() => {
      if (state.kind === "sign-out-failed") void signOut(state.userId);
      else if (state.kind === "unreachable") retry(state.notice);
    }} onPasskeySignIn={() => retry("none")} loginFailure={loginFailure} />
  </UiLanguageContext.Provider>;
}

/** The message for a passkey sign-in the browser or the server did not complete. */
function passkeySignInError(error: PasskeyError, t: ReturnType<typeof useChatStrings>, language: ReturnType<typeof useUiLanguage>) {
  if (error.reason === "wrong-site") return t.passkeyWrongSite;
  if ((error.reason === "unknown" || error.reason === "rejected") && error.message !== error.reason) return localizeServerError(error.message, language, error.status);
  return t.passkeySignInFailed;
}

const desktopCopy = {
  en: {
    title: "Sign in to AI KaRiLaA Chat", confirm: "Allow sign-in", cancel: "Cancel",
    note: "Allow the app on this Mac to access your chats and connected computers. Continue only if you started this sign-in.",
    success: "Return to the Mac app. You can close this tab.", cancelled: "Sign-in cancelled.",
    error: "Return to the Mac app and try signing in again.",
  },
  ru: {
    title: "Вход в AI KaRiLaA Chat", confirm: "Разрешить вход", cancel: "Отмена",
    note: "Приложение на этом Mac получит доступ к вашим чатам и подключённым компьютерам. Продолжайте, только если сами начали вход.",
    success: "Вернитесь в приложение на Mac. Эту вкладку можно закрыть.", cancelled: "Вход отменён.",
    error: "Вернитесь в приложение на Mac и повторите вход.",
  },
  uk: {
    title: "Вхід до AI KaRiLaA Chat", confirm: "Дозволити вхід", cancel: "Скасувати",
    note: "Програма на цьому Mac отримає доступ до ваших чатів і підключених комп’ютерів. Продовжуйте, лише якщо ви самі почали вхід.",
    success: "Поверніться до програми на Mac. Цю вкладку можна закрити.", cancelled: "Вхід скасовано.",
    error: "Поверніться до програми на Mac і повторіть вхід.",
  },
};

function DesktopApproval({ user, request }: { user: ChatProfile; request: NonNullable<ReturnType<typeof desktopLogin>> }) {
  const t = desktopCopy[useUiLanguage()];
  const [state, setState] = useState<"idle" | "approving" | "error">("idle");
  const busy = state === "approving";
  function finish(result: { code: string } | { error: string }) {
    const query = new URLSearchParams({ state: request.state, ...result });
    location.replace(`http://127.0.0.1:${request.port}/oauth/callback?${query}`);
  }
  return <AccessFrame busy={busy} title={t.title} description={t.note}>
    <strong>{user.name || user.username || user.id}{user.username && user.name ? ` · @${user.username}` : ""}</strong>
    {state === "error" && <div className="chat-access-note is-error" role="alert">{t.error}</div>}
    <Button size="lg" variant="primary" className="chat-access-button" disabled={busy} onClick={async () => {
      setState("approving");
      try { const { code } = await chatApi.approveDesktop(request.challenge); finish({ code }); }
      catch { setState("error"); }
    }}>{t.confirm}</Button>
    <Button size="lg" variant="ghost" className="chat-access-button" disabled={busy} onClick={() => finish({ error: "access_denied" })}>{t.cancel}</Button>
  </AccessFrame>;
}

function SignedOut({ state, retry, onPasskeySignIn, loginFailure }: { state: Exclude<GateState, { kind: "signed-in" }>; retry: () => void; onPasskeySignIn: () => void; loginFailure?: LoginFailure }) {
  const t = useChatStrings();
  const passkey = usePasskeySignIn(state.kind === "signed-out" && state.loginAvailable && state.passkeyAvailable, onPasskeySignIn);
  const waiting = passkey.state.kind === "waiting";
  // OAuth navigates off site. Keep the original tab alive with the pairing
  // secret, and check the shared session when the owner returns here.
  const link = useSyncExternalStore(watchComputerLink, computerLink, () => undefined);
  useEffect(() => {
    if (!link || state.kind !== "signed-out" || waiting) return;
    const resume = () => { if (!document.hidden) onPasskeySignIn(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [link, state.kind, onPasskeySignIn, waiting]);
  const language = useUiLanguage();
  const returnTo = loginReturnPath(window.location.pathname + window.location.search);
  const signInUrl = `/api/auth/telegram/start${returnTo === "/" ? "" : `?return=${encodeURIComponent(returnTo)}`}`;
  const checking = state.kind === "checking" || state.kind === "signing-out";
  return <AccessFrame busy={checking}>
    {checking && <p className="chat-access-status" role="status"><Loader size="sm" /> {t.checkingSession}</p>}
    {(state.kind === "unreachable" || state.kind === "sign-out-failed") && <>
      <p className="chat-access-note is-error" role="alert"><IconAlertCircle size={16} aria-hidden="true" /><span>{state.kind === "sign-out-failed" ? t.signOutFailed : <><strong>{t.serverUnreachable}.</strong> {t.checkConnection}</>}</span></p>
      <Button size="lg" variant="secondary" className="chat-access-button" icon={<IconRefresh size={18} aria-hidden="true" />} onClick={retry}>{t.tryAgain}</Button>
    </>}
    {state.kind === "signed-out" && <>
      {loginFailure && passkey.state.kind === "idle" && <p className="chat-access-note is-error" role="alert">{t.loginFailure[loginFailure]}</p>}
      {passkey.state.kind === "failed" && <p className="chat-access-note is-error" role="alert">{passkeySignInError(passkey.state.error, t, language)}</p>}
      {state.notice !== "none" && <p className="chat-access-note" role="status">{state.notice === "signed-out" ? t.signedOutNotice : t.sessionEnded}</p>}
      {state.loginAvailable
        ? <>
          {link && <p className="chat-access-note">{t.returnToConnect}</p>}
          <LinkButton variant="primary" size="lg" className="chat-access-button" href={signInUrl}
            {...(link && { target: "_blank", rel: "noopener noreferrer" })}><IconBrandTelegram size={18} aria-hidden="true" />{t.signInWithTelegram}</LinkButton>
          {passkey.available && <Button variant="secondary" size="lg" className="chat-access-button" loading={waiting}
            icon={<IconFingerprint size={18} aria-hidden="true" />} onClick={() => void passkey.start()}>{t.signInWithPasskey}</Button>}
          <p className="sr-only" role="status">{waiting ? t.waitingForPasskey : ""}</p>
        </>
        : <p className="chat-access-note" role="note"><IconLock size={16} aria-hidden="true" /><span><strong>{t.signInUnavailable}.</strong> {t.signInNotConfigured}</span></p>}
    </>}
  </AccessFrame>;
}

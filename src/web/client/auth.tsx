import { cn } from "@cloudflare/kumo/utils";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { IconArrowLeft, IconBrandTelegram, IconFingerprint, IconLoader2, IconRefresh } from "@tabler/icons-react";
import type { AdminSession } from "../admin-types.js";
import { logo } from "./brand.js";
import { apiJson, SESSION_EXPIRED_EVENT } from "./api.js";
import { Button, buttonVariants } from "./components/ui/button.js";
import { useLoginFailure } from "./login-failure.js";
import { usePasskeySignIn } from "./use-passkey-sign-in.js";

type AdminState =
  | { kind: "checking" }
  | { kind: "unreachable" }
  | { kind: "signed-out"; loginAvailable: boolean; passkeyAvailable: boolean; ended: boolean }
  | { kind: "not-admin"; id: number }
  | { kind: "admin"; userId: number; passkeyAvailable: boolean };

/** The signed-in admin's own account, for the dashboard's account-bound features such as passkeys. */
export interface AdminAccount { userId: number; passkeyAvailable: boolean }
const AdminAccountContext = createContext<AdminAccount | null>(null);
export function useAdminAccount(): AdminAccount {
  const account = useContext(AdminAccountContext);
  if (!account) throw new Error("useAdminAccount needs AdminGate.");
  return account;
}

/** The admin dashboard uses the website's Telegram session; WEB_ADMIN_USER_IDS decides who gets in. */
export function AdminGate({ children }: { children: ReactNode }) {
  const loginFailure = useLoginFailure();
  const [state, setState] = useState<AdminState>({ kind: "checking" });
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const expired = () => setRevision(v => v + 1);
    window.addEventListener(SESSION_EXPIRED_EVENT, expired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, expired);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    const check = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const session = await apiJson<AdminSession>("/api/admin/session", { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!session.authenticated) setState(previous => ({ kind: "signed-out", loginAvailable: session.loginAvailable, passkeyAvailable: session.passkeyAvailable === true, ended: previous.kind === "admin" }));
        else if (session.admin) setState({ kind: "admin", userId: session.userId, passkeyAvailable: session.passkeyAvailable === true });
        else setState({ kind: "not-admin", id: session.userId });
      } catch {
        // A brief outage keeps an open dashboard; requests inside it report their own failures.
        if (!controller.signal.aborted) setState(previous => previous.kind === "admin" ? previous : { kind: "unreachable" });
      } finally { busy = false; }
    };
    void check();
    const timer = setInterval(() => void check(), 60_000);
    const visible = () => { if (!document.hidden) void check(); };
    window.addEventListener("focus", visible);
    window.addEventListener("pageshow", visible);
    document.addEventListener("visibilitychange", visible);
    return () => { controller.abort(); clearInterval(timer); window.removeEventListener("focus", visible); window.removeEventListener("pageshow", visible); document.removeEventListener("visibilitychange", visible); };
  }, [revision]);

  const recheck = useCallback(() => { setState({ kind: "checking" }); setRevision(v => v + 1); }, []);
  const passkey = usePasskeySignIn(state.kind === "signed-out" && state.loginAvailable && state.passkeyAvailable, recheck);

  const userId = state.kind === "admin" ? state.userId : null;
  const passkeyAvailable = state.kind === "admin" && state.passkeyAvailable;
  const account = useMemo(() => userId === null ? null : { userId, passkeyAvailable }, [userId, passkeyAvailable]);

  // Keyed by account: another admin signing in from another tab starts a fresh dashboard, so no
  // list, dialog or late request of the previous admin carries over.
  if (account) return <AdminAccountContext.Provider key={account.userId} value={account}>{children}</AdminAccountContext.Provider>;
  return <main className="access-page">
    <section className="access-panel" aria-labelledby="access-title" aria-busy={state.kind === "checking"}>
      <img className="access-logo" src={logo} alt="" width={56} height={56} />
      <h1 id="access-title">Admin</h1>
      <p className="access-lede">AI KaRiLaA conversations, usage, and connections.</p>
      <div className="access-slot">
        {state.kind === "checking" && <p className="access-check" role="status"><IconLoader2 className="activity-spinner" size={16} aria-hidden="true" /> Checking your session…</p>}
        {state.kind === "unreachable" && <>
          <p className="access-note is-error" role="alert">Could not check your session. Check your connection and try again.</p>
          <Button className="access-submit" onClick={() => { setState({ kind: "checking" }); setRevision(v => v + 1); }}><IconRefresh aria-hidden="true" /> Try again</Button>
        </>}
        {state.kind === "signed-out" && <>
          {loginFailure && passkey.state.kind === "idle" && <p className="access-note is-error" role="alert">Telegram sign-in did not complete. Try signing in again.</p>}
          {passkey.state.kind === "failed" && <p className="access-note is-error" role="alert">{passkey.state.error.reason === "wrong-site"
            ? "Passkeys work only at this website's main address."
            : passkey.state.error.message !== passkey.state.error.reason ? passkey.state.error.message : "Passkey sign-in did not complete. Try again or sign in with Telegram."}</p>}
          {state.ended && <p className="access-note" role="status">Your session ended. Sign in again to continue.</p>}
          {state.loginAvailable
            ? <>
              <a className={cn(buttonVariants({ variant: "primary" }), "access-submit")} href="/api/auth/telegram/start?return=/admin"><IconBrandTelegram aria-hidden="true" /> Sign in with Telegram</a>
              {passkey.available && <Button className="access-submit" disabled={passkey.state.kind === "waiting"} aria-busy={passkey.state.kind === "waiting"} onClick={() => void passkey.start()}>
                {passkey.state.kind === "waiting" ? <IconLoader2 className="activity-spinner" aria-hidden="true" /> : <IconFingerprint aria-hidden="true" />} Sign in with a passkey
              </Button>}
            </>
            : <p className="access-note" role="note">Telegram sign-in is not available. Check the website's Telegram login settings.</p>}
        </>}
        {state.kind === "not-admin" && <>
          <p className="access-note" role="status">You're signed in with <strong>Telegram ID {state.id}</strong>, which isn't an admin account.</p>
          <a className={cn(buttonVariants(), "access-submit")} href="/"><IconArrowLeft aria-hidden="true" /> Back to chat</a>
        </>}
      </div>
    </section>
  </main>;
}

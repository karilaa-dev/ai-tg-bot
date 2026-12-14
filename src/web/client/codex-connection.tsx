import { useEffect, useRef, useState } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { IconAlertCircle, IconArrowUpRight, IconCheck, IconChecks, IconCopy, IconKey, IconLoader2, IconShieldCheck, IconX } from "@tabler/icons-react";
import type { CodexStatus } from "../admin-types.js";
import type { RequestState } from "./request-state.js";
import { apiJson } from "./api.js";
import { AdminPage } from "./admin-page.js";

/** Device authorization never sends the admin to a URL supplied by an arbitrary host. */
export function trustedVerificationUri(value?: string): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "auth.openai.com" && !url.username && !url.password && !url.port ? url.href : null;
  } catch { return null; }
}

export function CodexNotice({ open }: { open: () => void }) {
  const [status, setStatus] = useState<CodexStatus["credentialStatus"] | null>();
  useEffect(() => {
    const controller = new AbortController();
    let fetching = false;
    const check = async () => {
      if (fetching || document.hidden) return;
      fetching = true;
      try {
        const result = await apiJson<{ credentialStatus: CodexStatus["credentialStatus"] | null }>("/api/admin/codex/status", { signal: controller.signal });
        if (!controller.signal.aborted) setStatus(result.credentialStatus);
      } catch {
        // Keep the last confirmed status during network outages.
      } finally { fetching = false; }
    };
    void check();
    const timer = setInterval(check, 15_000);
    document.addEventListener("visibilitychange", check);
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", check); };
  }, []);
  if (!status || status === "available") return null;
  return <div className="admin-codex-notice" role="alert">
    <IconAlertCircle size={18} aria-hidden="true" />
    <span>{status === "missing" ? "Codex is disconnected" : "Codex needs a new sign-in"}</span>
    <Button variant="secondary" size="sm" onClick={open}>Sign in</Button>
  </div>;
}

export function CodexConnection() {
  const [data, setData] = useState<CodexStatus | null>(null);
  const [request, setRequest] = useState<RequestState<string>>({ kind: "idle" });
  const busy = request.kind === "pending";
  const error = request.kind === "failed" ? request.error : "";
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(Date.now);
  const [clipboard, setClipboard] = useState<{ code: string; kind: "copied" | "failed" } | null>(null);
  const generation = useRef(0);
  const actionController = useRef<AbortController | null>(null);
  const pending = data?.login.status === "pending" || data?.login.status === "starting";

  useEffect(() => () => actionController.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    let fetching = false;
    const load = async () => {
      if (fetching || actionController.current || document.hidden) return;
      fetching = true;
      const current = generation.current;
      try {
        const status = await apiJson<CodexStatus>("/api/admin/codex", { signal: controller.signal });
        if (!controller.signal.aborted && current === generation.current) { setData(status); setRequest({ kind: "idle" }); }
      } catch (error) { if (!controller.signal.aborted && current === generation.current) setRequest({ kind: "failed", error: error instanceof Error ? error.message : "Could not load the Codex connection." }); }
      finally { fetching = false; }
    };
    void load();
    const timer = setInterval(() => void load(), pending ? 2_000 : 15_000);
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [pending, revision]);
  useEffect(() => {
    if (!pending) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [pending]);

  const changeLogin = async (method: "POST" | "DELETE") => {
    if (actionController.current) return;
    generation.current++; setRequest({ kind: "pending" });
    const controller = new AbortController();
    actionController.current = controller;
    try {
      const status = await apiJson<CodexStatus>("/api/admin/codex/login", { method, signal: controller.signal });
      if (!controller.signal.aborted) { setData(status); setRequest({ kind: "idle" }); setRevision(value => value + 1); }
    } catch (error) { if (!controller.signal.aborted) setRequest({ kind: "failed", error: error instanceof Error ? error.message : "Could not update the Codex connection. Try again." }); }
    finally { actionController.current = null; }
  };
  const login = data?.login;
  const deviceLogin = login?.status === "pending" ? login : null;
  const code = deviceLogin?.userCode;
  const copied = clipboard?.code === code && clipboard?.kind === "copied";
  const copyFailed = clipboard?.code === code && clipboard?.kind === "failed";
  const copy = async () => {
    if (!code) return;
    try { await navigator.clipboard.writeText(code); setClipboard({ code, kind: "copied" }); }
    catch { setClipboard({ code, kind: "failed" }); }
  };

  const available = data?.credentialStatus === "available";
  const verificationUri = trustedVerificationUri(deviceLogin?.verificationUri);
  const seconds = deviceLogin?.expiresAt ? Math.max(0, Math.ceil((deviceLogin.expiresAt - now) / 1000)) : null;
  const expired = login?.status === "expired" || Boolean(pending && seconds === 0);
  const waiting = pending && !expired;
  const statusLabel = available ? "Credentials saved" : data?.credentialStatus === "invalid" ? "Sign-in needed" : "Not connected";

  return <AdminPage icon={IconKey} title="Codex connection" refresh={() => setRevision(value => value + 1)} busy={busy}>
    {error && <div className="failure" role="alert">{error}<Button variant="secondary" size="sm" onClick={() => setRevision(value => value + 1)}>Retry</Button></div>}
    {!data ? !error && <p className="loading inline-loading" role="status"><IconLoader2 aria-hidden="true" className="activity-spinner" size={16} /> Checking Codex credentials…</p> : <>
      <LayerCard className="chat-settings-card">
        <section className="chat-setting connection-status" aria-label="Current Codex connection"><IconKey size={18} aria-hidden="true" /><div className="chat-setting-copy"><h2 className="chat-setting-label">ChatGPT account</h2></div><Badge className="settings-badge" variant={available ? "success" : data.credentialStatus === "invalid" ? "warning" : "neutral"} appearance="dot">{statusLabel}</Badge></section>
        {available && login?.status === "success" && <div className="chat-setting connection-success" role="status"><IconChecks aria-hidden="true" size={19} /><div><strong>Codex is ready</strong></div></div>}
        {waiting ? <section className="chat-setting device-login" aria-labelledby="device-heading">
          <div className="device-heading"><span className="device-waiting"><IconLoader2 className="activity-spinner" size={16} aria-hidden="true" /> Waiting for approval</span><Button variant="ghost" size="sm" onClick={() => void changeLogin("DELETE")} disabled={busy}><IconX size={16} aria-hidden="true" /> Cancel</Button></div>
          <h2 id="device-heading">Approve your Codex sign-in</h2><p>Open the OpenAI sign-in page and enter this one-time code.</p>
          {code && verificationUri ? <>
            <div className="device-code"><span className="chat-muted">One-time code</span><div><code aria-label="One-time sign-in code" tabIndex={0}>{code}</code><Button variant="ghost" shape="square" aria-label={copied ? "Code copied" : "Copy sign-in code"} onClick={() => void copy()}>{copied ? <IconCheck size={16} aria-hidden="true" /> : <IconCopy size={16} aria-hidden="true" />}</Button></div><span className="code-copy-feedback" role="status">{copyFailed ? "Select the code and copy it manually." : (copied ? "Copied to clipboard" : "Only enter this code on the OpenAI sign-in page.")}</span></div>
            <div className="device-actions"><LinkButton variant="primary" href={verificationUri} target="_blank" rel="noopener noreferrer">Continue to OpenAI <IconArrowUpRight size={16} aria-hidden="true" /></LinkButton><span className="device-expiry">{seconds !== null ? `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : "Keep this page open or return after approval."}</span></div>
          </> : <p className="inline-loading" role="status"><IconLoader2 aria-hidden="true" className="activity-spinner" size={16} /> Preparing your sign-in code…</p>}
        </section> : <section className="chat-setting connection-action" aria-label={available ? "Sign in again" : "Connect your account"}>
          {(expired || login?.status === "error" || login?.status === "cancelled") && <div className={login?.status === "cancelled" ? "connection-note" : "failure"} role="status"><IconAlertCircle aria-hidden="true" size={17} /><p>{expired ? "This sign-in code expired. Start again to get a new code." : login?.status === "cancelled" ? "Sign-in cancelled. You can start again whenever you are ready." : (login?.status === "error" && login.error) || "Codex sign-in did not finish. Try again."}</p></div>}
          <div><p>{available ? "Refresh your access or switch to another ChatGPT account." : "Get a one-time code, then approve access with OpenAI."}</p></div>
          <Button variant="primary" onClick={() => void changeLogin("POST")} loading={busy}>
            {busy ? "Starting sign-in…" : available ? "Sign in again" : "Connect Codex"}<IconArrowUpRight size={16} aria-hidden="true" />
          </Button>
        </section>}
      </LayerCard>
      <aside className="connection-help"><IconShieldCheck size={18} aria-hidden="true" /><div><h3>Before you sign in</h3><p>Enable device code login in your ChatGPT security settings.</p><a href="https://chatgpt.com/#settings/Security" target="_blank" rel="noopener noreferrer">Open ChatGPT settings <IconArrowUpRight aria-hidden="true" size={13} /></a></div></aside>
    </>}
  </AdminPage>;
}

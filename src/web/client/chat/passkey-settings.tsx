import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { SkeletonLine } from "@cloudflare/kumo/components/loader";
import { IconAlertCircle, IconFingerprint, IconPencil, IconPlus, IconRefresh, IconTrash } from "@tabler/icons-react";
import type { ChatPasskey, ChatPasskeys } from "../../chat-types.js";
import { localeFor, useUiLanguage } from "../i18n.js";
import { createPasskey, PasskeyError, passkeySupport, syncAcceptedPasskeys, type PasskeyApi, type PasskeySupport } from "../passkeys.js";
import type { RequestState } from "../request-state.js";
import { ChatApiError, describeError } from "./api.js";
import { useChatStrings, type ChatStrings } from "./strings.js";

const MAX_NAME = 64;
type ListState = { kind: "loading" } | { kind: "failed"; error: unknown } | { kind: "ready"; value: ChatPasskeys };
type Adding = { kind: "idle" } | { kind: "adding" } | { kind: "failed"; error: unknown };

const label = (passkey: ChatPasskey, t: ChatStrings) => passkey.name || passkey.provider || t.passkey;
const accepted = (value: ChatPasskeys) => syncAcceptedPasskeys(value.rpId, value.userId, value.passkeys.map(passkey => passkey.id));

function addFailure(error: unknown, t: ChatStrings, language: ReturnType<typeof useUiLanguage>) {
  if (!(error instanceof PasskeyError)) return describeError(error, t.passkeyNotSaved, language);
  return error.reason === "exists" ? t.passkeyExists : error.reason === "wrong-site" ? t.passkeyWrongSite : t.passkeyNotSaved;
}

/**
 * Settings → Sign-in: every passkey on the account, with add, rename and remove. The admin dashboard
 * reuses it. A new `revision` reloads the list after a passkey was added elsewhere on the page.
 */
export function PasskeySettings({ api, onAdded, revision: outside = 0 }: { api: PasskeyApi; onAdded: () => void; revision?: number }) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const [list, setList] = useState<ListState>({ kind: "loading" });
  const [support, setSupport] = useState<PasskeySupport | null>(null);
  const [adding, setAdding] = useState<Adding>({ kind: "idle" });
  const [announcement, setAnnouncement] = useState("");
  const [renaming, setRenaming] = useState<ChatPasskey | null>(null);
  const [removing, setRemoving] = useState<ChatPasskey | null>(null);
  const [revision, setRevision] = useState(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const dates = useMemo(() => new Intl.DateTimeFormat(localeFor(language), { dateStyle: "medium" }), [language]);

  useEffect(() => { void passkeySupport().then(value => { if (mounted.current) setSupport(value); }); }, []);
  useEffect(() => {
    const controller = new AbortController();
    setList(current => current.kind === "ready" ? current : { kind: "loading" });
    api.list(controller.signal).then(value => {
      setList({ kind: "ready", value });
      // Password managers drop passkeys this account no longer accepts.
      accepted(value);
    }, error => { if (!controller.signal.aborted) setList({ kind: "failed", error: error ?? new Error() }); });
    return () => controller.abort();
  }, [api, revision, outside]);

  const update = (value: ChatPasskeys) => { if (mounted.current) setList({ kind: "ready", value }); };
  const add = async () => {
    if (adding.kind === "adding") return;
    setAdding({ kind: "adding" });
    setAnnouncement("");
    try {
      const value = await createPasskey({ options: api.options, save: api.save });
      update(value);
      onAdded();
      if (mounted.current) { setAdding({ kind: "idle" }); setAnnouncement(t.passkeyAddedNotice); }
    } catch (error) {
      if (!mounted.current) return;
      setAdding(error instanceof PasskeyError && error.reason === "cancelled" ? { kind: "idle" } : { kind: "failed", error });
    }
  };

  const value = list.kind === "ready" ? list.value : null;
  const full = value !== null && value.passkeys.length >= value.limit;
  return <section className="chat-settings-section" aria-labelledby="settings-sign-in">
    <h2 id="settings-sign-in">{t.signInSection}</h2>
    <LayerCard className="chat-settings-card">
      <div className="chat-setting">
        <div className="chat-setting-copy"><span className="chat-setting-label" id="setting-passkeys">{t.passkeys}</span>
          <p className="chat-muted">{support?.any === false ? t.passkeysUnsupported : full ? t.passkeyLimit(value.limit) : t.passkeysDescription}</p></div>
        {support?.any && value && <Button variant="secondary" icon={<IconPlus size={16} aria-hidden="true" />} loading={adding.kind === "adding"}
          disabled={full} onClick={() => void add()}>{t.addPasskey}</Button>}
      </div>
      {adding.kind === "failed" && <div className="chat-setting"><p className="chat-error-text" role="alert">{addFailure(adding.error, t, language)}</p></div>}
      {list.kind === "loading" && <div className="chat-setting" aria-busy="true"><SkeletonLine minWidth={30} maxWidth={55} /></div>}
      {/* A website without a domain name cannot use passkeys at all; that is a fact, not a failure. */}
      {list.kind === "failed" && list.error instanceof ChatApiError && list.error.status === 503
        && <div className="chat-setting"><p className="chat-muted">{t.passkeysUnavailable}</p></div>}
      {list.kind === "failed" && !(list.error instanceof ChatApiError && list.error.status === 503) && <div className="chat-setting">
        <Banner className="chat-passkey-banner" variant="error" icon={<IconAlertCircle aria-hidden="true" />}
          description={describeError(list.error, t.passkeysFailed, language)}
          action={<Button size="sm" icon={<IconRefresh size={16} aria-hidden="true" />} onClick={() => setRevision(v => v + 1)}>{t.tryAgain}</Button>} />
      </div>}
      {value && !value.passkeys.length && <div className="chat-setting"><p className="chat-muted">{t.noPasskeys}</p></div>}
      {value && value.passkeys.length > 0 && <ul className="chat-passkey-list" aria-labelledby="setting-passkeys">
        {value.passkeys.map(passkey => <li key={passkey.id} className="chat-setting chat-passkey">
          <span className="chat-passkey-icon" aria-hidden="true"><IconFingerprint size={18} /></span>
          <div className="chat-setting-copy">
            <span className="chat-setting-label">{label(passkey, t)}</span>
            <p className="chat-muted">
              {t.passkeyAdded(dates.format(passkey.createdAt))}, {passkey.lastUsedAt === null ? t.passkeyNeverUsed : t.passkeyUsed(dates.format(passkey.lastUsedAt))}
              {passkey.synced && <> · {t.passkeySynced}</>}
            </p>
          </div>
          <div className="chat-passkey-actions">
            <Button variant="ghost" shape="square" aria-label={t.renamePasskey(label(passkey, t))} onClick={() => setRenaming(passkey)}><IconPencil size={16} aria-hidden="true" /></Button>
            <Button variant="ghost" shape="square" aria-label={t.removePasskey(label(passkey, t))} onClick={() => setRemoving(passkey)}><IconTrash size={16} aria-hidden="true" /></Button>
          </div>
        </li>)}
      </ul>}
    </LayerCard>
    <span className="sr-only" role="status">{announcement}</span>
    <RenameDialog api={api} passkey={renaming} onClose={() => setRenaming(null)} onSaved={update} />
    <RemoveDialog api={api} passkey={removing} onClose={() => setRemoving(null)} onRemoved={next => {
      if (!next) { setRevision(v => v + 1); return; }
      update(next);
      accepted(next);
      if (mounted.current) setAnnouncement(t.passkeyRemovedNotice);
    }} />
  </section>;
}

function RenameDialog({ api, passkey, onClose, onSaved }: { api: PasskeyApi; passkey: ChatPasskey | null; onClose: () => void; onSaved: (value: ChatPasskeys) => void }) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const id = useId();
  const [name, setName] = useState("");
  const [request, setRequest] = useState<RequestState>({ kind: "idle" });
  const busy = request.kind === "pending";
  useEffect(() => { if (passkey) { setName(passkey.name || passkey.provider || ""); setRequest({ kind: "idle" }); } }, [passkey]);
  const save = async () => {
    if (!passkey || busy) return;
    setRequest({ kind: "pending" });
    try {
      onSaved(await api.rename(passkey.id, name.trim()));
      onClose();
    } catch (error) { setRequest({ kind: "failed", error: error ?? new Error() }); }
  };
  return <Dialog.Root open={passkey !== null} onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <Dialog size="lg" className="chat-dialog">
      <Dialog.Title>{t.renamePasskeyTitle}</Dialog.Title>
      <Dialog.Description>{t.renamePasskeyDescription}</Dialog.Description>
      <form className="chat-passkey-form" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
        <Input id={`${id}-name`} label={t.passkeyName} value={name} maxLength={MAX_NAME} autoComplete="off" placeholder={t.passkeyNamePlaceholder}
          onChange={event => setName(event.target.value)} />
        {request.kind === "failed" && <p className="chat-error-text" role="alert">{describeError(request.error, t.passkeyRenameFailed, language)}</p>}
        <div className="chat-dialog-actions">
          <Dialog.Close render={<Button type="button" variant="secondary" disabled={busy}>{t.cancel}</Button>} />
          <Button type="submit" variant="primary" loading={busy}>{t.save}</Button>
        </div>
      </form>
    </Dialog>
  </Dialog.Root>;
}

/** `onRemoved(null)` means another tab removed it first; the list should reload. */
function RemoveDialog({ api, passkey, onClose, onRemoved }: { api: PasskeyApi; passkey: ChatPasskey | null; onClose: () => void; onRemoved: (value: ChatPasskeys | null) => void }) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const [request, setRequest] = useState<RequestState>({ kind: "idle" });
  const busy = request.kind === "pending";
  useEffect(() => { if (passkey) setRequest({ kind: "idle" }); }, [passkey]);
  const remove = async () => {
    if (!passkey || busy) return;
    setRequest({ kind: "pending" });
    try {
      onRemoved(await api.remove(passkey.id));
      onClose();
    } catch (error) {
      // Another tab may have removed it already; reloading the list shows the current state.
      if (error instanceof ChatApiError && error.status === 404) { onRemoved(null); onClose(); return; }
      setRequest({ kind: "failed", error: error ?? new Error() });
    }
  };
  const name = passkey ? label(passkey, t) : "";
  return <Dialog.Root open={passkey !== null} onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <Dialog size="lg" className="chat-dialog">
      <Dialog.Title>{t.removePasskeyTitle}</Dialog.Title>
      <Dialog.Description>{t.removePasskeyDescription(name)}</Dialog.Description>
      {request.kind === "failed" && <p className="chat-error-text" role="alert">{describeError(request.error, t.passkeyRemoveFailed, language)}</p>}
      <div className="chat-dialog-actions">
        <Dialog.Close render={<Button variant="secondary" disabled={busy}>{t.cancel}</Button>} />
        <Button variant="destructive" icon={<IconTrash size={16} aria-hidden="true" />} loading={busy} onClick={() => void remove()}>{t.remove}</Button>
      </div>
    </Dialog>
  </Dialog.Root>;
}

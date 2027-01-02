import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Loader } from "@cloudflare/kumo/components/loader";
import { IconServer, IconCheck, IconChevronRight, IconSettings } from "@tabler/icons-react";
import type { Profile, ServerInfo, Snapshot } from "../../../minecraft/types.js";
import { useUiLanguage } from "../i18n.js";
import { chatJson } from "./api.js";
import { useMinecraftStrings } from "./minecraft-strings.js";
import { useChatStrings } from "./strings.js";
import { useTextures } from "./minecraft-inventory.js";
import { PlayerIcon } from "./toybox.js";
import "./minecraft-settings.css";

const en = {
  account: "Change account", server: "Change server", useAccount: "Use this account", useServer: "Use this server",
  disconnect: "Disconnect the bot and finish any current response before switching accounts or servers.",
  previous: "Your current account stays linked until you confirm the new one.",
  accountInfo: "Changing accounts closes open tasks and removes the schedule. Your conversation and files stay here.",
  serverInfo: "Switching closes open tasks, removes the schedule and disables in-game control. You can add an owner again in settings. Your chat and files stay here.",
  removeOwner: "This account is the owner. Choose a different owner after switching.",
  unlink: "Sign out of Minecraft?", unlinkInfo: "Remove the saved Microsoft login and schedule from this bot. Keep your server, conversation and files.",
};
const ru: typeof en = {
  account: "Сменить аккаунт", server: "Сменить сервер", useAccount: "Выбрать аккаунт", useServer: "Выбрать сервер",
  disconnect: "Чтобы сменить аккаунт или сервер, отключите бота и дождитесь конца ответа.",
  previous: "Текущий аккаунт останется привязанным, пока вы не подтвердите новый.",
  accountInfo: "При смене аккаунта открытые задачи закроются, а расписание удалится. Переписка и файлы сохранятся.",
  serverInfo: "Смена сервера закроет открытые задачи, удалит расписание и отключит управление из игры. Владельца можно снова указать в настройках. Переписка и файлы сохранятся.",
  removeOwner: "Этот аккаунт указан как владелец. После смены выберите другого владельца.",
  unlink: "Выйти из Minecraft?", unlinkInfo: "Бот удалит данные для входа в Microsoft и расписание. Сервер, переписка и файлы сохранятся.",
};
const uk: typeof en = {
  account: "Змінити акаунт", server: "Змінити сервер", useAccount: "Вибрати акаунт", useServer: "Вибрати сервер",
  disconnect: "Щоб змінити акаунт або сервер, відключіть бота й дочекайтеся завершення відповіді.",
  previous: "Поточний акаунт залишиться прив’язаним, доки ви не підтвердите новий.",
  accountInfo: "У разі зміни акаунта відкриті завдання закриються, а розклад буде видалено. Листування та файли збережуться.",
  serverInfo: "Зміна сервера закриє відкриті завдання, видалить розклад і вимкне керування з гри. Власника можна знову вказати в налаштуваннях. Листування та файли збережуться.",
  removeOwner: "Цей акаунт вказано як власника. Після зміни виберіть іншого власника.",
  unlink: "Вийти з Minecraft?", unlinkInfo: "Бот видалить дані для входу в Microsoft і розклад. Сервер, листування та файли збережуться.",
};
const useSettingsStrings = () => ({ en, ru, uk })[useUiLanguage()];

const endpoint = "/api/chat/toybox/minecraft";
const post = (data: object) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
type Preferences = { ownerName: string };
export type Preview = { key: string; server: ServerInfo; owner?: { name: string } };

function useOwnerCheck(value?: string, linked?: string) {
  const ownerName = value?.trim() ?? "";
  const [result, setResult] = useState<{ query: string; name?: string }>();
  const saved = !!linked && ownerName === linked;
  const valid = /^[a-zA-Z0-9_]{1,16}$/.test(ownerName);
  useEffect(() => {
    if (saved || !valid) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const { name } = await chatJson<{ name: string }>(endpoint,
          { ...post({ action: "check-owner", ownerName }), signal: controller.signal });
        if (!controller.signal.aborted) setResult({ query: ownerName, name });
      } catch {
        if (!controller.signal.aborted) setResult({ query: ownerName });
      }
    }, 450);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [ownerName, saved, valid]);
  if (!ownerName) return { ok: true };
  if (saved) return { ok: true, name: linked };
  if (!valid) return { ok: false };
  if (result?.query !== ownerName) return { ok: false, checking: true };
  return { ok: !!result.name, name: result.name };
}

function OwnerSettings({ value, onChange, check }: {
  value: Preferences; onChange: (value: Preferences) => void; check: ReturnType<typeof useOwnerCheck>;
}) {
  const t = useMinecraftStrings();
  return <div className="mc-preferences">
    <label>{t.owner}<input type="text" placeholder={t.optional} spellCheck={false} autoCapitalize="none" autoComplete="off"
      maxLength={64} value={value.ownerName} aria-describedby="mc-owner-hint mc-owner-check"
      aria-invalid={!check.ok && !check.checking} onChange={event => onChange({ ownerName: event.target.value })} /></label>
    <div id="mc-owner-check" role="status" className="mc-owner-review">
      {check.checking ? <><Loader size={14} />{t.checking}</> : check.name ? <><IconCheck size={15} />{check.name}</> :
        !check.ok ? <span className="chat-error-text">{t.invalidOwner}</span> : null}
    </div>
    <p id="mc-owner-hint">{t.ownerHelp}</p>
  </div>;
}
export type Action = (action: string, data?: object) => void;
function Identity({ profile, signOut, pending }: { profile: Profile; signOut?: () => void; pending?: boolean }) {
  const t = useMinecraftStrings();
  return <div className="mc-identity">
    <PlayerIcon png={profile.head} /><strong>{profile.name}</strong><IconCheck size={16} />
    {signOut && <Button variant="ghost" size="sm" disabled={pending} onClick={signOut}>{t.unlink}</Button>}
  </div>;
}
function ServerIcon({ png }: { png?: string }) {
  const fallback = useTextures("server", png ? undefined : "vanilla");
  const icon = png || fallback.unknown_server;
  return icon ? <PlayerIcon png={icon} /> : <IconServer className="mc-icon" aria-hidden="true" />;
}
function ServerCard({ server }: { server: ServerInfo }) {
  const t = useMinecraftStrings();
  return <article className="mc-server">
    <ServerIcon png={server.icon} /><div><strong>{server.address}</strong>
    <p>{server.motd || server.version}</p>
    <small>{server.version}{server.online !== undefined && " · " + server.online + "/" + (server.max ?? "–") + " " + t.players}</small></div>
  </article>;
}
function ServerAddress({ value, change }: { value: string; change: (next: string) => void }) {
  const t = useMinecraftStrings();
  return <>
    <label>{t.address}<input type="text" autoFocus required placeholder="play.example.com" spellCheck={false} autoCapitalize="none" maxLength={260}
      value={value} onChange={event => change(event.target.value)} /></label>
    <p>{t.version}</p>
  </>;
}
function SignIn({ snap, pending, start }: { snap: Snapshot; pending: boolean; start: () => void }) {
  const t = useMinecraftStrings();
  return snap.link ? <>
    <p>{t.code}</p><code>{snap.link.code}</code>
    <a className="mc-primary" href={snap.link.url} target="_blank" rel="noreferrer">{t.open} ↗</a>
  </> : <>
    <p>{t.afkfleet}</p>
    <button className="mc-primary" type="button" disabled={pending} onClick={start}>
      {pending ? <Loader size={16} /> : <span className="mc-microsoft" aria-hidden="true" />}{t.signin}
    </button>
  </>;
}
const compatible = (server: ServerInfo) => [778, 779].includes(server.protocol);

export function Setup({ snap, preview, pending, change, action }: {
  snap: Snapshot; preview?: Preview; pending: boolean; change: () => void; action: Action;
}) {
  const t = useMinecraftStrings(), copy = useSettingsStrings(), common = useChatStrings();
  const [address, setAddress] = useState("");
  const [prefs, setPrefs] = useState<Preferences>({ ownerName: "" });
  const check = useOwnerCheck(prefs.ownerName);
  const step = !snap.profile ? 0 : preview ? 2 : 1;
  const replacement = snap.replacement;
  return <div className="mc-setup" data-step={step}><section>
    <div className="mc-hero"><PlayerIcon png={snap.profile?.head ?? replacement?.profile.head} /><span>Java Edition</span></div>
    <ol>{[t.account, t.server, t.confirm].map((title, i) => <li key={title} data-active={i <= step} aria-current={step === i ? "step" : undefined}>
      <span>{step > i ? <IconCheck size={14} /> : i + 1}</span>{title}</li>)}</ol>
    <h2>{replacement ? copy.account : [t.title, t.choose, t.review][step]}</h2>
    {!snap.configured ? <p>{t.disabled}</p> : !snap.profile ? <>
      {replacement ? <>
        <Identity profile={replacement.profile} />
        <p>{copy.accountInfo}</p>
        <button type="button" className="mc-primary" disabled={pending} onClick={() => action("replace-account", { key: replacement.key })}>{copy.useAccount}</button>
      </> : <>
        {!snap.link && <p>{t.intro}</p>}
        <SignIn snap={snap} pending={pending} start={() => action("login")} />
      </>}
      {(snap.link || replacement) && <Button variant="ghost" disabled={pending} onClick={() => action("cancel")}>{common.cancel}</Button>}
    </> : <>
      <Identity profile={snap.profile} pending={pending} signOut={preview ? undefined : () => action("unlink")} />
      {preview ? <>
        <ServerCard server={preview.server} />
        {preview.owner && <div className="mc-owner-review"><IconCheck size={15} /> {t.owner} · <strong>{preview.owner.name}</strong></div>}
        <p>{compatible(preview.server) ? t.private + " " + t.idlePolicy : t.version}</p>
        <button type="button" className="mc-primary" disabled={!compatible(preview.server) || pending} onClick={() => action("confirm", { key: preview.key })}>{t.create}</button>
        <Button variant="ghost" onClick={change} disabled={pending}>{t.change}</Button>
      </> : <form onSubmit={e => { e.preventDefault(); if (check.ok) action("preview", { address: address.trim(), ...prefs }); }}>
        <ServerAddress value={address} change={setAddress} />
        <OwnerSettings value={prefs} onChange={setPrefs} check={check} />
        <button className="mc-primary" type="submit" disabled={pending || !address.trim() || !check.ok}>{pending && <Loader size={16} />}{t.check}</button>
      </form>}
    </>}
  </section></div>;
}

type Panel = "overview" | "account" | "server" | "signout";
export function MinecraftSettings({ snap, pending, onSnapshot }: {
  snap: Snapshot; pending: boolean; onSnapshot: (value: Snapshot) => void;
}) {
  const t = useMinecraftStrings(), copy = useSettingsStrings(), common = useChatStrings();
  const [panel, setPanel] = useState<Panel>();
  const [address, setAddress] = useState("");
  const [preview, setPreview] = useState<Preview>();
  const [prefs, setPrefs] = useState<Preferences>({ ownerName: "" });
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const owner = snap.board?.owner?.name ?? "";
  const [trustWhispers, setTrustWhispers] = useState(false);
  const sameOwner = prefs.ownerName.trim() === owner;
  const ownerCheck = useOwnerCheck(panel === "overview" ? prefs.ownerName : undefined, owner);
  const locked = snap.board?.player !== "offline" || !!snap.busy;
  const disabled = pending || saving;
  const replacement = snap.replacement;
  const request = async (action: string, data?: object) => {
    if (sending.current) return;
    sending.current = true;
    setSaving(true);
    setError(undefined);
    try {
      const value = await chatJson<Snapshot | Preview>(endpoint, post({ action, ...data }));
      if ("key" in value) setPreview(value);
      else {
        onSnapshot(value);
        if (action !== "replace-login") setPanel(undefined);
      }
    } catch (e) { setError(e instanceof Error ? e.message : t.failed); }
    finally { sending.current = false; setSaving(false); }
  };
  const close = () => {
    if (sending.current) return;
    if ((panel === "account" && (snap.link || replacement || snap.issue)) || (panel === "server" && preview))
      void request("cancel");
    else setPanel(undefined);
  };
  const show = (next: Panel) => {
    setPanel(next);
    setError(undefined);
    setPrefs({ ownerName: owner });
    setTrustWhispers(!!snap.board?.trustServerWhispers);
    setAddress(snap.server?.address ?? "");
    setPreview(undefined);
  };
  const title = panel === "account" ? copy.account : panel === "server" ? copy.server : panel === "signout" ? copy.unlink : t.settings;
  const issue = error ?? (panel === "account" ? snap.issue : undefined);
  const cancel = <Button type="button" variant="secondary" disabled={saving} onClick={close}>{common.cancel}</Button>;
  return <>
    <Button variant="ghost" size="sm" aria-label={t.settings} title={t.settings} aria-haspopup="dialog"
      onClick={() => show(snap.link || snap.replacement ? "account" : "overview")}>
      <IconSettings size={17} />
    </Button>
    <Dialog.Root open={!!panel} onOpenChange={open => { if (!open) close(); }}>
      <Dialog className="chat-dialog mc-settings-dialog">
        <Dialog.Title>{title}</Dialog.Title>
        {panel === "overview" && <>
          <div className="mc-targets">
            {(["account", "server"] as const).map(kind => <button key={kind} type="button"
              aria-label={copy[kind]} title={copy[kind]} disabled={disabled || locked} onClick={() => show(kind)}>
              {kind === "account" ? <PlayerIcon png={snap.profile?.head} /> : <ServerIcon png={snap.server?.icon} />}
              <span><small>{t[kind]}</small><strong>{kind === "account" ? snap.profile?.name : snap.server?.address}</strong></span>
              <IconChevronRight size={17} />
            </button>)}
          </div>
          <form onSubmit={event => { event.preventDefault(); if (!disabled && ownerCheck.ok) void request("settings", sameOwner ? { ...prefs, server: snap.server?.address, trustServerWhispers: trustWhispers } : prefs); }}>
            <OwnerSettings value={prefs} onChange={setPrefs} check={ownerCheck} />
            {owner && sameOwner && <div className="mc-preferences">
              <label className="mc-whisper-trust">
                <input type="checkbox" checked={trustWhispers} aria-describedby="mc-trust-warning" disabled={disabled}
                  onChange={event => setTrustWhispers(event.target.checked)} />
                {t.trustWhispers}
              </label>
              <p id="mc-trust-warning">{t.trustWarning}</p>
            </div>}
            <div className="chat-dialog-actions">
              {cancel}
              <Button type="submit" variant="primary" disabled={disabled || !ownerCheck.ok || (sameOwner && trustWhispers === !!snap.board?.trustServerWhispers)}>{common.save}</Button>
            </div>
          </form>
        </>}
        {panel === "server" && (preview ? <>
          <ServerCard server={preview.server} />
          <p>{compatible(preview.server) ? copy.serverInfo : t.version}</p>
          <div className="chat-dialog-actions">
            <Button variant="ghost" disabled={saving} onClick={() => { setPreview(undefined); setError(undefined); }}>{t.change}</Button>
            {cancel}
            <Button variant="primary" disabled={disabled || locked || !compatible(preview.server)}
              onClick={() => void request("replace-server", { key: preview.key })}>{copy.useServer}</Button>
          </div>
        </> : <form onSubmit={event => {
          event.preventDefault();
          if (!disabled && !locked) void request("preview-server", { address: address.trim() });
        }}>
          <div className="mc-preferences"><ServerAddress value={address} change={setAddress} /></div>
          <div className="chat-dialog-actions">
            {cancel}
            <Button type="submit" variant="primary" disabled={disabled || locked || !address.trim() || address.trim().toLowerCase() === snap.server?.address.toLowerCase()}>
              {saving && <Loader size={14} />}{t.check}
            </Button>
          </div>
        </form>)}
        {panel === "account" && <>
          {replacement ? <>
            <Identity profile={replacement.profile} />
            {replacement.profile.uuid !== snap.profile?.uuid && <p>{copy.accountInfo}</p>}
            {replacement.profile.uuid === snap.board?.owner?.uuid && <p>{copy.removeOwner}</p>}
          </> : <>
            {!snap.link && <p>{copy.previous}</p>}
            <SignIn snap={snap} pending={disabled || locked} start={() => void request("replace-login")} />
          </>}
          <div className="chat-dialog-actions">
            {!replacement && !snap.link && <Button type="button" variant="ghost" disabled={disabled || locked} onClick={() => show("signout")}>{t.unlink}</Button>}
            {cancel}
            {replacement && <Button variant="primary" disabled={disabled || locked} onClick={() => void request("replace-account", { key: replacement.key })}>
              {copy.useAccount}
            </Button>}
          </div>
        </>}
        {panel === "signout" && <>
          <p>{copy.unlinkInfo}</p>
          <div className="chat-dialog-actions">
            {cancel}
            <Button disabled={disabled || locked} onClick={() => void request("unlink")}>{t.unlink}</Button>
          </div>
        </>}
        {locked && <p>{copy.disconnect}</p>}
        {issue && <p role="alert" className="chat-error-text">{issue}</p>}
      </Dialog>
    </Dialog.Root>
  </>;
}

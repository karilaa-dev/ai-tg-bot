import { deviceErrors } from "../../../devices/errors.js";
import { clientUpdateRequired, minimumClientVersion } from "../../device-versions.js";
import { ComputerIcon } from "./computer-icon.js";
import { useEffect, useReducer, useRef, useState, type ComponentProps } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { IconAlertTriangle, IconChevronDown, IconCloud, IconFolder, IconFolderPlus, IconLock, IconPlus, IconShieldCheck } from "@tabler/icons-react";
import { fullAccessDelaySeconds, type ClientDevice, type DeviceTarget, type DeviceWorkspace } from "../../device-types.js";
import { useUiLanguage } from "../i18n.js";
import { chatApi, chatUserId, describeError } from "./api.js";
import { Composer } from "./composer.js";
import { linuxCommands, SetupCode } from "./computer-command.js";
import { useComputerStrings } from "./computer-strings.js";
import { useChatStrings } from "./strings.js";
import { useWorkspaceStrings } from "./workspace-strings.js";

const platforms = { windows: "Windows", macos: "macOS", linux: "Linux" };
export type ComputerChoice = { device: ClientDevice; target: DeviceTarget; expiresAt?: number };
type PickerProps = { choice?: ComputerChoice; onChange: (choice?: ComputerChoice) => void };
type Grant = Awaited<ReturnType<typeof chatApi.fullAccess>>;

function validFolder(folder: string, platform: ClientDevice["platform"]) {
  if (!folder) return true;
  const path = platform === "windows" ? folder.replaceAll("\\", "/") : folder;
  const root = platform === "windows" ? /^[A-Za-z]:\// : /^\//;
  if (/[\x00-\x1f\x7f]/.test(path) || (platform === "windows" && (/[<>:"|?*]/.test(path.slice(2)) || /[. ](\/|$)/.test(path)))) return false;
  return root.test(path) && !path.split("/").includes("..")
    && path.replace(root, "").split("/").some(segment => segment && segment !== ".");
}

/** Refresh while choosing a computer, drafting on one, or managing connected computers. */
export function useComputers(enabled: boolean, intervalMs = 6_000) {
  const [devices, setDevices] = useState<ClientDevice[]>();
  const [failure, setFailure] = useState<unknown>();
  const [revision, refresh] = useReducer(n => n + 1, 0);
  const [checked, setChecked] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const resume = () => { if (!document.hidden) refresh(); };
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [enabled]);
  useEffect(() => {
    if (!enabled) {
      setDevices(undefined);
      setFailure(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await chatApi.devices(AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
        if (signal.aborted) return;
        setDevices(result.devices);
        setFailure(undefined);
      } catch (error) {
        if (!signal.aborted) setFailure(error);
      }
      if (signal.aborted) return;
      setChecked(revision);
      timer = setTimeout(poll, intervalMs);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, intervalMs, revision]);
  return { devices, failure, setDevices, refresh, refreshing: checked !== revision };
}

/** Device changes always start in Auto. A grant belongs only to the reviewed draft. */
export function NewChatComposer({ choice, onChange, onOpenComputers, ...composer }: PickerProps &
  Pick<ComponentProps<typeof Composer>, "draft" | "onDraftChange" | "onSubmit" | "maxFileBytes" | "disabled"> &
  { onOpenComputers: () => void }) {
  const { device: t, askAnything } = useChatStrings();
  const copy = useWorkspaceStrings();
  const language = useUiLanguage();
  const [menu, setMenu] = useState(false);
  const [accessMenu, setAccessMenu] = useState(false);
  const [reviewing, setReviewing] = useState<string>();
  const [accessDialog, setAccessDialog] = useState({ open: false, confirm: false });
  const accessButton = useRef<HTMLButtonElement>(null);
  const { connectionError } = useComputerStrings();
  const { devices, failure, refresh, refreshing } = useComputers(menu || !!choice,
    accessMenu || reviewing || accessDialog.open ? 2_000 : 6_000);
  const current = choice && devices?.find(item => item.id === choice.device.id);
  const selected = current ?? choice?.device;
  const outdated = current?.online && current.verified && clientUpdateRequired(current.clientVersion);
  const online = !!current?.online && !!current.verified && !outdated && failure == null;
  const canFull = online && !!current?.fullEnabled;
  const canAuto = online && !!current?.autoEnabled;
  const full = choice?.target.mode === "full";
  const blocked = !!choice && !(full ? canFull : canAuto);
  const needsConfirmation = () => full && (!choice.target.confirmation || Date.now() >= (choice.expiresAt ?? 0)
    || choice.device.connectionId !== current?.connectionId);
  const disabled = !!composer.disabled || !!reviewing;
  const error = failure != null ? describeError(failure, t.failed, language)
    : !devices ? t.loading : !current?.online ? copy.offline : !current.verified ? connectionError
      : outdated ? deviceErrors.outdated[language] : full ? copy.fullDisabled : t.autoDisabled;

  // Recheck on the click itself. A previous poll can still be in flight while
  // the owner toggles access in the desktop app.
  const reviewAccess = () => {
    if (!selected) return;
    setReviewing(selected.id);
    refresh();
  };
  const closeAccess = () => {
    setReviewing(undefined);
    // Keep the warning intact through the dialog's exit animation.
    setAccessDialog(previous => ({ ...previous, open: false }));
  };
  useEffect(() => {
    if (reviewing && !refreshing) {
      setReviewing(undefined);
      if (reviewing === current?.id && online) setAccessDialog({ open: true, confirm: canFull });
    }
    if (!accessDialog.open) return;
    if (!online) setAccessDialog(previous => ({ ...previous, open: false }));
    else if (!canFull && accessDialog.confirm) setAccessDialog({ open: true, confirm: false });
  }, [online, canFull, current?.id, reviewing, refreshing, accessDialog]);

  const choose = (device: ClientDevice) => {
    if (device.id !== selected?.id) onChange({ device, target: { deviceId: device.id, mode: "auto" } });
  };
  const changeFolder = (folder?: string) => {
    if (!choice || folder === choice.target.folder) return;
    onChange({ device: choice.device, target: { deviceId: choice.target.deviceId, mode: choice.target.mode, folder } });
  };
  const chooseMode = (grant?: Grant) => {
    if (!current || (grant ? !canFull : !canAuto)) return;
    onChange({ device: current, expiresAt: grant?.expiresAt, target: {
      deviceId: current.id, folder: choice?.target.folder, mode: grant ? "full" : "auto", confirmation: grant?.confirmation,
    } });
    closeAccess();
  };

  return <>
    <Composer {...composer} autoFocus placeholder={askAnything} sendDisabled={blocked || !!reviewing}
      onSubmit={draft => {
        if (blocked || reviewing) return;
        if (needsConfirmation()) reviewAccess();
        else composer.onSubmit(draft);
      }}
      accessControl={selected && <DropdownMenu open={accessMenu} onOpenChange={setAccessMenu}>
        <DropdownMenu.Trigger disabled={disabled} render={<Button type="button" variant="ghost" ref={accessButton} loading={!!reviewing}
          className="chat-access-choice" data-access={full ? "full" : "auto"} aria-label={`${copy.access} · ${full ? t.full : t.auto}`}>
          {full ? <IconAlertTriangle size={17} aria-hidden="true" /> : <IconShieldCheck size={17} aria-hidden="true" />}
          <span>{full ? t.full : t.auto}</span>
          <IconChevronDown size={14} aria-hidden="true" />
        </Button>} />
        <DropdownMenu.Content side="top" align="start" sideOffset={8} className="chat-commands chat-workspace-menu chat-access-menu">
          <DropdownMenu.Item icon={<IconShieldCheck size={17} aria-hidden="true" />} selected={!full} aria-current={!full || undefined}
            disabled={!canAuto} onClick={() => chooseMode()}>
            <span className="chat-workspace-option">{t.auto}<span className="chat-muted">{copy.autoHint}</span></span>
          </DropdownMenu.Item>
          <DropdownMenu.Item icon={<IconAlertTriangle size={17} aria-hidden="true" />} selected={full} aria-current={full || undefined}
            data-access="full" aria-haspopup="dialog" disabled={!online}
            aria-description={online && !canFull ? copy.fullDisabled : undefined} onClick={() => {
              if (!canFull || !full || needsConfirmation()) reviewAccess();
            }}>
            <span className="chat-workspace-option">{t.full}<span className="chat-muted">{copy.fullHint}</span></span>
            {online && !canFull && <IconLock size={16} className="chat-muted" aria-hidden="true" />}
          </DropdownMenu.Item>
          {!online && <p role="status" className="chat-muted">{error}</p>}
        </DropdownMenu.Content>
      </DropdownMenu>} />
    <div className="chat-workspace-controls">
      <DropdownMenu open={menu} onOpenChange={setMenu}>
        <DropdownMenu.Trigger disabled={disabled} render={<Button variant="ghost" className="chat-workspace-choice"
          aria-label={`${t.choose} · ${selected?.name ?? t.cloud}`} title={selected?.name ?? t.choose}>
          {selected ? <ComputerIcon size={16} device={selected} /> : <IconCloud size={16} aria-hidden="true" />}
          <bdi>{selected?.name ?? t.cloud}</bdi>
          <IconChevronDown size={14} aria-hidden="true" />
        </Button>} />
        <DropdownMenu.Content className="chat-commands chat-workspace-menu chat-computer-menu" align="start" sideOffset={5}>
          {devices?.length === 0 && <>
            <DropdownMenu.Item icon={<IconPlus size={17} aria-hidden="true" />} onClick={onOpenComputers}>{t.add}</DropdownMenu.Item>
            <DropdownMenu.Separator />
          </>}
          <DropdownMenu.Item className="chat-cloud-option" icon={<IconCloud size={17} aria-hidden="true" />} selected={!choice} aria-current={!choice || undefined}
            aria-description={t.cloudHint} onClick={() => onChange(undefined)}>
            <span className="chat-workspace-option">{t.cloud}</span>
          </DropdownMenu.Item>
          {!!devices?.length && <DropdownMenu.Separator />}
          {devices?.map(device => {
            const active = device.id === selected?.id;
            const invalid = failure != null || (device.online && !device.verified);
            const needsUpdate = device.online && !invalid && clientUpdateRequired(device.clientVersion);
            const status = invalid ? connectionError : needsUpdate ? deviceErrors.outdated[language] : device.online ? t.online : t.offline;
            const software = device.clientVersion ? `AI KaRiLaA ${device.clientVersion}` : undefined;
            return <DropdownMenu.Item key={device.id} icon={<ComputerIcon device={device} size={17} />}
              title={needsUpdate ? status : software} aria-description={needsUpdate ? status : software}
              disabled={!device.online || invalid || needsUpdate} selected={active} aria-current={active || undefined}
              onClick={() => choose(device)}>
              <span className="chat-workspace-name">
                <bdi title={device.name}>{device.name}</bdi>
                {needsUpdate ? <span className="chat-muted" aria-hidden="true">≥{minimumClientVersion}</span>
                  : <span className="chat-workspace-status" title={status} data-online={device.online && !invalid} data-error={invalid || undefined} />}
                <span className="sr-only">{status}</span>
              </span>
            </DropdownMenu.Item>;
          })}
          {!devices && failure == null && <p role="status" className="chat-muted">{t.loading}</p>}
          {failure != null && <p role="alert" className="chat-error-text">{error}</p>}
        </DropdownMenu.Content>
      </DropdownMenu>
      {selected && <FolderPicker key={selected.id} device={selected} folder={choice?.target.folder} onChange={changeFolder} disabled={disabled} />}
    </div>
    {blocked && <p className="chat-workspace-note" role="status">{error}</p>}
    {!blocked && !accessDialog.open && needsConfirmation() && <p role="status" className="chat-workspace-note">{t.expired}</p>}
    <Dialog.Root open={accessDialog.open} onOpenChange={open => { if (!open) closeAccess(); }}>
      <Dialog className="chat-dialog chat-device-dialog" size="lg" finalFocus={accessButton}>
        {selected && (accessDialog.confirm ?
          <FullAccess key={selected.connectionId ?? selected.id} active={accessDialog.open && canFull} device={selected} folder={choice?.target.folder ?? ""}
            onCancel={closeAccess} onAccept={chooseMode} onFailure={refresh} />
          : <AccessInstructions device={selected} enabled={canFull} onReview={reviewAccess} />)}
      </Dialog>
    </Dialog.Root>
  </>;
}

function AccessInstructions({ device, enabled, onReview }: { device: ClientDevice; enabled: boolean; onReview: () => void }) {
  const copy = useWorkspaceStrings();
  const { dismiss } = useChatStrings();
  const Icon = enabled ? IconShieldCheck : IconLock;
  return <>
    <Dialog.Title className="chat-permission-title"><Icon size={20} aria-hidden="true" />
      {enabled ? copy.fullEnabled : copy.fullDisabled}
    </Dialog.Title>
    {!enabled && <>
      <Dialog.Description>{copy[device.platform]}</Dialog.Description>
      {device.platform === "linux" && <SetupCode text={linuxCommands.access} />}
    </>}
    <div className="chat-dialog-actions">
      <Dialog.Close render={<Button variant="secondary">{dismiss}</Button>} />
      {enabled && <Button variant="primary" onClick={onReview}>{copy.review}</Button>}
    </div>
  </>;
}

type FolderProps = { device: ClientDevice; folder?: string; onChange: (folder?: string) => void };

function FolderPicker({ device, folder, onChange, disabled }: FolderProps & { disabled: boolean }) {
  const copy = useWorkspaceStrings();
  const trigger = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const name = folder?.split(device.platform === "windows" ? /[\\/]/ : /\//).filter(Boolean).at(-1);
  return <>
    <DropdownMenu>
      <DropdownMenu.Trigger disabled={disabled} render={<Button ref={trigger} variant="ghost" className="chat-workspace-choice"
        aria-label={`${copy.folder} · ${folder ?? copy.defaultFolder}`} title={folder ?? copy.defaultFolder}>
        <IconFolder size={16} aria-hidden="true" />
        <bdi>{name ?? copy.defaultFolder}</bdi>
        <IconChevronDown size={14} aria-hidden="true" />
      </Button>} />
      <DropdownMenu.Content className="chat-commands chat-workspace-menu chat-folder-menu" align="start" sideOffset={5}>
        <DropdownMenu.Item icon={<IconFolder size={17} aria-hidden="true" />} selected={!folder} aria-current={!folder || undefined}
          onClick={() => onChange(undefined)}>
          <span className="chat-workspace-option">{copy.defaultFolder}</span>
        </DropdownMenu.Item>
        {folder && <DropdownMenu.Item icon={<IconFolder size={17} aria-hidden="true" />} selected aria-current="true" aria-haspopup="dialog"
          onClick={() => setEditing(true)}>
          <span className="chat-workspace-option"><bdi>{name}</bdi><bdi className="chat-muted">{folder}</bdi></span>
        </DropdownMenu.Item>}
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={<IconFolderPlus size={17} aria-hidden="true" />} aria-haspopup="dialog"
          onClick={() => setEditing(true)}>{copy.custom}</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
    <Dialog.Root open={editing} onOpenChange={setEditing}>
      <Dialog className="chat-dialog chat-device-dialog" size="lg" finalFocus={trigger}>
        <FolderEditor device={device} folder={folder} onChange={value => { onChange(value); setEditing(false); }} />
      </Dialog>
    </Dialog.Root>
  </>;
}

function FolderEditor({ device, folder, onChange }: FolderProps) {
  const { device: t, cancel } = useChatStrings();
  const copy = useWorkspaceStrings();
  const [value, setValue] = useState(folder ?? "");
  const path = value.trim();
  const invalid = !validFolder(path, device.platform);
  return <>
    <Dialog.Title>{copy.custom}</Dialog.Title>
    <Dialog.Description>{copy.enterPath(device.name)}</Dialog.Description>
    <form className="chat-folder-editor" onSubmit={event => { event.preventDefault(); if (!invalid) onChange(path || undefined); }}>
      <Input label={t.folder} value={value} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onChange={event => setValue(event.target.value)} error={invalid ? t.folderError : undefined} description={t.folderHint} maxLength={2048} />
      <div className="chat-dialog-actions">
        <Dialog.Close render={<Button type="button" variant="ghost">{cancel}</Button>} />
        <Button type="submit" variant="primary" disabled={invalid}>{copy.useFolder}</Button>
      </div>
    </form>
  </>;
}

function FullAccess({ device, folder, onCancel, onAccept, onFailure, active }: {
  device: ClientDevice; folder: string; active: boolean; onCancel: () => void;
  onAccept: (grant: Grant) => void;
  onFailure: () => void;
}) {
  const { device: t, cancel } = useChatStrings();
  const language = useUiLanguage();
  // Only remember the warning acknowledgement. Each use still needs a
  // separate, short-lived grant from the current computer connection.
  const delay = fullAccessDelaySeconds(device.platform);
  const [warningKey] = useState(() => delay ? `chat-full-access-warning-v1:${chatUserId()}` : undefined);
  const [acknowledged] = useState(() => {
    if (!warningKey) return false;
    try { return localStorage.getItem(warningKey) === "1"; } catch { return false; }
  });
  const [grant, setGrant] = useState<Grant>();
  const [seconds, setSeconds] = useState(acknowledged ? 0 : delay);
  const countdown = grant && seconds > 0;
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setInterval>;
    let expiry: ReturnType<typeof setTimeout>;
    chatApi.fullAccess(device.id, controller.signal, acknowledged).then(value => {
      if (controller.signal.aborted) return;
      setGrant(value);
      expiry = setTimeout(() => {
        setGrant(undefined); setError(new Error());
      }, Math.max(0, value.expiresAt - Date.now()));
      if (acknowledged || !delay) return;
      const ready = performance.now() + delay * 1_000;
      timer = setInterval(() => {
        const remaining = Math.max(0, Math.ceil((ready - performance.now()) / 1_000));
        setSeconds(remaining);
        if (!remaining) clearInterval(timer);
      }, 250);
    }, reason => {
      if (controller.signal.aborted) return;
      setError(reason);
      onFailure();
    });
    return () => { controller.abort(); clearInterval(timer); clearTimeout(expiry); };
  }, [device.id, delay, acknowledged, onFailure, active]);
  return <>
    <Dialog.Title className="chat-danger-title"><IconAlertTriangle size={21} aria-hidden="true" />{t.fullTitle(device.name)}</Dialog.Title>
    <Dialog.Description>{t.warning}</Dialog.Description>
    {folder && <p className="chat-dialog-quote"><bdi>{folder}</bdi></p>}
    {error != null && <p role="alert" className="chat-error-text">{describeError(error, t.expired, language)}</p>}
    <div className="chat-dialog-actions">
      <Button variant="secondary" autoFocus onClick={onCancel}>{cancel}</Button>
      <Button variant="destructive" disabled={!active || !grant || seconds > 0}
        aria-label={countdown ? `${t.accept} (${seconds})` : t.accept}
        onClick={() => {
          if (!active || !grant || seconds || Date.now() >= grant.expiresAt) return;
          if (warningKey) {
            try { localStorage.setItem(warningKey, "1"); } catch { /* Repeat the warning if storage is disabled. */ }
          }
          onAccept(grant);
        }}>
        <span className="chat-access-indicator" aria-hidden="true">{countdown ? seconds : <IconAlertTriangle size={16} />}</span>
        {t.accept}
      </Button>
    </div>
  </>;
}

export function ComputerDetails({ device }: { device: DeviceWorkspace }) {
  const { device: t, dismiss } = useChatStrings();
  return <Dialog.Root>
    <Dialog.Trigger render={<Button variant="ghost" className="chat-device-summary" data-access={device.mode} aria-label={`${device.name} · ${t[device.mode]}`}>
      <ComputerIcon device={device} size={17} /><bdi>{device.name}</bdi><span className="chat-device-mode">
        {device.mode === "full" ? <IconAlertTriangle size={16} aria-hidden="true" /> : <IconShieldCheck size={16} aria-hidden="true" />}
        {t[device.mode]}
      </span>
    </Button>} />
    <Dialog className="chat-dialog">
      <Dialog.Title><bdi>{device.name}</bdi></Dialog.Title>
      <Dialog.Description>{platforms[device.platform]} · {t[device.mode]}</Dialog.Description>
      {!device.defaultLocation && <p className="chat-dialog-quote"><bdi>{device.folder}</bdi></p>}
      <p>{device.mode === "full" ? t.warning : t.autoHint}</p>
      <p>{t.webOnly}</p>
      <div className="chat-dialog-actions"><Dialog.Close render={<Button variant="secondary">{dismiss}</Button>} /></div>
    </Dialog>
  </Dialog.Root>;
}

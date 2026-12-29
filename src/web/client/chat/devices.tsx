import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { IconAlertTriangle, IconChevronDown, IconCloud, IconDeviceDesktop, IconFolder, IconFolderPlus, IconLock, IconPlus, IconShieldCheck } from "@tabler/icons-react";
import type { ClientDevice, DeviceTarget, DeviceWorkspace } from "../../device-types.js";
import { useUiLanguage } from "../i18n.js";
import { chatApi, describeError } from "./api.js";
import { Composer } from "./composer.js";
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
        const result = await chatApi.devices(signal);
        if (signal.aborted) return;
        setDevices(result.devices);
        setFailure(undefined);
      } catch (error) {
        if (!signal.aborted) setFailure(error);
      }
      if (!signal.aborted) timer = setTimeout(poll, intervalMs);
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled, intervalMs]);
  return { devices, failure, setDevices };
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
  const [confirm, setConfirm] = useState(false);
  const accessButton = useRef<HTMLButtonElement>(null);
  const { devices, failure } = useComputers(menu || !!choice, accessMenu || confirm ? 2_000 : 6_000);
  const current = choice && devices?.find(item => item.id === choice.device.id);
  const selected = current ?? choice?.device;
  const online = !!current?.online && failure == null;
  const canFull = online && !!current?.fullEnabled;
  const canAuto = online && !!current?.autoEnabled;
  const full = choice?.target.mode === "full";
  const blocked = !!choice && !(full ? canFull : canAuto);
  const needsConfirmation = () => full && (!choice.target.confirmation || Date.now() >= (choice.expiresAt ?? 0));
  const disabled = !!composer.disabled;
  const error = failure != null ? describeError(failure, t.failed, language)
    : !devices ? t.loading : !current?.online ? copy.offline : full ? copy.fullDisabled : t.autoDisabled;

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
    setConfirm(false);
  };

  return <>
    <Composer {...composer} autoFocus placeholder={askAnything} sendDisabled={blocked}
      onSubmit={draft => {
        if (blocked) return;
        if (needsConfirmation()) setConfirm(true);
        else composer.onSubmit(draft);
      }}
      accessControl={selected && <DropdownMenu open={accessMenu} onOpenChange={setAccessMenu}>
        <DropdownMenu.Trigger disabled={disabled} render={<Button type="button" variant="ghost" ref={accessButton}
          className="chat-access-choice" data-access={full ? "full" : "auto"} aria-label={`${copy.access} · ${full ? t.full : t.auto}`}>
          {full ? <IconAlertTriangle size={17} aria-hidden="true" /> : <IconShieldCheck size={17} aria-hidden="true" />}
          <span>{full ? t.full : t.auto}</span>
          <IconChevronDown size={14} aria-hidden="true" />
        </Button>} />
        <DropdownMenu.Content side="top" align="start" sideOffset={8} className="chat-commands chat-workspace-menu chat-access-menu">
          <DropdownMenu.Item icon={<IconShieldCheck size={17} aria-hidden="true" />} selected={!full} aria-current={!full || undefined}
            disabled={!canAuto} onClick={() => chooseMode()}>
            <span className="chat-workspace-option">{t.auto}<span className="chat-muted">{current && !current.autoEnabled ? t.autoDisabled : copy.autoHint}</span></span>
          </DropdownMenu.Item>
          <DropdownMenu.Item icon={<IconAlertTriangle size={17} aria-hidden="true" />} selected={full} aria-current={full || undefined}
            data-access="full" aria-haspopup="dialog" disabled={!canFull} onClick={() => { if (!full || needsConfirmation()) setConfirm(true); }}>
            <span className="chat-workspace-option">{t.full}<span className="chat-muted">{copy.fullHint}</span></span>
          </DropdownMenu.Item>
          {!online ? <p role="status" className="chat-muted">{error}</p>
            : !canFull && <AccessInstructions device={selected} />}
        </DropdownMenu.Content>
      </DropdownMenu>} />
    <div className="chat-workspace-controls">
      <DropdownMenu open={menu} onOpenChange={setMenu}>
        <DropdownMenu.Trigger disabled={disabled} render={<Button variant="ghost" className="chat-workspace-choice"
          aria-label={`${t.choose} · ${selected?.name ?? t.cloud}`} title={selected?.name ?? t.choose}>
          {selected ? <IconDeviceDesktop size={16} aria-hidden="true" /> : <IconCloud size={16} aria-hidden="true" />}
          <bdi>{selected?.name ?? t.cloud}</bdi>
          <IconChevronDown size={14} aria-hidden="true" />
        </Button>} />
        <DropdownMenu.Content className="chat-commands chat-workspace-menu" align="start" sideOffset={5}>
          <DropdownMenu.Item icon={<IconCloud size={17} aria-hidden="true" />} selected={!choice} aria-current={!choice || undefined}
            aria-description={t.cloudHint} onClick={() => onChange(undefined)}>
            <span className="chat-workspace-option">{t.cloud}</span>
          </DropdownMenu.Item>
          {devices?.map(device => {
            const active = device.id === selected?.id;
            return <DropdownMenu.Item key={device.id} icon={<IconDeviceDesktop size={17} aria-hidden="true" />}
              disabled={!device.online || failure != null} selected={active} aria-current={active || undefined}
              onClick={() => choose(device)}>
              <span className="chat-workspace-name"><bdi title={device.name}>{device.name}</bdi>
                <span className="chat-muted">{platforms[device.platform]}</span>
                <span className="chat-workspace-status" data-online={device.online} title={device.online ? t.online : t.offline}>
                  <span className="sr-only">{device.online ? t.online : t.offline}</span>
                </span>
              </span>
            </DropdownMenu.Item>;
          })}
          {!devices && failure == null && <p role="status" className="chat-muted">{t.loading}</p>}
          {failure != null && <p role="alert" className="chat-error-text">{error}</p>}
          <DropdownMenu.Separator />
          <DropdownMenu.Item icon={<IconPlus size={17} aria-hidden="true" />} onClick={onOpenComputers}>{t.add}</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>
      {selected && <FolderPicker key={selected.id} device={selected} folder={choice?.target.folder} onChange={changeFolder} disabled={disabled} />}
    </div>
    {blocked && (full && online && selected ? <AccessInstructions device={selected} />
      : <p className="chat-workspace-note" role="status">{error}</p>)}
    {!blocked && !confirm && needsConfirmation() && <p role="status" className="chat-workspace-note">{t.expired}</p>}
    <Dialog.Root open={confirm} onOpenChange={setConfirm}>
      <Dialog className="chat-dialog chat-device-dialog" size="lg" finalFocus={accessButton}>
        {selected && <FullAccess key={selected.id} device={selected} folder={choice?.target.folder ?? ""}
          unavailable={!canFull} onCancel={() => setConfirm(false)} onAccept={chooseMode} />}
      </Dialog>
    </Dialog.Root>
  </>;
}

function AccessInstructions({ device }: { device: ClientDevice }) {
  const copy = useWorkspaceStrings();
  return <div className="chat-access-instructions" role="note">
    <IconLock size={16} aria-hidden="true" />
    <p>{copy.fullDisabled} {copy[device.platform]}
      {device.platform === "linux" && <code>~/.local/lib/ai-karilaa/access.sh</code>}
    </p>
  </div>;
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
        aria-label={`${copy.folder} · ${folder ?? copy.defaultFolder}`} title={folder ?? device.defaultFolder}>
        <IconFolder size={16} aria-hidden="true" />
        <bdi>{name ?? copy.defaultFolder}</bdi>
        <IconChevronDown size={14} aria-hidden="true" />
      </Button>} />
      <DropdownMenu.Content className="chat-commands chat-workspace-menu chat-folder-menu" align="start" sideOffset={5}>
        <DropdownMenu.Item icon={<IconFolder size={17} aria-hidden="true" />} selected={!folder} aria-current={!folder || undefined}
          onClick={() => onChange(undefined)}>
          <span className="chat-workspace-option">{copy.defaultFolder}<bdi className="chat-muted">{device.defaultFolder}</bdi></span>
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
      <Input label={t.folder} value={value} placeholder={device.defaultFolder} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onChange={event => setValue(event.target.value)} error={invalid ? t.folderError : undefined} description={t.folderHint} maxLength={2048} />
      <div className="chat-dialog-actions">
        <Dialog.Close render={<Button type="button" variant="ghost">{cancel}</Button>} />
        <Button type="submit" variant="primary" disabled={invalid}>{copy.useFolder}</Button>
      </div>
    </form>
  </>;
}

function FullAccess({ device, folder, unavailable, onCancel, onAccept }: {
  device: ClientDevice; folder: string; unavailable: boolean; onCancel: () => void;
  onAccept: (grant: Grant) => void;
}) {
  const { device: t, cancel } = useChatStrings();
  const language = useUiLanguage();
  const [grant, setGrant] = useState<Grant>();
  const [seconds, setSeconds] = useState(5);
  const [error, setError] = useState<unknown>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setInterval>;
    let expiry: ReturnType<typeof setTimeout>;
    chatApi.fullAccess(device.id, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setGrant(value);
      expiry = setTimeout(() => {
        setGrant(undefined); setError(new Error());
      }, Math.max(0, value.expiresAt - Date.now()));
      const ready = performance.now() + 5_000;
      timer = setInterval(() => {
        const remaining = Math.max(0, Math.ceil((ready - performance.now()) / 1_000));
        setSeconds(remaining);
        if (!remaining) clearInterval(timer);
      }, 250);
    }, reason => { if (!controller.signal.aborted) setError(reason); });
    return () => { controller.abort(); clearInterval(timer); clearTimeout(expiry); };
  }, [device.id]);
  return <>
    <Dialog.Title className="chat-danger-title"><IconAlertTriangle size={21} aria-hidden="true" />{t.fullTitle(device.name)}</Dialog.Title>
    <Dialog.Description>{t.warning}</Dialog.Description>
    <p className="chat-dialog-quote"><bdi>{folder || device.defaultFolder}</bdi></p>
    {unavailable && (device.online && !device.fullEnabled ? <AccessInstructions device={device} />
      : <p role="alert" className="chat-error-text">{t.offline}</p>)}
    {error != null && <p role="alert" className="chat-error-text">{describeError(error, t.expired, language)}</p>}
    <div className="chat-dialog-actions">
      <Button variant="secondary" autoFocus onClick={onCancel}>{cancel}</Button>
      <Button variant="destructive" icon={<IconAlertTriangle size={16} aria-hidden="true" />} disabled={!grant || seconds > 0 || unavailable}
        onClick={() => { if (grant && !seconds && Date.now() < grant.expiresAt && !unavailable) onAccept(grant); }}>
        {t.accept}{seconds > 0 && ` (${seconds})`}
      </Button>
    </div>
  </>;
}

export function ComputerDetails({ device }: { device: DeviceWorkspace }) {
  const { device: t, dismiss } = useChatStrings();
  return <Dialog.Root>
    <Dialog.Trigger render={<Button variant="ghost" className="chat-device-summary" data-access={device.mode} aria-label={`${device.name} · ${t[device.mode]}`}>
      <IconDeviceDesktop size={17} aria-hidden="true" /><bdi>{device.name}</bdi><span className="chat-device-mode">
        {device.mode === "full" ? <IconAlertTriangle size={16} aria-hidden="true" /> : <IconShieldCheck size={16} aria-hidden="true" />}
        {t[device.mode]}
      </span>
    </Button>} />
    <Dialog className="chat-dialog">
      <Dialog.Title><bdi>{device.name}</bdi></Dialog.Title>
      <Dialog.Description>{platforms[device.platform]} · {t[device.mode]}</Dialog.Description>
      <p className="chat-dialog-quote"><bdi>{device.folder}</bdi></p>
      <p>{device.mode === "full" ? t.warning : t.autoHint}</p>
      <p>{t.webOnly}</p>
      <div className="chat-dialog-actions"><Dialog.Close render={<Button variant="secondary">{dismiss}</Button>} /></div>
    </Dialog>
  </Dialog.Root>;
}

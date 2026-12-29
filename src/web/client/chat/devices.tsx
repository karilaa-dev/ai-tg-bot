import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Input } from "@cloudflare/kumo/components/input";
import { IconAlertTriangle, IconChevronDown, IconCloud, IconDeviceDesktop, IconPlus, IconShieldCheck } from "@tabler/icons-react";
import type { ClientDevice, DeviceTarget, DeviceWorkspace } from "../../device-types.js";
import { useUiLanguage } from "../i18n.js";
import { chatApi, describeError } from "./api.js";
import { useChatStrings } from "./strings.js";

const platforms = { windows: "Windows", macos: "macOS", linux: "Linux" };
export type ComputerChoice = { device: ClientDevice; target: DeviceTarget; expiresAt?: number };
type PickerProps = { choice?: ComputerChoice; onChange: (choice?: ComputerChoice) => void };
export type WorkspaceDialog = { open: boolean; device: ClientDevice };
type Grant = Awaited<ReturnType<typeof chatApi.fullAccess>>;

function validFolder(folder: string, platform: ClientDevice["platform"]) {
  if (!folder) return true;
  const path = platform === "windows" ? folder.replaceAll("\\", "/") : folder;
  const root = platform === "windows" ? /^[A-Za-z]:\// : /^\//;
  if (/[\x00-\x1f\x7f]/.test(path) || (platform === "windows" && (/[<>:"|?*]/.test(path.slice(2)) || /[. ](\/|$)/.test(path)))) return false;
  return root.test(path) && !path.split("/").includes("..")
    && path.replace(root, "").split("/").some(segment => segment && segment !== ".");
}

/** Refresh while the picker, workspace dialog or Computers page is visible. */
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

/** Only an explicit selection can change where this draft will run. */
export function WorkspacePicker({ choice, onChange, disabled, dialog, setDialog, onOpenComputers }: PickerProps & {
  disabled: boolean; dialog?: WorkspaceDialog; setDialog: (dialog: WorkspaceDialog) => void; onOpenComputers: () => void;
}) {
  const { device: t } = useChatStrings();
  const language = useUiLanguage();
  const trigger = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const { devices, failure } = useComputers(menuOpen || !!dialog?.open);
  const label = choice ? `${choice.device.name} · ${t[choice.target.mode]}` : t.cloud;
  return <>
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenu.Trigger disabled={disabled} render={<Button ref={trigger} variant="ghost" className="chat-workspace-choice"
        aria-label={`${t.choose} · ${label}`} title={choice?.target.folder ?? choice?.device.defaultFolder ?? t.choose} data-access={choice?.target.mode}>
        {choice ? <><IconDeviceDesktop size={17} aria-hidden="true" /><bdi>{choice.device.name}</bdi>
          <span className="chat-device-mode">{t[choice.target.mode]}</span></> : <><IconCloud size={17} aria-hidden="true" />{t.cloud}</>}
        <IconChevronDown size={15} aria-hidden="true" />
      </Button>} />
      <DropdownMenu.Content className="chat-commands chat-workspace-menu" align="start" sideOffset={6}>
        <DropdownMenu.Item icon={<IconCloud size={17} aria-hidden="true" />} selected={!choice} aria-current={!choice || undefined}
          aria-label={t.cloud} aria-description={t.cloudHint} onClick={() => onChange(undefined)}>
          <span className="chat-workspace-option">{t.cloud}</span>
        </DropdownMenu.Item>
        {devices?.map(device => {
          const selected = device.id === choice?.device.id;
          return <DropdownMenu.Item key={device.id} icon={<IconDeviceDesktop size={17} aria-hidden="true" />}
            disabled={!device.online || failure != null} selected={selected} aria-current={selected || undefined} aria-haspopup="dialog"
            onClick={() => setDialog({ device, open: true })}>
            <span className="chat-workspace-option">
              <bdi title={device.name}>{device.name}</bdi>
              <span className="chat-muted">{platforms[device.platform]} · <span className={device.online ? "is-online" : undefined}>{device.online ? t.online : t.offline}</span></span>
            </span>
          </DropdownMenu.Item>;
        })}
        {!devices && failure == null && <p role="status" className="chat-muted">{t.loading}</p>}
        {failure != null && <p role="alert" className="chat-error-text">{describeError(failure, t.failed, language)}</p>}
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={<IconPlus size={17} aria-hidden="true" />} onClick={onOpenComputers}>{t.add}</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
    <Dialog.Root open={!!dialog?.open} onOpenChange={open => { if (dialog) setDialog({ ...dialog, open }); }}>
      <Dialog className="chat-dialog chat-device-dialog" size="lg" finalFocus={trigger}>
        {dialog && <WorkspaceEditor key={dialog.device.id} choice={choice} device={dialog.device} devices={devices} failure={failure}
          onChange={value => { onChange(value); setDialog({ ...dialog, open: false }); }} />}
      </Dialog>
    </Dialog.Root>
  </>;
}

function WorkspaceEditor({ choice, onChange, device, devices, failure }: PickerProps & {
  device: ClientDevice; devices?: ClientDevice[]; failure: unknown;
}) {
  const { device: t, cancel } = useChatStrings();
  const language = useUiLanguage();
  const current = devices?.find(item => item.id === device.id);
  const prior = choice?.device.id === device.id ? choice : undefined;
  const [folder, setFolder] = useState(prior?.target.folder ?? "");
  const [warning, setWarning] = useState(false);
  const path = folder.trim();
  const invalid = !validFolder(path, device.platform);
  const unavailable = !current?.online || failure != null;
  const apply = (grant?: Grant) => {
    if (!current || unavailable || invalid || (!grant && !current.autoEnabled)) return;
    onChange({ device: current, expiresAt: grant?.expiresAt, target: {
      deviceId: current.id, folder: path || undefined, mode: grant ? "full" : "auto", confirmation: grant?.confirmation,
    } });
  };
  if (warning) return <FullAccess device={device} folder={path} unavailable={unavailable}
    onCancel={() => setWarning(false)} onAccept={apply} />;

  return <>
    <Dialog.Title><bdi>{device.name}</bdi></Dialog.Title>
    <Dialog.Description>{t.webOnly}</Dialog.Description>
    <div className="chat-device-config">
      {failure != null ? <p role="alert" className="chat-error-text">{describeError(failure, t.failed, language)}</p>
        : !devices ? <p role="status">{t.loading}</p>
        : !current?.online && <p role="alert" className="chat-error-text">{t.offline}</p>}
      {prior?.expiresAt !== undefined && Date.now() >= prior.expiresAt && <p role="alert" className="chat-error-text">{t.expired}</p>}
      <Input label={t.folder} value={folder} placeholder={device.defaultFolder} autoComplete="off" autoCapitalize="off" spellCheck={false}
        onChange={event => setFolder(event.target.value)} error={invalid ? t.folderError : undefined} description={t.folderHint} maxLength={2048} />
      <p className="chat-muted"><strong>{t.auto}</strong> · {(current ?? device).autoEnabled ? t.autoHint : t.autoDisabled}</p>
    </div>
    <div className="chat-dialog-actions">
      <Dialog.Close render={<Button variant="ghost">{cancel}</Button>} />
      <Button variant="secondary" disabled={invalid || unavailable}
        icon={<IconAlertTriangle size={16} aria-hidden="true" />} onClick={() => setWarning(true)}>{t.full}</Button>
      <Button variant="primary" icon={<IconShieldCheck size={16} aria-hidden="true" />}
        onClick={() => apply()} disabled={unavailable || !current?.autoEnabled || invalid}>{t.useAuto}</Button>
    </div>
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
    <Dialog.Title>{t.fullTitle(device.name)}</Dialog.Title>
    <Dialog.Description>{t.warning}</Dialog.Description>
    <p className="chat-dialog-quote"><bdi>{folder || device.defaultFolder}</bdi></p>
    {unavailable && <p role="alert" className="chat-error-text">{t.offline}</p>}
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
      <IconDeviceDesktop size={17} aria-hidden="true" /><bdi>{device.name}</bdi><span className="chat-device-mode">{t[device.mode]}</span>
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

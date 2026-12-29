import { ComputerBeta } from "./computer-beta.js";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Tooltip } from "@cloudflare/kumo/components/tooltip";
import { computerLink, watchComputerLink, clearComputerLink } from "./computer-link.js";
import { ComputerConfirmation, isPairingCode } from "./computer-confirmation.js";
import { IconAlertTriangle, IconArrowLeft, IconBrandApple, IconBrandLinux, IconBrandWindows, IconCheck, IconChevronRight, IconDownload, IconKey, IconLinkOff, IconPencil, IconPlus, IconRefresh } from "@tabler/icons-react";
import { deviceIcons, type ClientDevice, type DeviceIcon, type DevicePlatform } from "../../device-types.js";
import { ConfirmDialog } from "../components/ui/confirm-dialog.js";
import { useUiLanguage } from "../i18n.js";
import type { RequestState } from "../request-state.js";
import { chatApi, ChatApiError, describeError } from "./api.js";
import { linuxCommands, SetupCode } from "./computer-command.js";
import { ComputerIcon } from "./computer-icon.js";
import { clientReleases, installerNames } from "./computer-installer.js";
import { useComputerStrings } from "./computer-strings.js";
import { ComputerVersions, useDeviceVersions } from "./computer-versions.js";
import { useComputers } from "./devices.js";
import { MobileNavButton, PageHeader, PageTitle } from "./shell-parts.js";
import { chatFormat, useChatStrings } from "./strings.js";
import "./computer-settings.css";
import "./computer-icon.css";

const platforms = {
  windows: { name: "Windows", Icon: IconBrandWindows },
  macos: { name: "macOS", Icon: IconBrandApple },
  linux: { name: "Linux", Icon: IconBrandLinux },
};

function browserPlatform(): DevicePlatform {
  const hints = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const os = hints?.platform || navigator.userAgent || navigator.platform;
  if (/Mac|iPhone|iPad|iOS/i.test(os)) return "macos";
  if (/Linux|Android|CrOS/i.test(os)) return "linux";
  return "windows";
}

export function ComputersSettings({ onSettings, adding, onSetup, onDeviceChange }: {
  onSettings: () => void; onDeviceChange: () => void; adding: boolean; onSetup: (adding: boolean) => void;
}) {
  const t = useChatStrings();
  const copy = useComputerStrings();
  const language = useUiLanguage();
  const link = useSyncExternalStore(watchComputerLink, computerLink, () => undefined);
  const [connected, setConnected] = useState<string>();
  const computers = useComputers(true, adding || link ? 2_000 : 6_000);
  const { devices, failure } = computers;
  const finish = useCallback((id: string) => {
    clearComputerLink();
    setConnected(id);
    if (adding) onSetup(false);
  }, [adding, onSetup]);

  return <div className="chat-view">
    <PageHeader leading={<><MobileNavButton /><Button variant="ghost" icon={<IconArrowLeft size={16} aria-hidden="true" />}
      onClick={adding ? () => onSetup(false) : onSettings}>{adding ? t.device.computers : t.settings}</Button></>} />
    <div key={adding ? "setup" : "list"} className="chat-page-scroll"><div className="chat-page computers-page">
      <div className="computer-page-heading">
        <PageTitle title={adding ? t.device.add : t.device.computers} />
        <ComputerBeta />
      </div>
      <div className="computer-notices">
        <Banner variant="alert" icon={<IconAlertTriangle size={18} aria-hidden="true" />} description={copy.warning} />
      </div>
      {failure != null && <Banner variant="error" role="alert" description={describeError(failure, t.device.failed, language)} />}
      {link ? <ComputerConfirmation link={link} devices={failure ? undefined : devices} onConnected={finish} />
        : adding ? <ComputerSetup devices={failure ? undefined : devices} onConnected={finish} />
        : <PairedComputers computers={computers} connected={connected} onDeviceChange={onDeviceChange} onAdd={() => {
            setConnected(undefined);
            onSetup(true);
          }} />}
    </div></div>
  </div>;
}

function PairedComputers({ computers, connected, onAdd, onDeviceChange }: {
  computers: ReturnType<typeof useComputers>; connected?: string; onAdd: () => void; onDeviceChange: () => void;
}) {
  const t = useChatStrings();
  const copy = useComputerStrings();
  const { devices, failure, setDevices, refresh } = computers;
  const versions = useDeviceVersions(!!devices?.some(device => device.online && device.verified));
  const joined = devices?.find(device => device.id === connected);
  const [renaming, setRenaming] = useState<ClientDevice>();
  const [disconnecting, setDisconnecting] = useState<ClientDevice>();
  const [notice, setNotice] = useState("");

  return <>
    {joined && <div className="computer-success" role="status">
      <IconCheck size={18} aria-hidden="true" />
      <strong>{copy.connected(joined.name)}</strong>
    </div>}
    <section className="chat-settings-section" aria-labelledby="paired-computers">
      <h2 id="paired-computers">{copy.paired}</h2>
      <LayerCard className="chat-settings-card">
        <button type="button" className="chat-setting computer-add" onClick={onAdd}>
          <span className="computer-icon"><IconPlus size={20} aria-hidden="true" /></span>
          <span>{t.device.add}</span>
          <IconChevronRight size={17} aria-hidden="true" />
        </button>
        {!devices && !failure && <div className="chat-setting" role="status">{t.device.loading}</div>}
        {devices?.map(device => {
          const { name } = platforms[device.platform];
          const invalid = failure != null || (device.online && !device.verified);
          return <div key={device.id} className="chat-setting computer-row">
            <span className="computer-icon"><ComputerIcon device={device} size={20} /></span>
            <div className="chat-setting-copy">
              <div className="computer-identity">
                <strong><bdi>{device.name}</bdi></strong>
                <span className="chat-muted">{name}</span>
              </div>
              <span className={invalid ? "chat-error-text" : device.online ? "computer-online" : "chat-muted"}>
                {invalid ? copy.connectionError : device.online ? t.device.online : t.device.offline}
              </span>
            </div>
            <div className="computer-actions">
              <Button variant="ghost" shape="square" title={copy.renameName(device.name)} aria-label={copy.renameName(device.name)}
                onClick={() => setRenaming(device)}><IconPencil size={17} aria-hidden="true" /></Button>
              <Button variant="ghost" shape="square" title={t.device.revokeName(device.name)} aria-label={t.device.revokeName(device.name)}
                onClick={() => setDisconnecting(device)}><IconLinkOff size={18} aria-hidden="true" /></Button>
            </div>
            <ComputerVersions device={device} versions={versions} stale={failure != null} refresh={refresh} />
          </div>;
        })}
      </LayerCard>
      <span className="sr-only" role="status">{notice}</span>
    </section>
    <RenameComputer device={renaming} onClose={() => setRenaming(undefined)} onSaved={(id, name, icon) => {
      setDevices(list => list?.map(item => item.id === id ? { ...item, name, icon } : item));
      refresh();
      onDeviceChange();
      setNotice(copy.renamed(name));
    }} />
    <DisconnectComputer device={disconnecting} onClose={() => setDisconnecting(undefined)} onRemoved={device => {
      setDevices(list => list?.filter(item => item.id !== device.id));
      refresh();
      onDeviceChange();
      setNotice(copy.disconnected(device.name));
    }} />
  </>;
}

type SetupProps = { devices?: ClientDevice[]; onConnected: (id: string) => void };

function ComputerSetup(props: SetupProps) {
  const [platform, setPlatform] = useState(browserPlatform);
  return <LayerCard className="chat-settings-card computer-setup">
    <InstallGuide platform={platform} setPlatform={setPlatform} />
    <PairComputer {...props} platform={platform} />
  </LayerCard>;
}

function InstallGuide({ platform, setPlatform }: { platform: DevicePlatform; setPlatform: (value: DevicePlatform) => void }) {
  const copy = useComputerStrings();
  return <section className="computer-step">
    <h2>{copy.install}</h2>
    <fieldset className="computer-platforms">
      <legend className="sr-only">{copy.operatingSystem}</legend>
      {(Object.keys(platforms) as DevicePlatform[]).map(id => {
        const { name, Icon } = platforms[id];
        return <label key={id}>
          <input type="radio" name="computer-platform" checked={platform === id} onChange={() => setPlatform(id)} />
          <span><Icon size={18} aria-hidden="true" />{name}</span>
        </label>;
      })}
    </fieldset>
    <p className="chat-muted">{copy[platform]}</p>
    {platform === "linux" ? <SetupCode text={linuxCommands.install} /> : <InstallerDownload platform={platform} />}
    <p className="chat-muted">{copy.codex}</p>
  </section>;
}

function InstallerDownload({ platform }: { platform: Exclude<DevicePlatform, "linux"> }) {
  const copy = useComputerStrings();
  const t = useChatStrings();
  const [downloads, setDownloads] = useState<string[]>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    chatApi.clientDownloads(controller.signal).then(result => {
      if (!controller.signal.aborted) setDownloads(result.downloads);
    }, () => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [revision]);

  // The manifest controls availability only. Never use a server-supplied URL or path.
  const filename = installerNames[platform];
  const available = downloads?.includes(filename);
  return <>
    <LinkButton variant="primary" icon={<IconDownload size={16} aria-hidden="true" />} disabled={!available}
      href={available ? `${clientReleases}/latest/download/${filename}` : undefined}
      target="_blank" rel="noopener noreferrer">{copy.download(platforms[platform].name)}</LinkButton>
    {downloads && !available && <p role="status" className="chat-muted">{copy.unavailable}</p>}
    {failed && <div role="alert" className="computer-retry">
      <span className="chat-error-text">{copy.downloadFailed}</span>
      <Button variant="secondary" onClick={() => setRevision(value => value + 1)}>{t.retry}</Button>
    </div>}
  </>;
}

type Pairing =
  | { kind: "pending" }
  | { kind: "ready"; token: Awaited<ReturnType<typeof chatApi.pairDevice>> }
  | { kind: "failed"; error: unknown }
  | { kind: "wrongCode" }
  | { kind: "expired" };

function PairComputer({ devices, onConnected, platform }: SetupProps & { platform: DevicePlatform }) {
  const copy = useComputerStrings();
  const { device: t } = useChatStrings();
  const language = useUiLanguage();
  const [pairing, setPairing] = useState<Pairing>();
  // Browser approval usually happens in another tab. Finish the original
  // setup screen too when a newly paired computer comes online.
  const initial = useRef<Set<string> | undefined>(undefined);
  useEffect(() => {
    if (!devices) return;
    const previous = initial.current ??= new Set(devices.map(device => device.id));
    const added = devices.find(device => !previous.has(device.id) && device.online && device.verified);
    if (added) onConnected(added.id);
  }, [devices, onConnected]);
  const requestCode = () => {
    if (devices && pairing?.kind !== "pending") setPairing({ kind: "pending" });
  };
  // Request a code only on demand, so downloading and installing never consumes its lifetime.
  useEffect(() => {
    if (pairing?.kind === "pending") {
      const controller = new AbortController();
      chatApi.pairDevice(controller.signal).then(token => {
        if (controller.signal.aborted) return;
        if (!isPairingCode(token.code)) {
          setPairing({ kind: "wrongCode" });
          return;
        }
        setPairing({ kind: "ready", token });
      }, error => { if (!controller.signal.aborted) setPairing({ kind: "failed", error }); });
      return () => controller.abort();
    }
    if (pairing?.kind !== "ready") return;
    const timer = setTimeout(() => setPairing({ kind: "expired" }), Math.max(0, pairing.token.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pairing]);

  return <section className="computer-step">
    <h2>{copy.pair}</h2>
    <p className="chat-muted">{platform === "linux" ? copy.linuxPair : copy.browserPair}</p>
    <SetupCode text={location.origin} />
    <details className="computer-manual">
      <summary>{copy.manualPair}</summary>
      <p className="chat-muted">{copy.codeHint}</p>
      {pairing?.kind === "ready" ? <div className="computer-token" role="status">
        <strong>{copy.oneTimeCode}</strong>
        <SetupCode text={pairing.token.code} />
        <p className="chat-muted">{t.expires(chatFormat(language).time(pairing.token.expiresAt))} {copy.replaceCode}</p>
        <Button variant="secondary" icon={<IconRefresh size={16} aria-hidden="true" />} disabled={!devices} onClick={requestCode}>
          {copy.newCode}
        </Button>
      </div> : <>
        {pairing?.kind === "expired" && <p role="status">{copy.expired}</p>}
        {pairing?.kind === "wrongCode" && <p role="alert" className="chat-error-text">{copy.wrongCode}</p>}
        {pairing?.kind === "failed" && <p role="alert" className="chat-error-text">{describeError(pairing.error, t.failed, language)}</p>}
        <Button variant="secondary" icon={<IconKey size={16} aria-hidden="true" />} disabled={!devices || pairing?.kind === "pending"}
          loading={pairing?.kind === "pending"} onClick={requestCode}>
          {copy.getCode}
        </Button>
      </>}
    </details>
  </section>;
}

function RenameComputer({ device, onClose, onSaved }: {
  device?: ClientDevice; onClose: () => void; onSaved: (id: string, name: string, icon?: DeviceIcon) => void;
}) {
  const t = useChatStrings();
  const copy = useComputerStrings();
  const language = useUiLanguage();
  const [name, setName] = useState("");
  const [icon, setIcon] = useState<DeviceIcon>();
  const [request, setRequest] = useState<RequestState>({ kind: "idle" });
  const busy = request.kind === "pending";
  useEffect(() => {
    if (!device) return;
    setName(device.name);
    setIcon(device.icon);
    setRequest({ kind: "idle" });
  }, [device]);
  const trimmed = name.trim();
  const invalid = !trimmed || trimmed.length > 80 || /[\x00-\x1f\x7f]/.test(trimmed);
  const unchanged = trimmed === device?.name && icon === device?.icon;
  const save = async () => {
    if (!device || busy || invalid || unchanged) return;
    setRequest({ kind: "pending" });
    try {
      await chatApi.renameDevice(device.id, trimmed, icon ?? null);
      onSaved(device.id, trimmed, icon);
      setRequest({ kind: "idle" });
      onClose();
    } catch (error) {
      setRequest({ kind: "failed", error });
    }
  };
  return <Dialog.Root open={!!device} onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <Dialog className="chat-dialog" size="lg">
      <Dialog.Title>{copy.rename}</Dialog.Title>
      <Dialog.Description>{copy.renameHint}</Dialog.Description>
      <form className="computer-rename" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
        <Input label={copy.name} value={name} autoComplete="off" maxLength={80} disabled={busy}
          error={invalid ? copy.invalidName : undefined} onChange={event => {
            setName(event.target.value);
            if (request.kind === "failed") setRequest({ kind: "idle" });
          }} />
        {device && <fieldset className="computer-icon-picker" disabled={busy}>
          <legend>{copy.icon}<span aria-hidden="true">{copy.icons[icon ?? "automatic"]}</span></legend>
          <div className="computer-icon-choices">
            {[undefined, ...deviceIcons].map(choice => {
              const key = choice ?? "automatic";
              const label = copy.icons[key];
              return <label key={key}>
                <Tooltip content={label} render={<input type="radio" name="computer-icon" aria-label={label} value={key}
                  checked={choice === icon} onChange={() => {
                    setIcon(choice);
                    if (request.kind === "failed") setRequest({ kind: "idle" });
                  }} />} />
                <span><ComputerIcon device={{ platform: device.platform, icon: choice }} size={20} /></span>
              </label>;
            })}
          </div>
        </fieldset>}
        {request.kind === "failed" && <p className="chat-error-text" role="alert">{describeError(request.error, copy.renameFailed, language)}</p>}
        <div className="chat-dialog-actions">
          <Dialog.Close render={<Button type="button" variant="secondary" disabled={busy}>{t.cancel}</Button>} />
          <Button type="submit" variant="primary" loading={busy} disabled={busy || invalid || unchanged}>{t.save}</Button>
        </div>
      </form>
    </Dialog>
  </Dialog.Root>;
}

function DisconnectComputer({ device, onClose, onRemoved }: { device?: ClientDevice; onClose: () => void; onRemoved: (device: ClientDevice) => void }) {
  const { device: t } = useChatStrings();
  const language = useUiLanguage();
  const [request, setRequest] = useState<RequestState>({ kind: "idle" });
  const busy = request.kind === "pending";
  const disconnect = async () => {
    if (!device || busy) return;
    setRequest({ kind: "pending" });
    try { await chatApi.revokeDevice(device.id); }
    catch (error) {
      if (!(error instanceof ChatApiError && error.status === 404)) {
        setRequest({ kind: "failed", error });
        return;
      }
    }
    setRequest({ kind: "idle" });
    onRemoved(device);
    onClose();
  };
  return <ConfirmDialog open={!!device} title={device ? t.revokeName(device.name) : ""} description={t.revokeHint}
    confirm={t.revoke} icon={<IconLinkOff size={16} aria-hidden="true" />} destructive busy={busy}
    error={request.kind === "failed" ? describeError(request.error, t.failed, language) : undefined}
    onConfirm={() => void disconnect()} onClose={() => { setRequest({ kind: "idle" }); onClose(); }} />;
}

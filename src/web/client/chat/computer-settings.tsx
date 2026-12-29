import { useCallback, useEffect, useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { Switch } from "@cloudflare/kumo/components/switch";
import { IconAlertTriangle, IconArrowLeft, IconBrandApple, IconBrandLinux, IconBrandWindows, IconCheck, IconDownload, IconFlask, IconKey, IconLinkOff, IconPencil, IconPlus, IconRefresh } from "@tabler/icons-react";
import type { ClientDevice, DevicePlatform } from "../../device-types.js";
import { ConfirmDialog } from "../components/ui/confirm-dialog.js";
import { useUiLanguage } from "../i18n.js";
import type { RequestState } from "../request-state.js";
import { chatApi, ChatApiError, describeError } from "./api.js";
import { linuxCommands, SetupCode } from "./computer-command.js";
import { useComputerStrings } from "./computer-strings.js";
import { ComputerVersions, useDeviceVersions } from "./computer-versions.js";
import { useComputers } from "./devices.js";
import { MobileNavButton, PageHeader, PageTitle } from "./shell-parts.js";
import { chatFormat, useChatStrings } from "./strings.js";
import "./computer-settings.css";

const platforms = {
  windows: { name: "Windows", Icon: IconBrandWindows, folder: "Documents\\AI KaRiLaA" },
  macos: { name: "macOS", Icon: IconBrandApple, folder: "~/Documents/AI KaRiLaA" },
  linux: { name: "Linux", Icon: IconBrandLinux, folder: "~/.ai-karilaa" },
};

function browserPlatform(): DevicePlatform {
  const hints = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  const os = hints?.platform || navigator.userAgent || navigator.platform;
  if (/Mac|iPhone|iPad|iOS/i.test(os)) return "macos";
  if (/Linux|Android|CrOS/i.test(os)) return "linux";
  return "windows";
}

export function ComputersSettings({ onSettings, onNewChat }: { onSettings: () => void; onNewChat: () => void }) {
  const t = useChatStrings();
  const copy = useComputerStrings();
  const language = useUiLanguage();
  const [adding, setAdding] = useState<DevicePlatform>();
  const [connected, setConnected] = useState<string>();
  const [renaming, setRenaming] = useState<ClientDevice>();
  const [disconnecting, setDisconnecting] = useState<ClientDevice>();
  const [notice, setNotice] = useState("");
  const { devices, failure, setDevices, refresh } = useComputers(true, adding ? 2_000 : 6_000);
  const versions = useDeviceVersions(!!devices?.some(device => device.online && device.verified));
  const joined = devices?.find(device => device.id === connected);
  const finish = useCallback((id: string) => {
    setConnected(id);
    setAdding(undefined);
  }, []);

  return <div className="chat-view">
    <PageHeader leading={<><MobileNavButton /><Button variant="ghost" icon={<IconArrowLeft size={16} aria-hidden="true" />} onClick={onSettings}>{t.settings}</Button></>} />
    <div className="chat-page-scroll"><div className="chat-page computers-page">
      <div className="computers-title">
        <PageTitle title={t.device.computers} />
        <Button variant={adding ? "secondary" : "primary"} icon={adding ? undefined : <IconPlus size={16} aria-hidden="true" />}
          aria-expanded={!!adding} aria-controls="computer-setup" onClick={() => {
            setAdding(adding ? undefined : browserPlatform());
            setConnected(undefined);
          }}>{adding ? t.cancel : t.device.add}</Button>
      </div>
      <div className="computer-notices">
        <Banner icon={<IconFlask size={18} aria-hidden="true" />} description={copy.beta} />
        <Banner variant="alert" icon={<IconAlertTriangle size={18} aria-hidden="true" />} description={copy.warning} />
      </div>
      {failure != null && <Banner variant="error" role="alert" description={describeError(failure, t.device.failed, language)} />}
      <div id="computer-setup" hidden={!adding}>
        {adding && <ComputerSetup initialPlatform={adding} devices={failure ? undefined : devices} onConnected={finish} />}
      </div>
      {joined && <div className="computer-success" role="status">
        <IconCheck size={18} aria-hidden="true" />
        <strong>{copy.connected(joined.name)}</strong>
        <Button variant="secondary" onClick={onNewChat}>{t.newChat}</Button>
      </div>}
      <section className="chat-settings-section" aria-labelledby="paired-computers">
        <h2 id="paired-computers">{copy.paired}</h2>
        <LayerCard className="chat-settings-card">
          {!devices && !failure && <div className="chat-setting" role="status">{t.device.loading}</div>}
          {devices?.length === 0 && <p className="chat-setting chat-muted">{copy.empty}</p>}
          {devices?.map(device => {
            const { name, Icon } = platforms[device.platform];
            return <div key={device.id} className="chat-setting computer-row">
              <span className="computer-icon"><Icon size={20} aria-hidden="true" /></span>
              <div className="chat-setting-copy">
                <strong><bdi>{device.name}</bdi></strong>
                <p className="chat-muted">{name} · <span className={device.online ? "computer-online" : undefined}>{device.online ? t.device.online : t.device.offline}</span>
                  {device.online && device.verified && <> · {copy.verified}</>}</p>
                <bdi className="chat-muted">{device.defaultFolder}</bdi>
              </div>
              <div className="computer-actions">
                <Button variant="ghost" shape="square" title={copy.renameName(device.name)} aria-label={copy.renameName(device.name)}
                  onClick={() => setRenaming(device)}><IconPencil size={17} aria-hidden="true" /></Button>
                <Button variant="ghost" shape="square" title={t.device.revokeName(device.name)} aria-label={t.device.revokeName(device.name)}
                  onClick={() => setDisconnecting(device)}><IconLinkOff size={18} aria-hidden="true" /></Button>
              </div>
              {device.online && !device.verified && <div className="computer-legacy">
                <p className="chat-muted">{copy.legacyDevice}</p>
                {!adding && <Button variant="secondary" aria-label={`${copy.setup} · ${device.name}`} onClick={() => {
                  setConnected(undefined);
                  setAdding(device.platform);
                  requestAnimationFrame(() => document.getElementById("computer-setup")?.scrollIntoView({ block: "start" }));
                }}>{copy.setup}</Button>}
              </div>}
              <ComputerVersions device={device} versions={versions} stale={failure != null} refresh={refresh} />
            </div>;
          })}
        </LayerCard>
        <span className="sr-only" role="status">{notice}</span>
      </section>
      <RenameComputer device={renaming} onClose={() => setRenaming(undefined)} onSaved={(id, name) => {
        setDevices(list => list?.map(item => item.id === id ? { ...item, name } : item));
        refresh();
        setNotice(copy.renamed(name));
      }} />
      <DisconnectComputer device={disconnecting} onClose={() => setDisconnecting(undefined)} onRemoved={device => {
        setDevices(list => list?.filter(item => item.id !== device.id));
        refresh();
        setNotice(copy.disconnected(device.name));
      }} />
    </div></div>
  </div>;
}

type SetupProps = { devices?: ClientDevice[]; onConnected: (id: string) => void };

function ComputerSetup({ initialPlatform, ...props }: SetupProps & { initialPlatform: DevicePlatform }) {
  const copy = useComputerStrings();
  const [platform, setPlatform] = useState(initialPlatform);
  return <LayerCard className="chat-settings-card computer-setup">
    <InstallGuide platform={platform} setPlatform={setPlatform} />
    <PairComputer {...props} />
    <section className="computer-step">
      <h2>{copy.start}</h2>
      <p className="chat-muted">{copy.choose}</p>
      <p className="chat-muted">{copy.full} {copy.enable[platform]}</p>
      {platform === "linux" && <SetupCode text={linuxCommands.access} />}
    </section>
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
    <p className="chat-muted">{copy.defaultFolder} <code>{platforms[platform].folder}</code></p>
    {platform === "linux" ? <>
      <p className="chat-muted">{copy.linuxStatus}</p>
      <SetupCode text={linuxCommands.status} />
      <p className="chat-muted">{copy.linuxUpdate}</p>
      <SetupCode text={linuxCommands.update} />
      <SetupCode text={linuxCommands.codexUpdate} />
    </> : <p className="chat-muted">{copy.update}</p>}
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
  const filename = {
    windows: "ai-karilaa-windows-x64-setup.exe",
    macos: "ai-karilaa-macos-arm64.dmg",
  }[platform];
  const available = downloads?.includes(filename);
  return <>
    <LinkButton variant="primary" icon={<IconDownload size={16} aria-hidden="true" />} disabled={!available}
      href={available ? `https://github.com/karilaa-dev/ai-karilaa-client/releases/latest/download/${filename}` : undefined}
      target="_blank" rel="noopener noreferrer">{copy.download(platforms[platform].name)}</LinkButton>
    {downloads && !available && <p role="status" className="chat-muted">{copy.unavailable}</p>}
    {failed && <div role="alert" className="computer-retry">
      <span className="chat-error-text">{copy.downloadFailed}</span>
      <Button variant="secondary" onClick={() => setRevision(value => value + 1)}>{t.retry}</Button>
    </div>}
  </>;
}

type Pairing =
  | { kind: "pending"; previous: Set<string> }
  | { kind: "ready"; previous: Set<string>; token: Awaited<ReturnType<typeof chatApi.pairDevice>> }
  | { kind: "failed"; error: unknown }
  | { kind: "wrongCode" }
  | { kind: "expired" };

function PairComputer({ devices, onConnected }: SetupProps) {
  const copy = useComputerStrings();
  const { device: t } = useChatStrings();
  const language = useUiLanguage();
  const [pairing, setPairing] = useState<Pairing>();
  const [legacy, setLegacy] = useState(false);
  const requestCode = () => {
    if (!devices || pairing?.kind === "pending") return;
    const previous = new Set(devices.filter(device => legacy || device.protocol !== 1).map(device => device.id));
    setPairing({ kind: "pending", previous });
  };
  // Request a code only on demand, so downloading and installing never consumes its lifetime.
  useEffect(() => {
    if (pairing?.kind === "pending") {
      const controller = new AbortController();
      chatApi.pairDevice(controller.signal, legacy).then(token => {
        if (controller.signal.aborted) return;
        // Never silently present an old server's code as a verified pairing.
        const expected = legacy ? /^[A-F0-9]{20}$/ : /^K2\.[A-F0-9]{32}\.[A-Za-z0-9+/]{43}=$/;
        if (!expected.test(token.code)) {
          setPairing({ kind: "wrongCode" });
          return;
        }
        setPairing({ kind: "ready", previous: pairing.previous, token });
      }, error => { if (!controller.signal.aborted) setPairing({ kind: "failed", error }); });
      return () => controller.abort();
    }
    if (pairing?.kind !== "ready") return;
    const timer = setTimeout(() => setPairing({ kind: "expired" }), Math.max(0, pairing.token.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pairing, legacy]);
  useEffect(() => {
    if (pairing?.kind !== "ready") return;
    const added = devices?.find(device => !pairing.previous.has(device.id) && device.online && !!device.verified !== legacy);
    if (added) onConnected(added.id);
  }, [devices, onConnected, pairing, legacy]);

  return <section className="computer-step">
    <h2>{copy.pair}</h2>
    <p className="chat-muted">{copy.details}</p>
    <div className="computer-legacy-mode">
      <Switch aria-label={copy.legacy} checked={legacy} disabled={pairing?.kind === "pending"} onCheckedChange={checked => {
        setPairing(undefined);
        setLegacy(checked);
      }} />
      {copy.legacy}
    </div>
    {legacy ? <Banner variant="alert" description={copy.legacyWarning} /> : <p className="chat-muted">{copy.secure}</p>}
    <p className="chat-muted">{copy.checkAddress}</p>
    <SetupCode text={location.origin} />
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
  </section>;
}

function RenameComputer({ device, onClose, onSaved }: {
  device?: ClientDevice; onClose: () => void; onSaved: (id: string, name: string) => void;
}) {
  const t = useChatStrings();
  const copy = useComputerStrings();
  const language = useUiLanguage();
  const [name, setName] = useState("");
  const [request, setRequest] = useState<RequestState>({ kind: "idle" });
  const busy = request.kind === "pending";
  useEffect(() => {
    if (!device) return;
    setName(device.name);
    setRequest({ kind: "idle" });
  }, [device]);
  const trimmed = name.trim();
  const invalid = !trimmed || trimmed.length > 80 || /[\x00-\x1f\x7f]/.test(trimmed);
  const save = async () => {
    if (!device || busy || invalid || trimmed === device.name) return;
    setRequest({ kind: "pending" });
    try {
      await chatApi.renameDevice(device.id, trimmed);
      onSaved(device.id, trimmed);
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
        {request.kind === "failed" && <p className="chat-error-text" role="alert">{describeError(request.error, copy.renameFailed, language)}</p>}
        <div className="chat-dialog-actions">
          <Dialog.Close render={<Button type="button" variant="secondary" disabled={busy}>{t.cancel}</Button>} />
          <Button type="submit" variant="primary" loading={busy} disabled={busy || invalid || trimmed === device?.name}>{t.save}</Button>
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

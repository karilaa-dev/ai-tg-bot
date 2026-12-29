import { useCallback, useEffect, useState } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import { IconAlertTriangle, IconArrowLeft, IconBrandApple, IconBrandLinux, IconBrandWindows, IconCheck, IconDownload, IconFlask, IconKey, IconLinkOff, IconPlus } from "@tabler/icons-react";
import type { ClientDevice, DevicePlatform } from "../../device-types.js";
import { ConfirmDialog } from "../components/ui/confirm-dialog.js";
import { CopyButton } from "../components/ui/copy-button.js";
import { useUiLanguage } from "../i18n.js";
import type { RequestState } from "../request-state.js";
import { chatApi, ChatApiError, describeError } from "./api.js";
import { useComputerStrings } from "./computer-strings.js";
import { useComputers } from "./devices.js";
import { MobileNavButton, PageHeader, PageTitle } from "./shell-parts.js";
import { chatFormat, useChatStrings } from "./strings.js";
import "./computer-settings.css";

const platforms = {
  windows: { name: "Windows", Icon: IconBrandWindows },
  macos: { name: "macOS", Icon: IconBrandApple },
  linux: { name: "Linux", Icon: IconBrandLinux },
};
const architectures = { x86_64: "x86_64", aarch64: "ARM64" };
type Architecture = keyof typeof architectures;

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
  const [adding, setAdding] = useState(false);
  const [connected, setConnected] = useState<string>();
  const [disconnecting, setDisconnecting] = useState<ClientDevice>();
  const [notice, setNotice] = useState("");
  const { devices, failure, setDevices } = useComputers(true, adding ? 2_000 : 6_000);
  const joined = devices?.find(device => device.id === connected);
  const finish = useCallback((id: string) => {
    setConnected(id);
    setAdding(false);
  }, []);

  return <div className="chat-view">
    <PageHeader leading={<><MobileNavButton /><Button variant="ghost" icon={<IconArrowLeft size={16} aria-hidden="true" />} onClick={onSettings}>{t.settings}</Button></>} />
    <div className="chat-page-scroll"><div className="chat-page computers-page">
      <div className="computers-title">
        <PageTitle title={t.device.computers} />
        <Button variant={adding ? "secondary" : "primary"} icon={adding ? undefined : <IconPlus size={16} aria-hidden="true" />}
          aria-expanded={adding} aria-controls="computer-setup" onClick={() => {
            setAdding(!adding);
            setConnected(undefined);
          }}>{adding ? t.cancel : t.device.add}</Button>
      </div>
      <div className="computer-notices">
        <Banner icon={<IconFlask size={18} aria-hidden="true" />} description={copy.beta} />
        <Banner variant="alert" icon={<IconAlertTriangle size={18} aria-hidden="true" />} description={copy.warning} />
      </div>
      {failure != null && <Banner variant="error" role="alert" description={describeError(failure, t.device.failed, language)} />}
      <div id="computer-setup" hidden={!adding}>
        {adding && <LayerCard className="chat-settings-card computer-setup">
          <InstallGuide />
          <PairComputer devices={failure ? undefined : devices} onConnected={finish} />
          <section className="computer-step">
            <h2>{copy.start}</h2>
            <p className="chat-muted">{copy.choose}</p>
          </section>
        </LayerCard>}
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
                <p className="chat-muted">{name} · <span className={device.online ? "computer-online" : undefined}>{device.online ? t.device.online : t.device.offline}</span></p>
                <bdi className="chat-muted">{device.defaultFolder}</bdi>
              </div>
              <Button variant="ghost" shape="square" title={t.device.revokeName(device.name)} aria-label={t.device.revokeName(device.name)}
                onClick={() => setDisconnecting(device)}><IconLinkOff size={18} aria-hidden="true" /></Button>
            </div>;
          })}
        </LayerCard>
        <span className="sr-only" role="status">{notice}</span>
      </section>
      <DisconnectComputer device={disconnecting} onClose={() => setDisconnecting(undefined)} onRemoved={device => {
        setDevices(list => list?.filter(item => item.id !== device.id));
        setNotice(copy.disconnected(device.name));
      }} />
    </div></div>
  </div>;
}

function InstallGuide() {
  const copy = useComputerStrings();
  const t = useChatStrings();
  const [platform, setPlatform] = useState(browserPlatform);
  const [arch, setArch] = useState<Architecture>(() => /aarch64|arm64/i.test(navigator.platform) ? "aarch64" : "x86_64");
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
    linux: `ai-karilaa-linux-${arch}.tar.gz`,
  }[platform];
  const available = downloads?.includes(filename);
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
    {platform === "linux" && <fieldset className="computer-architectures">
      <legend className="sr-only">{copy.architecture}</legend>
      {(Object.keys(architectures) as Architecture[]).map(id => <label key={id}>
        <input type="radio" name="linux-architecture" checked={arch === id} onChange={() => setArch(id)} />
        {architectures[id]}
      </label>)}
    </fieldset>}
    <p className="chat-muted">{copy[platform]}</p>
    {platform === "linux" && <div className="computer-code"><code>./install.sh</code><CopyButton text="./install.sh" variant="icon" /></div>}
    <LinkButton variant="primary" icon={<IconDownload size={16} aria-hidden="true" />} disabled={!available}
      href={available ? `https://github.com/karilaa-dev/ai-karilaa-client/releases/latest/download/${filename}` : undefined}
      target="_blank" rel="noopener noreferrer">{copy.download(platforms[platform].name)}</LinkButton>
    {downloads && !available && <p role="status" className="chat-muted">{copy.unavailable}</p>}
    {failed && <div role="alert" className="computer-retry">
      <span className="chat-error-text">{copy.downloadFailed}</span>
      <Button variant="secondary" onClick={() => setRevision(value => value + 1)}>{t.retry}</Button>
    </div>}
  </section>;
}

type Pairing =
  | { kind: "pending"; previous: Set<string> }
  | { kind: "ready"; previous: Set<string>; token: Awaited<ReturnType<typeof chatApi.pairDevice>> }
  | { kind: "failed"; error: unknown }
  | { kind: "expired" };

function PairComputer({ devices, onConnected }: { devices?: ClientDevice[]; onConnected: (id: string) => void }) {
  const copy = useComputerStrings();
  const { device: t } = useChatStrings();
  const language = useUiLanguage();
  const [pairing, setPairing] = useState<Pairing>();
  // Request a code only on demand, so downloading and installing never consumes its lifetime.
  useEffect(() => {
    if (pairing?.kind === "pending") {
      const controller = new AbortController();
      chatApi.pairDevice(controller.signal).then(token => {
        if (!controller.signal.aborted) setPairing({ kind: "ready", previous: pairing.previous, token });
      }, error => { if (!controller.signal.aborted) setPairing({ kind: "failed", error }); });
      return () => controller.abort();
    }
    if (pairing?.kind !== "ready") return;
    const timer = setTimeout(() => setPairing({ kind: "expired" }), Math.max(0, pairing.token.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pairing]);
  useEffect(() => {
    if (pairing?.kind !== "ready") return;
    const added = devices?.find(device => !pairing.previous.has(device.id));
    if (added) onConnected(added.id);
  }, [devices, onConnected, pairing]);

  return <section className="computer-step">
    <h2>{copy.pair}</h2>
    <p className="chat-muted">{copy.details}</p>
    <div className="computer-code"><code>{location.origin}</code></div>
    {pairing?.kind === "ready" ? <div className="computer-token" role="status">
      <div className="computer-code"><code>{pairing.token.code}</code><CopyButton variant="icon" text={pairing.token.code} /></div>
      <p className="chat-muted">{t.expires(chatFormat(language).time(pairing.token.expiresAt))}</p>
    </div> : <>
      {pairing?.kind === "expired" && <p role="status">{copy.expired}</p>}
      {pairing?.kind === "failed" && <p role="alert" className="chat-error-text">{describeError(pairing.error, t.failed, language)}</p>}
      <Button variant="secondary" icon={<IconKey size={16} aria-hidden="true" />} disabled={!devices || pairing?.kind === "pending"}
        loading={pairing?.kind === "pending"} onClick={() => setPairing({ kind: "pending", previous: new Set(devices?.map(device => device.id)) })}>
        {copy.getCode}
      </Button>
    </>}
  </section>;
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

import { useEffect, useState } from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { IconDownload, IconRefresh } from "@tabler/icons-react";
import type { ClientDevice } from "../../device-types.js";
import { newerVersion, stableVersion } from "../../device-versions.js";
import { useUiLanguage } from "../i18n.js";
import type { RequestState } from "../request-state.js";
import { chatApi, describeError } from "./api.js";
import { clientReleaseUrl, needsManualUpdate } from "./computer-installer.js";
import { useComputerStrings } from "./computer-strings.js";
import { useChatStrings } from "./strings.js";

type Versions = Awaited<ReturnType<typeof chatApi.deviceVersions>>;
const products = { client: "AI KaRiLaA", codex: "Codex CLI" };
type Component = keyof typeof products;

/** One release lookup for all computers. Live clients supply the installed versions. */
export function useDeviceVersions(enabled: boolean) {
  const [versions, setVersions] = useState<Versions>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const result = await chatApi.deviceVersions(controller.signal).catch(() => ({}));
      if (controller.signal.aborted) return;
      setVersions(result);
      timer = setTimeout(check, 300_000);
    };
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [enabled]);
  return versions;
}

type Update = { component: Component; connectionId: string; installed: string; latest: string };
type RequestedUpdate = Update & { state: "requested" | "unchanged" | "unconfirmed" };

export function ComputerVersions({ device, versions, stale, refresh }: {
  device: ClientDevice; versions?: Versions; stale: boolean; refresh: () => void;
}) {
  const copy = useComputerStrings();
  const t = useChatStrings();
  const language = useUiLanguage();
  const [review, setReview] = useState<Update & { open: boolean }>();
  const [requested, setRequested] = useState<RequestedUpdate>();
  const [request, setRequest] = useState<RequestState>({ kind: "idle" });
  const pending = request.kind === "pending";
  const installed = { client: device.clientVersion, codex: device.codexVersion };
  const supported = { client: device.clientUpdate, codex: device.codexUpdate };
  const waiting = requested?.state === "requested";
  const reported = requested && device.online && device.verified && !stale && device.connectionId
    ? installed[requested.component] : undefined;
  // An acknowledgement only schedules the update. Keep watching after a timeout
  // or an old client reconnecting so a delayed installation clears the warning.
  useEffect(() => {
    if (!requested || !reported || !stableVersion.test(reported)) return;
    if (!newerVersion(requested.latest, reported)) setRequested(undefined);
    else if (device.connectionId !== requested.connectionId && reported === requested.installed && requested.state !== "unchanged") {
      setRequested({ ...requested, state: "unchanged" });
    }
  }, [requested, device.connectionId, reported]);
  useEffect(() => {
    if (requested?.state !== "requested") return;
    const timer = setTimeout(() => setRequested({ ...requested, state: "unconfirmed" }), 120_000);
    return () => clearTimeout(timer);
  }, [requested]);
  const manualMac = review?.component === "client" && needsManualUpdate(device.platform, review.installed);
  const enabled = !!device.connectionId && device.online && device.verified && !device.busy && !stale && !waiting;
  // Quitting the old Mac app is part of manual installation. Keep the
  // reviewed download available when the computer goes offline.
  const valid = review?.open && review.latest === versions?.[review.component] && (manualMac
    ? !device.online || review.installed === installed.client
    : enabled && review.connectionId === device.connectionId && supported[review.component] && review.installed === installed[review.component]);

  const close = () => {
    setReview(value => value && { ...value, open: false });
    setRequest({ kind: "idle" });
  };
  const submit = async () => {
    if (!review || !valid || manualMac || pending) return;
    setRequest({ kind: "pending" });
    try {
      const reply = await chatApi.updateDevice(device.id, review.component, review.connectionId);
      if (!reply.requested) throw new Error();
      setRequested({ ...review, state: "requested" });
      close();
      refresh();
    } catch (error) {
      setRequest({ kind: "failed", error });
      refresh();
    }
  };

  const download = (version: string, primary = false) => {
    const href = clientReleaseUrl(device.platform, version);
    return href && <LinkButton className="computer-download" variant={primary ? "primary" : "secondary"} icon={<IconDownload size={16} aria-hidden="true" />}
      href={href} target="_blank" rel="noopener noreferrer">{copy.downloadVersion(version)}</LinkButton>;
  };

  const versionRow = (component: Component) => {
    const version = installed[component];
    const latest = versions?.[component];
    const product = products[component];
    return <div className="computer-version">
      <span>{product} <bdi className="chat-muted">{version ?? copy.versionUnknown}</bdi></span>
      {versions && version && (!latest || !stableVersion.test(latest) ? <span className="chat-muted">{copy.downloadFailed}</span>
        : !newerVersion(latest, version) ? <span className="chat-muted">{copy.latest}</span>
        : !supported[component] && !(component === "client" && needsManualUpdate(device.platform, version)) ? <span className="chat-muted">{copy.manual}</span>
        : <Button variant="secondary" disabled={!enabled || pending} aria-label={copy.updateOn(product, device.name)}
          onClick={() => {
            if (enabled && device.connectionId) setReview({ open: true, component, connectionId: device.connectionId, installed: version, latest });
          }}>{copy.updateButton}</Button>)}
    </div>;
  };

  return <>
    {((device.online && device.verified) || requested) && <div className="computer-versions">
      {device.online && device.verified && <>{versionRow("client")}{versionRow("codex")}</>}
      {requested && <div className="computer-update-status" role="status">
        <p className={waiting ? "chat-muted" : undefined}>
          {copy[requested.state](products[requested.component], requested.state === "unchanged" ? requested.installed : requested.latest)}
        </p>
        {!waiting && requested.component === "client" && download(requested.latest)}
      </div>}
      {device.busy && !waiting && <p className="chat-muted">{copy.busy}</p>}
    </div>}
    <Dialog.Root open={!!review?.open} onOpenChange={open => { if (!open && !pending) close(); }}>
      <Dialog className="chat-dialog">
        <Dialog.Title>{review && copy.updateOn(products[review.component], device.name)}</Dialog.Title>
        <Dialog.Description>{manualMac ? copy.manualMac : review?.component === "codex" ? copy.updateCodex : copy.updateClient}</Dialog.Description>
        {review && <p className="chat-dialog-quote"><bdi>{review.installed} → {review.latest}</bdi></p>}
        {review?.open && !valid && !pending && <p role="alert" className="chat-error-text">{copy.changed}</p>}
        {request.kind === "failed" && <p role="alert" className="chat-error-text">
          {describeError(request.error, copy.updateFailed, language)}
        </p>}
        <div className="chat-dialog-actions">
          <Dialog.Close render={<Button variant="secondary" disabled={pending}>{t.cancel}</Button>} />
          {manualMac ? valid && download(review.latest, true)
            : <Button variant="primary" icon={<IconRefresh size={16} aria-hidden="true" />} disabled={!valid || pending}
                loading={pending} onClick={() => void submit()}>{copy.updateButton}</Button>}
        </div>
      </Dialog>
    </Dialog.Root>
  </>;
}

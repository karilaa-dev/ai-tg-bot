import { useEffect, useMemo, useRef, useState } from "react";
import { IconDownload, IconFileText, IconMicrophone, IconMovie, IconPhoto, IconPlayerPauseFilled, IconPlayerPlayFilled, IconAdjustmentsHorizontal } from "@tabler/icons-react";
import type { WebAttachment } from "../types.js";
import { attachmentKind, attachmentVideoType, isAudioMime, isVideoMime, imageMimeTypes } from "../media.js";
import { useFirstVisible } from "./authenticated-image.js";
import type { LoadedAttachment } from "./attachments.js";
import { fileSize, localizeServerError, useSharedStrings, useUiLanguage } from "./i18n.js";
import { RichText } from "./rich-text.js";
import { Button, buttonVariants } from "./components/ui/button.js";

type AutoLoad = (file: WebAttachment) => void;

function useVisibleAttachment<T extends HTMLElement>(file: WebAttachment, autoLoad?: AutoLoad) {
  const { ref, visible } = useFirstVisible<T>();
  useEffect(() => { if (visible) autoLoad?.(file); }, [visible, autoLoad, file]);
  return ref;
}

/** The thumbnail and the selected file share the same session-scoped blob. */
export function FileThumbnail({ file, state, autoLoad }: { file: WebAttachment; state?: LoadedAttachment; autoLoad?: AutoLoad }) {
  const ref = useVisibleAttachment<HTMLSpanElement>(file, autoLoad);
  const [broken, setBroken] = useState<string>();
  const url = state?.status === "ready" && imageMimeTypes.includes(state.mime) && state.url !== broken ? state.url : undefined;
  return <span ref={ref} aria-hidden="true">
    {url ? <img src={url} alt="" onError={() => setBroken(url)} /> : <IconPhoto size={18} />}
  </span>;
}

export function FileAttachment({ file, state, maxBytes, load, autoLoad, preview = true, chat = false, messageText = "", messageAttachments = [file], photoPosition }: {
  photoPosition?: string;
  file: WebAttachment; state?: LoadedAttachment; maxBytes: number; load: (allowSandbox?: boolean) => void; messageText?: string; messageAttachments?: WebAttachment[]; autoLoad?: AutoLoad; preview?: boolean; chat?: boolean;
}) {
  const language = useUiLanguage();
  const t = useSharedStrings();
  const [decoded, setDecoded] = useState<{ url: string; width: number; height: number }>();
  const [broken, setBroken] = useState<string>();
  const [intent, setIntent] = useState<"preview" | "download" | "saved">("preview");
  const downloadLink = useRef<HTMLAnchorElement>(null);
  const size = file.size === null ? t.unknownSize : fileSize(language, file.size);
  const kind = attachmentKind(file);
  const image = kind === "image" && preview;
  const audio = kind === "audio";
  const caption = file.caption?.trim();
  const fallbackNames = messageAttachments.map(f => f.caption?.trim() || f.name).filter(Boolean).join(", ");
  const fallbackCaption = ["Generated image", "Attached file", "Attached files"].some(label => messageText.trim() === `${label}: ${fallbackNames}`);
  const showCaption = caption && !fallbackCaption && !`\n\n${messageText.trim()}\n\n`.includes(`\n\n${caption}\n\n`);
  const oversized = file.size !== null && file.size > maxBytes;
  const ready = state?.status === "ready" ? state : undefined;
  const video = preview && !image && !audio && (kind === "video" || Boolean(ready && isVideoMime(ready.mime)));
  const videoType = video ? attachmentVideoType(file, ready?.mime) : undefined;
  const playable = useMemo(() => Boolean(videoType && isVideoMime(videoType) && typeof document !== "undefined"
    && document.createElement("video").canPlayType(videoType)), [videoType]);
  const downloadOnly = video && (!playable || Boolean(ready && broken === ready.url));
  const ref = useVisibleAttachment<HTMLDivElement>(file, preview && !downloadOnly ? autoLoad : undefined);
  const needsSandbox = state?.status === "error" && state.needsSandbox;
  // Keep download-only requests on the authenticated loader, including any sandbox consent step.
  useEffect(() => {
    if (intent !== "download") return;
    if (ready) {
      downloadLink.current?.click();
      setIntent("saved");
    } else if (state?.status === "error" && !needsSandbox) setIntent("preview");
  }, [intent, ready, state, needsSandbox]);
  const show = intent === "preview";
  const readyImage = ready && show && imageMimeTypes.includes(ready.mime);
  const readyAudio = ready && show && isAudioMime(ready.mime);
  const mediaError = Boolean(show && ready && !video && (broken === ready.url || (image && !readyImage) || (audio && !readyAudio)));
  const pending = state?.status === "loading";
  const open = () => {
    setIntent("preview");
    if (!ready) load();
  };
  const downloadIcon = <><IconDownload aria-hidden="true" />{!image && t.download}</>;
  const downloadSize = image ? "icon-sm" : "sm";
  const action = (ready || !oversized && !needsSandbox) && <div className="file-actions">
    {!downloadOnly && (!ready || !show) && <Button variant="outline" size="sm" disabled={pending} onClick={open}>
      {pending ? t.loading : state?.status === "error" ? t.retry : image ? t.loadImage : audio ? t.loadAudio : video ? t.openVideo : t.loadFile}
    </Button>}
    {ready
      ? <a ref={downloadLink} className={buttonVariants({ variant: "ghost", size: downloadSize })} href={ready.url} download={file.name} aria-label={image ? t.saveImage : t.downloadFile(file.name)} title={image ? t.saveImage : undefined}>{downloadIcon}</a>
      : (image || audio || video) && <Button variant="ghost" size={downloadSize} disabled={pending} aria-label={t.downloadFile(file.name)} title={image ? t.download : undefined}
        onClick={() => { setIntent("download"); load(); }}>{downloadIcon}</Button>}
  </div>;
  const placeholder = oversized ? t.exceedsLimit(fileSize(language, maxBytes)) : needsSandbox ? t.waitingSandbox
    : state?.status === "error" || mediaError ? t.previewUnavailable : pending ? t.loadingKind(kind) : t.mediaPreview(image ? "image" : "audio");

  return <div ref={ref} className={`file-block ${image ? "image-attachment" : audio ? "audio-attachment" : ""}`}>
    {image && <>
      <div className="image-frame" aria-label={t.imageLabel(file.caption ?? t.attachedPhoto)} aria-busy={pending || Boolean(readyImage && decoded?.url !== ready.url && !mediaError)}>
        {readyImage && <img className="attachment-image" src={ready.url} alt={file.caption ?? t.attachedImage} style={{ visibility: decoded?.url === ready.url ? "visible" : "hidden" }} onLoad={e => setDecoded({ url: ready.url, width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} onError={() => setBroken(ready.url)} />}
        {(!readyImage || decoded?.url !== ready?.url) && <div className="image-placeholder" role="status"><IconPhoto className="size-9" aria-hidden="true" /><span>{readyImage && !mediaError ? t.loadingImage : placeholder}</span></div>}
        {!photoPosition && <div className="image-actions">{action}</div>}
      </div>
      <div>
        {photoPosition && <div className="file-gallery-actions"><span>{photoPosition}</span>{action}</div>}
        <details className="media-details"><summary>{t.imageDetails}</summary><div className="media-details-content">
          {file.description && <RichText text={file.description} />}
          <dl><dt>{t.detailFile}</dt><dd>{file.name}</dd><dt>{t.detailSize}</dt><dd>{size}</dd>
            {file.mimeType && <><dt>{t.detailFormat}</dt><dd>{file.mimeType}</dd></>}
            {decoded?.url === ready?.url && decoded && <><dt>{t.detailDimensions}</dt><dd>{decoded.width} × {decoded.height}</dd></>}
          </dl>
        </div></details>
      </div>
    </>}
    {audio && <div className="audio-card">
      <div className="audio-heading"><IconMicrophone className="size-4" aria-hidden="true" /><span>{t.audioMessage}</span><small>{size}</small>{action}</div>
      {readyAudio && !mediaError
        ? chat ? <VoicePlayer key={ready.url} url={ready.url} onError={() => setBroken(ready.url)} />
          : <audio key={ready.url} controls preload="auto" src={ready.url} aria-label={t.audioMessage} onError={() => setBroken(ready.url)}>{t.audioUnsupported}</audio>
        : <div className="audio-placeholder" role="status" aria-busy={pending}><span className="audio-bars" aria-hidden="true">▂ ▅ ▃ ▇ ▄ ▂ ▆ ▅ ▃ ▇ ▄ ▂</span><span>{placeholder}</span></div>}
      {file.transcription && <details className="media-details audio-transcription" open={chat}><summary>{t.transcription}{file.transcriptionTruncated ? t.savedPreview : ""}</summary><p className="transcription-text">{file.transcription}</p></details>}
    </div>}
    {!image && !audio && <div className="file-card">
      {video && !downloadOnly && ready && show && <VideoPlayer key={ready.url} url={ready.url} label={file.caption || file.name} onError={() => setBroken(ready.url)} />}
      {video ? <IconMovie aria-hidden="true" /> : <IconFileText aria-hidden="true" />}
      <div className="file-info"><strong>{file.name}</strong><small>{size}{pending ? t.loadingSuffix : oversized ? t.exceedsLimitShort(fileSize(language, maxBytes)) : ""}</small></div>{action}
    </div>}
    {needsSandbox && <div className="sandbox-prompt" role="status"><p>{t.sandboxPrompt}</p><Button variant="outline" size="sm" onClick={() => load(true)}>{t.sandboxLoad}</Button></div>}
    {state?.status === "error" && state.error && <p role="status" className="file-error">{localizeServerError(state.error, language)}</p>}
    {mediaError && <p role="status" className="file-error">{t.mediaErrorBefore}<button className="underline" onClick={() => load()}>{t.mediaErrorRetry}</button>{t.mediaErrorAfter}</p>}
    {ready?.text !== undefined && !image && !audio && <details className="text-preview" open><summary>{t.textPreview}{file.size !== null && file.size > 65536 ? t.firstKilobytes : ""}</summary><pre>{ready.text}</pre></details>}
    {showCaption && <p className="file-caption">{caption}</p>}
  </div>;
}

function VideoPlayer({ url, label, onError }: { url: string; label: string; onError: () => void }) {
  const t = useSharedStrings();
  const [ratio, setRatio] = useState<number>();
  // A container can be supported even when only its audio decodes. Wait for the first video frame.
  return <div className="video-preview">
    {!ratio && <span role="status">{t.loadingKind("video")}</span>}
    <video className="attachment-video" controls={Boolean(ratio)} playsInline preload="auto" src={url}
      hidden={!ratio} style={{ width: `min(100%, calc(min(70dvh, 680px) * ${ratio ?? 1}))` }}
      aria-label={label} onError={onError}
      onLoadedData={({ currentTarget: player }) => {
        if (!player.videoWidth || !player.videoHeight) onError();
        else setRatio(player.videoWidth / player.videoHeight);
      }} />
  </div>;
}

const audioTime = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

/** A compact seek control. Keep native controls available for volume, speed and unknown durations. */
function VoicePlayer({ url, onError }: { url: string; onError: () => void }) {
  const t = useSharedStrings();
  const player = useRef<HTMLAudioElement>(null);
  const [native, setNative] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [duration, setDuration] = useState(0);
  const [time, setTime] = useState(0);
  const toggle = () => {
    const node = player.current;
    if (!node) return;
    if (node.paused) void node.play().catch(() => setNative(true));
    else node.pause();
  };
  const onDuration = () => {
    const seconds = player.current?.duration;
    if (seconds && Number.isFinite(seconds)) setDuration(seconds);
    else setNative(true);
  };
  return <div className="voice-player">
    <audio ref={player} controls hidden={!native} preload="auto" src={url} aria-label={t.audioMessage} onError={onError}
      onLoadedMetadata={onDuration} onDurationChange={onDuration} onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}>{t.audioUnsupported}</audio>
    {!native && <>
      <button className="voice-toggle" type="button" onClick={toggle} aria-label={playing ? t.pauseAudio : t.playAudio}>
        {playing ? <IconPlayerPauseFilled size={16} aria-hidden="true" /> : <IconPlayerPlayFilled size={16} aria-hidden="true" />}
      </button>
      <div className="voice-track">
        <input type="range" min={0} max={duration} step={0.1} value={time} disabled={!duration}
          aria-label={t.seekAudio} aria-valuetext={audioTime(time)} onChange={event => {
            if (player.current) player.current.currentTime = event.currentTarget.valueAsNumber;
          }} />
        <span aria-hidden="true">{Array.from({ length: 48 }, (_, i) =>
          <i key={i} className={duration && i / 48 < time / duration ? "played" : undefined}
            style={{ height: `${16 + 84 * Math.abs(Math.sin(i * .37) * Math.cos(i * 1.13))}%` }} />)}</span>
      </div>
      <span>{audioTime(Math.max(0, duration - time))}</span>
    </>}
    <button type="button" className="voice-controls" aria-label={t.audioControls} aria-pressed={native} onClick={() => setNative(!native)}>
      <IconAdjustmentsHorizontal size={17} aria-hidden="true" />
    </button>
  </div>;
}

import { useEffect, useMemo, useState } from "react";
import { Loader } from "@cloudflare/kumo/components/loader";
import { IconCloudDownload, IconDownload, IconEye, IconFileText, IconMicrophone, IconMovie, IconMusic, IconPhoto, IconRefresh } from "@tabler/icons-react";
import type { WebAttachment } from "../types.js";
import { attachmentKind, attachmentVideoType, isAudioMime, isVideoMime, imageMimeTypes } from "../media.js";
import { useFirstVisible } from "./authenticated-image.js";
import { downloadFromComputer, type AttachmentAction, type LoadedAttachment } from "./attachments.js";
import { fileSize, localizeServerError, useSharedStrings, useUiLanguage } from "./i18n.js";
import { TextPreview } from "./components/ui/text-preview.js";
import { AudioPlayer } from "./components/ui/audio-player.js";
import { PreviewImage } from "./components/ui/image-preview.js";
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
  file: WebAttachment; state?: LoadedAttachment; maxBytes: number; load: (action: AttachmentAction) => void; messageText?: string; messageAttachments?: WebAttachment[]; autoLoad?: AutoLoad; preview?: boolean; chat?: boolean;
}) {
  const language = useUiLanguage();
  const t = useSharedStrings();
  const [decodedUrl, setDecodedUrl] = useState<string>();
  const [broken, setBroken] = useState<string>();
  const [previewOpen, setPreviewOpen] = useState(false);
  const [show, setShow] = useState(true);
  const size = file.size === null ? t.unknownSize : fileSize(language, file.size);
  const kind = attachmentKind(file);
  const image = kind === "image" && preview;
  const ready = state?.status === "ready" ? state : undefined;
  const audio = kind === "audio" || (kind === "file" && Boolean(ready && isAudioMime(ready.mime)));
  const voice = file.telegramVoice === true;
  const audioLabel = voice ? t.audioMessage : file.name;
  const caption = file.caption?.trim();
  const fallbackNames = messageAttachments.map(f => f.caption?.trim() || f.name).filter(Boolean).join(", ");
  const fallbackCaption = ["Generated image", "Attached file", "Attached files"].some(label => messageText.trim() === `${label}: ${fallbackNames}`);
  const showCaption = caption && !fallbackCaption && !`\n\n${messageText.trim()}\n\n`.includes(`\n\n${caption}\n\n`);
  const oversized = file.size !== null && file.size > maxBytes;
  const video = preview && !image && !audio && (kind === "video" || Boolean(ready && isVideoMime(ready.mime)));
  const videoType = video ? attachmentVideoType(file, ready?.mime) : undefined;
  const playable = useMemo(() => Boolean(videoType && isVideoMime(videoType) && typeof document !== "undefined"
    && document.createElement("video").canPlayType(videoType)), [videoType]);
  const downloadOnly = video && (!playable || Boolean(ready && broken === ready.url));
  const ref = useVisibleAttachment<HTMLDivElement>(file, preview && !downloadOnly ? autoLoad : undefined);
  const needsSandbox = state?.status === "error" && state.needsSandbox;
  const readyImage = ready && show && imageMimeTypes.includes(ready.mime);
  const readyAudio = ready && show && isAudioMime(ready.mime);
  const mediaError = Boolean(show && ready && !video && (broken === ready.url || (image && !readyImage) || (audio && !readyAudio)));
  const pending = state?.status === "loading";
  const open = () => {
    setShow(true);
    if (documentFile) setPreviewOpen(true);
    if (!ready || ready.verify) load("open");
  };
  const documentFile = !image && !audio && !video;
  const previewText = documentFile ? ready?.text : undefined;
  const extension = documentFile ? file.name.match(/\.[a-z0-9]{1,10}$/i)?.[0] ?? "" : "";
  const loadLabel = pending ? t.loading : state?.status === "error" ? t.retry : image ? t.loadImage : audio ? t.loadAudio : video ? t.openVideo : t.loadFile;
  const downloadIcon = <><IconDownload aria-hidden="true" />{!image && !audio && <span className="file-action-label">{t.download}</span>}</>;
  const downloadSize = image || audio ? "icon-sm" : "sm";
  const action = (ready || !oversized && !needsSandbox) && <div className="file-actions">
    {!downloadOnly && (!ready || !show) && <Button variant={documentFile ? "ghost" : "outline"} size="sm" disabled={pending} onClick={open}
      aria-label={loadLabel} title={documentFile || audio ? loadLabel : undefined}>
      {(documentFile || audio) && (pending ? <Loader size={16} /> : state?.status === "error" ? <IconRefresh aria-hidden="true" /> : <IconCloudDownload aria-hidden="true" />)}
      <span className="file-action-label">{loadLabel}</span>
    </Button>}
    {ready
      ? <a className={buttonVariants({ variant: "ghost", size: downloadSize })} href={ready.url} download={file.name} onClick={downloadFromComputer(ready.save)} aria-label={image ? t.saveImage : t.downloadFile(file.name)} title={image ? t.saveImage : documentFile || audio ? t.download : undefined}>{downloadIcon}</a>
      : (image || audio || video) && <Button variant="ghost" size={downloadSize} disabled={pending} aria-label={t.downloadFile(file.name)} title={image || audio ? t.download : undefined}
        onClick={() => { setShow(false); load("save"); }}>{downloadIcon}</Button>}
  </div>;
  const placeholder = oversized ? t.exceedsLimit(fileSize(language, maxBytes)) : needsSandbox ? t.waitingSandbox
    : state?.status === "error" || mediaError ? t.previewUnavailable : pending ? t.loadingKind(kind) : t.mediaPreview(image ? "image" : "audio");

  const alternative = file.description?.trim() || caption || file.name || t.attachedImage;
  const recovery = <>
    {needsSandbox && <div className="sandbox-prompt" role="status"><p>{t.sandboxPrompt}</p><Button variant="outline" size="sm" onClick={() => load("sandbox")}>{t.sandboxLoad}</Button></div>}
    {state?.status === "error" && state.error && <p role="status" className="file-error">{localizeServerError(state.error, language)}</p>}
    {mediaError && <p role="status" className="file-error">{t.mediaErrorBefore}<button className="underline" onClick={() => load("open")}>{t.mediaErrorRetry}</button>{t.mediaErrorAfter}</p>}
  </>;

  const fileInfo = <>
    <strong title={file.name}><span>{file.name.slice(0, file.name.length - extension.length)}</span>{extension}</strong>
    <small>{size}{pending ? t.loadingSuffix : oversized ? t.exceedsLimitShort(fileSize(language, maxBytes)) : ""}
      {previewText !== undefined && <IconEye size={15} aria-hidden="true" />}</small>
  </>;
  return <div ref={ref} className={`file-block ${image ? "image-attachment" : audio ? "audio-attachment" : ""}`}>
    {image && <>
      <div className="image-frame" aria-label={t.imageLabel(file.caption ?? t.attachedPhoto)} aria-busy={pending || Boolean(readyImage && decodedUrl !== ready.url && !mediaError)}>
        <PreviewImage language={language} verify={ready?.verify} save={ready?.save} url={readyImage && !mediaError ? ready.url : undefined} alt={alternative} name={file.name}
          fallback={<><span role="status">{placeholder}</span>{action}{recovery}</>}>
          {readyImage && !mediaError && <img className="attachment-image" src={ready.url} alt={alternative} style={{ visibility: decodedUrl === ready.url ? "visible" : "hidden" }} onLoad={() => setDecodedUrl(ready.url)} onError={() => setBroken(ready.url)} />}
        </PreviewImage>
        {(!readyImage || decodedUrl !== ready.url) && <div className="image-placeholder" role="status"><IconPhoto className="size-9" aria-hidden="true" /><span>{readyImage && !mediaError ? t.loadingImage : placeholder}</span></div>}
        {!photoPosition && <div className="image-actions">{action}</div>}
      </div>
      {photoPosition && <div className="file-gallery-actions"><span>{photoPosition}</span>{action}</div>}
    </>}
    {audio && <div className="audio-card">
      <div className="audio-heading">
        {voice ? <IconMicrophone size={18} aria-hidden="true" /> : <IconMusic size={18} aria-hidden="true" />}
        <div><strong title={audioLabel}>{audioLabel}</strong><small>{size}</small></div>
        {action}
      </div>
      {readyAudio && !mediaError
        ? <AudioPlayer key={ready.url} url={ready.url} label={audioLabel} voice={voice} onError={() => setBroken(ready.url)} />
        : <div className="audio-placeholder" role="status" aria-busy={pending}>{pending && <Loader size={16} />}{placeholder}</div>}
      {file.transcription && <details className="media-details audio-transcription" open={chat && voice}><summary>{t.transcription}{file.transcriptionTruncated ? t.savedPreview : ""}</summary><p className="transcription-text">{file.transcription}</p></details>}
    </div>}
    {!image && !audio && <div className="file-card" data-kind={video ? "video" : "file"}>
      {video && !downloadOnly && ready && show && <VideoPlayer key={ready.url} url={ready.url} label={file.caption || file.name} onError={() => setBroken(ready.url)} />}
      {video ? <IconMovie aria-hidden="true" /> : <IconFileText aria-hidden="true" />}
      {previewText !== undefined
        ? <button type="button" className="file-info" aria-haspopup="dialog" aria-label={`${t.textPreview} — ${file.name}`} title={t.textPreview}
            onClick={open}>{fileInfo}</button>
        : <div className="file-info">{fileInfo}</div>}
      {action}
    </div>}
    {recovery}
    {ready && previewText !== undefined && <TextPreview name={file.name} url={ready.url} text={previewText}
      save={ready.save} truncated={ready.textTruncated} open={previewOpen} onOpenChange={setPreviewOpen} />}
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

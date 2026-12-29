import { deviceErrors } from "../../devices/errors.js";
import { sharedStrings, type UiLanguage } from "./i18n.js";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, buttonVariants } from "@cloudflare/kumo/components/button";
import { Text } from "@cloudflare/kumo/components/text";
import { IconDownload, IconPhoto, IconRefresh, IconPlayerPlay } from "@tabler/icons-react";
import { downloadFromComputer, AttachmentLoader, type AttachmentSource, type LoadedAttachment } from "./attachments.js";
import { imageMimeTypes } from "../media.js";
import { PreviewImage } from "./components/ui/image-preview.js";
import { isUuid } from "../../utils/uuid.js";

export interface OpenUiImageSource { threadId: string; source: AttachmentSource; fileNames?: ReadonlyMap<string, string> }
interface ImageResources {
  loader: AttachmentLoader;
  states: Map<string, LoadedAttachment>;
  rendered: (fileId: string) => () => void;
}
const ImageContext = createContext<ImageResources | null>(null);
const FileNamesContext = createContext<ReadonlyMap<string, string> | undefined>(undefined);

/** Observe the placeholder itself, before a private request or a blob URL exists. */
export function useFirstVisible<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || visible) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible]);
  return { ref, visible };
}

export function ImageProvider({ imageSource, onImagesRendered, children }: {
  imageSource?: OpenUiImageSource; onImagesRendered?: (ids: ReadonlySet<string>) => void; children: ReactNode;
}) {
  const [resources, setResources] = useState<ImageResources | null>(null);
  const threadId = imageSource?.threadId;
  const source = imageSource?.source;
  useEffect(() => {
    if (threadId === undefined || !source) { setResources(null); return; }
    const mounted = new Map<string, number>();
    const rendered = (fileId: string) => {
      mounted.set(fileId, (mounted.get(fileId) ?? 0) + 1);
      onImagesRendered?.(new Set(mounted.keys()));
      return () => {
        const count = (mounted.get(fileId) ?? 1) - 1;
        if (count) mounted.set(fileId, count); else mounted.delete(fileId);
        onImagesRendered?.(new Set(mounted.keys()));
      };
    };
    const loader = new AttachmentLoader(threadId, states => setResources({ loader, states, rendered }), source);
    setResources({ loader, states: new Map(), rendered });
    return () => { loader.dispose(); onImagesRendered?.(new Set()); };
  }, [threadId, source, onImagesRendered]);
  return <ImageContext.Provider value={resources}><FileNamesContext.Provider value={imageSource?.fileNames}>{children}</FileNamesContext.Provider></ImageContext.Provider>;
}

export function AuthenticatedImage({ source, alt, caption, className = "", language = "en", variant = "default" }: {
  source: string; alt: string; caption?: string; className?: string; language?: UiLanguage; variant?: "default" | "thumbnail";
}) {
  const thumbnail = variant === "thumbnail";
  const resources = useContext(ImageContext);
  const fileNames = useContext(FileNamesContext);
  const [failedUrl, setFailedUrl] = useState<string>();
  const { ref, visible } = useFirstVisible<HTMLElement>();
  const fileId = source.startsWith("file:") ? source.slice(5) : "";
  const valid = isUuid(fileId);
  const loader = resources?.loader;
  const rendered = resources?.rendered;
  const file = useMemo(() => ({ id: fileId, name: alt, size: 0, mimeType: null, caption: null }), [fileId, alt]);
  useEffect(() => { if (valid) return rendered?.(fileId); }, [rendered, valid, fileId]);
  useEffect(() => { if (visible && valid) loader?.load(file, "auto"); }, [loader, visible, valid, file]);
  const state = resources?.states.get(fileId);
  const url = state?.status === "ready" && imageMimeTypes.includes(state.mime ?? "") && state.url !== failedUrl ? state.url : undefined;
  const loading = Boolean(loader) && (!state || state.status === "loading");
  const needsSandbox = state?.status === "error" && state.needsSandbox;
  const failed = state?.status === "error" || state?.status === "ready" && !url;
  // Bytes that arrived but cannot be previewed (undecodable or not an image type) stay saveable; `download` never opens them.
  const undisplayable = state?.status === "ready" && !url ? state.url : undefined;
  const saveName = fileNames?.get(fileId) ?? alt;
  const t = sharedStrings(language);
  const saveText = t.save;
  const saveLabel = `${saveText}: ${alt}`;
  const retry = language === "en" ? "Try again" : t.retry;
  const sandbox = language === "ru" ? "Запустить рабочую среду и загрузить" : t.sandboxLoad;
  const verify = state?.status === "ready" ? state.verify : undefined;
  const save = state?.status === "ready" ? state.save : undefined;
  const fileError = state?.status === "error" && [deviceErrors.fileOffline, deviceErrors.fileMissing].find(error => error.en === state.error);
  const unavailable = fileError ? fileError[language] : { en: "Picture unavailable", ru: "Изображение недоступно", uk: "Зображення недоступне" }[language];
  return <figure ref={ref} className={`${thumbnail ? "m-0 size-full" : "m-0 grid min-w-0 gap-2"} ${className}`} data-file-image={valid ? fileId : undefined}>
    <PreviewImage language={language} verify={verify} save={save} url={url} name={saveName} alt={alt}>
      {url ? <img src={url} alt={alt} decoding="async" referrerPolicy="no-referrer" className={thumbnail ? "block size-full object-cover" : "block max-h-96 w-full rounded-lg object-contain"} onError={() => setFailedUrl(url)} />
        : <div className={thumbnail ? "grid size-full place-content-center justify-items-center gap-1 bg-kumo-tint" : "grid min-h-28 place-content-center justify-items-center gap-2 rounded-lg bg-kumo-tint px-4 py-5 text-center"}>
          <IconPhoto size={thumbnail ? 20 : 24} role="img" aria-label={alt} />{!thumbnail && <Text>{alt}</Text>}
          <span className={thumbnail ? "sr-only" : "text-sm text-kumo-subtle"}>{loading ? language === "en" ? "Loading picture…" : t.loadingImage : undisplayable ? t.previewUnavailable : unavailable}</span>
          <div className="flex flex-wrap justify-center gap-1">
            {undisplayable && <a href={undisplayable} download={saveName} onClick={downloadFromComputer(save)} className={`${buttonVariants({ variant: "secondary", size: "sm", shape: thumbnail ? "square" : "base" })} ${thumbnail ? "size-7 p-0" : ""}`}
              aria-label={saveLabel} title={saveLabel}><IconDownload size={16} aria-hidden="true" />{!thumbnail && saveText}</a>}
            {failed && !needsSandbox && loader && <Button type="button" variant="secondary" size="sm" className={thumbnail ? "size-7 p-0" : undefined} title={retry} aria-label={retry} onClick={() => loader.load(file, "download", true)}>{thumbnail ? <IconRefresh size={16} aria-hidden="true" /> : retry}</Button>}
            {needsSandbox && loader && <Button type="button" variant="secondary" size="sm" className={thumbnail ? "size-7 p-0" : undefined} title={sandbox} aria-label={sandbox} onClick={() => loader.load(file, "download", true, true)}>{thumbnail ? <IconPlayerPlay size={16} aria-hidden="true" /> : sandbox}</Button>}
          </div>
        </div>}
    </PreviewImage>
    {url && <a href={url} download={saveName} onClick={downloadFromComputer(save)} className="image-save" aria-label={saveLabel} title={t.saveImage}><IconDownload size={16} aria-hidden="true" /></a>}
    {caption && <figcaption className="text-sm text-kumo-subtle">{caption}</figcaption>}
  </figure>;
}

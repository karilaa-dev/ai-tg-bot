import { createContext, useContext, useEffect, useState } from "react";
import { IconPhoto, IconRefresh } from "@tabler/icons-react";
import type { AttachmentCache, AttachmentSource, LoadedAttachment } from "./attachments.js";
import { useFirstVisible } from "./authenticated-image.js";
import { FullImage, PreviewImage } from "./components/ui/image-preview.js";
import { sharedStrings, type UiLanguage } from "./i18n.js";

export const ToolImageSource = createContext<{ threadId: string; source: AttachmentSource & { cache: AttachmentCache } } | null>(null);

function usePicture(id: string, variant: "thumbnail" | "full", visible: boolean) {
  const origin = useContext(ToolImageSource);
  const [state, setState] = useState<LoadedAttachment>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!origin || !visible) return;
    const { source, threadId } = origin;
    const subscription = source.cache.subscribe(source, threadId, id, setState, variant);
    subscription.load(variant === "thumbnail" ? "auto" : "download", attempt > 0);
    return subscription.release;
  }, [origin, visible, id, variant, attempt]);
  return {
    url: state?.status === "ready" && state.mime === "image/webp" ? state.url : undefined,
    failed: state?.status === "error" || state?.status === "ready" && state.mime !== "image/webp",
    retry: () => retry(n => n + 1),
  };
}

type PictureProps = { id: string; language: UiLanguage; alt: string; name: string };

// This component mounts inside the existing full-screen viewer only after a click.
function ExpandedPicture(props: PictureProps) {
  const { url, failed, retry } = usePicture(props.id, "full", true);
  const t = sharedStrings(props.language);
  if (url) return <FullImage {...props} url={url} />;
  return <div className="image-viewer-status" role="status">
    {failed ? <button type="button" onClick={retry}>{t.retry}</button> : t.loadingImage}
  </div>;
}

function ToolThumbnail(props: PictureProps) {
  const { ref, visible } = useFirstVisible<HTMLDivElement>();
  const { url, failed, retry } = usePicture(props.id, "thumbnail", visible);
  const t = sharedStrings(props.language);
  return <div className="tool-thumbnail" ref={ref}>
    <PreviewImage {...props} url={url} expanded={<ExpandedPicture {...props} />}>
      {url ? <img src={url} alt={props.alt} decoding="async" />
        : failed ? <button type="button" aria-label={t.retry} title={t.retry} onClick={retry}><IconRefresh size={18} /></button>
        : <IconPhoto size={18} aria-label={t.loadingImage} />}
    </PreviewImage>
  </div>;
}

export function ToolPictures({ ids, label, language }: { ids: string[]; label: string; language: UiLanguage }) {
  return <div className="tool-pictures">
    {ids.map((id, index) => <ToolThumbnail key={id} id={id} language={language}
      alt={`${label} · ${index + 1}`} name={`preview-${index + 1}.webp`} />)}
  </div>;
}

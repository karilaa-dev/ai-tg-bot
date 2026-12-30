import { createContext, useContext, useEffect, useState } from "react";
import { IconDownload, IconPhoto, IconRefresh } from "@tabler/icons-react";
import { imageMimeTypes } from "../media.js";
import { AttachmentLoader, type AttachmentCache, type AttachmentSource, type LoadedAttachment } from "./attachments.js";
import { useFirstVisible } from "./authenticated-image.js";
import { FullImage, PreviewImage } from "./components/ui/image-preview.js";
import { localizeServerError, sharedStrings, type UiLanguage } from "./i18n.js";

export const ToolImageSource = createContext<{ threadId: string; source: AttachmentSource & { cache: AttachmentCache } } | null>(null);

function usePicture(id: string, variant: "thumbnail" | "full", visible: boolean) {
  const origin = useContext(ToolImageSource);
  const [state, setState] = useState<LoadedAttachment>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!origin || !visible) return;
    const { source, threadId } = origin;
    // Use the same verification and fresh-download behavior as PC attachments.
    const loader = new AttachmentLoader(threadId, states => setState(states.get(id)), {
      ...source, url: (thread, image) => source.url(thread, image, variant),
    });
    loader.observe({ id })?.load(variant === "thumbnail" && !attempt ? "auto" : "download", attempt > 0);
    return () => loader.dispose();
  }, [origin, visible, id, variant, attempt]);
  const picture = state?.status === "ready" && (state.verify ? imageMimeTypes.includes(state.mime) : state.mime === "image/webp")
    ? state : undefined;
  return {
    picture,
    failed: state?.status === "error" || state?.status === "ready" && !picture,
    error: state?.status === "error" ? state.error : undefined,
    retry: () => retry(n => n + 1),
  };
}

type PictureProps = { id: string; language: UiLanguage; alt: string; name: string };

// This component mounts inside the existing full-screen viewer only after a click.
function ExpandedPicture(props: PictureProps) {
  const { picture, failed, retry } = usePicture(props.id, "full", true);
  const t = sharedStrings(props.language);
  if (picture) return <FullImage {...props} url={picture.url} />;
  return <div className="image-viewer-status" role="status">
    {failed ? <button type="button" onClick={retry}>{t.retry}</button> : t.loadingImage}
  </div>;
}

function ToolThumbnail(props: PictureProps) {
  const { ref, visible } = useFirstVisible<HTMLDivElement>();
  const { picture, failed, error, retry } = usePicture(props.id, "thumbnail", visible);
  const [failedUrl, setFailedUrl] = useState<string>();
  const url = picture?.url !== failedUrl ? picture?.url : undefined;
  const t = sharedStrings(props.language);
  const manual = error === "Load this attachment manually.";
  const action = manual ? t.loadImage : t.retry;
  const title = error ? localizeServerError(error, props.language) : t.previewUnavailable;
  const caption = props.id.startsWith("pc-snapshot-") ? t.savedComputerImage
    : props.id.startsWith("pc-file-") ? t.currentComputerImage : undefined;
  // Only cloud previews have a separate full-sized image. Decrypted PC bytes
  // already contain the original and stay available only while subscribed.
  const name = `${props.name}.${picture?.mime.split("/")[1] ?? "webp"}`;
  let expanded;
  if (url && !picture?.verify) expanded = <ExpandedPicture {...props} name={name} />;
  else if (url && caption) expanded = <>
    <FullImage {...props} name={name} url={url} save={picture?.save} />
    <p className="px-3 pt-2 text-center text-sm">{caption}</p>
  </>;
  return <>
    <div className="tool-thumbnail" ref={ref}>
      <PreviewImage {...props} name={name} url={url} verify={picture?.verify} save={picture?.save} expanded={expanded}>
        {url ? <img src={url} alt={props.alt} decoding="async" onError={() => setFailedUrl(url)} />
          : failed || picture ? <button type="button" aria-label={action} title={title} onClick={retry}>
            {manual ? <IconDownload size={18} /> : <IconRefresh size={18} />}
          </button>
          : <IconPhoto size={18} aria-label={t.loadingImage} />}
      </PreviewImage>
    </div>
    {caption && <span className="min-w-28 flex-1 self-center text-xs text-kumo-subtle">{caption}</span>}
  </>;
}

export function ToolPictures({ ids, label, language }: { ids: string[]; label: string; language: UiLanguage }) {
  return <div className="tool-pictures">
    {ids.map((id, index) => <ToolThumbnail key={id} id={id} language={language}
      alt={`${label} · ${index + 1}`} name={`preview-${index + 1}`} />)}
  </div>;
}

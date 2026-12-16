import { createContext, useContext, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconChevronLeft, IconChevronRight, IconDownload, IconX } from "@tabler/icons-react";
import { sharedStrings, type UiLanguage } from "../../i18n.js";

type Viewer = { open(): void; stage: HTMLDivElement | null };
type Gallery = { index: number; count: number; select(index: number): void; focusTab(index: number): void };

// The gallery owns one dialog across slide changes. Only the selected slide
// supplies its image, using the same private blob and recovery actions as inline.
export const GalleryViewer = createContext<Viewer | null>(null);

export function useImageViewer(language: UiLanguage, gallery?: Gallery) {
  const [expanded, setExpanded] = useState(false);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  return {
    viewer: { open: () => setExpanded(true), stage },
    dialog: expanded && createPortal(
      <ImageDialog language={language} gallery={gallery} stage={setStage} close={() => setExpanded(false)} />,
      document.body,
    ),
  };
}

export function PreviewImage({ language, url, alt, name, children, fallback }: {
  language: UiLanguage; url?: string; alt: string; name: string; children: ReactNode; fallback?: ReactNode;
}) {
  const gallery = useContext(GalleryViewer);
  const single = useImageViewer(language);
  const { open, stage } = gallery ?? single.viewer;
  const t = sharedStrings(language);
  return <>
    {url ? <button type="button" className="image-preview-trigger" aria-haspopup="dialog" aria-label={`${t.openImage} — ${alt || name}`} onClick={open}>
      {children}
    </button> : children}
    {single.dialog}
    {stage && createPortal(url ? <>
      <img key={url} alt={alt} src={url} draggable={false} />
      <a className="image-viewer-save" href={url} download={name} aria-label={t.saveImage} title={t.saveImage}><IconDownload /></a>
    </> : <div className="image-viewer-status">{fallback ?? children}</div>, stage)}
  </>;
}

function ImageDialog({ language, gallery, stage, close }: {
  language: UiLanguage; gallery?: Gallery; stage(node: HTMLDivElement | null): void; close(): void;
}) {
  const t = sharedStrings(language);
  const ref = useRef<HTMLDialogElement>(null);
  const move = (by: number) => {
    if (gallery) gallery.select((gallery.index + by + gallery.count) % gallery.count);
  };
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    event.stopPropagation();
    if (!gallery || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    switch (event.key) {
      case "ArrowLeft": move(-1); break;
      case "ArrowRight": move(1); break;
      case "Home": gallery.select(0); break;
      case "End": gallery.select(gallery.count - 1); break;
      default: return;
    }
    event.preventDefault();
  });
  const swipe = useEffectEvent(move);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    // Listen on the DOM ancestors of both portals, including Save and recovery controls.
    const controller = new AbortController();
    const options = { signal: controller.signal, passive: true };
    const surface = dialog.querySelector<HTMLDivElement>(".image-viewer-stage")!;
    let start: Touch | undefined;
    dialog.addEventListener("keydown", onKeyDown, { signal: controller.signal });
    surface.addEventListener("touchstart", ({ touches }) => {
      start = touches.length === 1 ? touches[0] : undefined;
    }, options);
    surface.addEventListener("touchcancel", () => { start = undefined; }, options);
    surface.addEventListener("touchend", ({ changedTouches }) => {
      const origin = start;
      start = undefined;
      const end = changedTouches[0];
      if (!origin || !end || (window.visualViewport?.scale ?? 1) > 1) return;
      const dx = end.clientX - origin.clientX;
      const dy = end.clientY - origin.clientY;
      if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.5) swipe(dx < 0 ? 1 : -1);
    }, options);
    return () => {
      controller.abort();
      dialog.close();
    };
  }, []);
  useLayoutEffect(() => {
    // The selected slide can take the focused Save or Load button with it.
    if (document.activeElement === document.body) ref.current?.focus({ preventScroll: true });
  }, [gallery?.index]);
  return <dialog ref={ref} className="image-viewer" aria-label={t.imagePreview}
    onClose={event => {
      if (event.currentTarget.open) return;
      close();
      // Switching slides can unmount the trigger that the dialog would normally focus.
      if (gallery && (document.activeElement === document.body || event.currentTarget.contains(document.activeElement))) {
        gallery.focusTab(gallery.index);
      }
    }}>
    <form method="dialog">
      <button type="submit" aria-label={t.closePreview} title={t.closePreview}><IconX /></button>
    </form>
    <div className="image-viewer-stage" ref={stage}
      onClick={event => { if (event.target === event.currentTarget) ref.current?.close(); }} />
    {gallery && <div className="image-viewer-nav">
      <button type="button" onClick={() => move(-1)} aria-label={t.previousPhoto}><IconChevronLeft /></button>
      <span aria-live="polite" aria-atomic="true">{gallery.index + 1} / {gallery.count}</span>
      <button type="button" onClick={() => move(1)} aria-label={t.nextPhoto}><IconChevronRight /></button>
    </div>}
  </dialog>;
}

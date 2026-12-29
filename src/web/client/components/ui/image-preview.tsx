import { downloadFromComputer } from "../../attachments.js";
import { createContext, useContext, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconChevronLeft, IconChevronRight, IconDownload, IconMinus, IconPlus, IconRotateClockwise, IconX } from "@tabler/icons-react";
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

export function PreviewImage({ language, url, alt, name, children, fallback, expanded, verify, save }: {
  language: UiLanguage; url?: string; alt: string; name: string; children: ReactNode; fallback?: ReactNode; expanded?: ReactNode; verify?: () => Promise<boolean>; save?: (name: string) => void;
}) {
  const gallery = useContext(GalleryViewer);
  const single = useImageViewer(language);
  const { open, stage } = gallery ?? single.viewer;
  const t = sharedStrings(language);
  return <>
    {url ? <button type="button" className="image-preview-trigger" aria-haspopup="dialog" aria-label={`${t.openImage} — ${alt || name}`} onClick={() => { if (verify) void verify().then(ok => { if (ok) open(); }); else open(); }}>
      {children}
    </button> : children}
    {single.dialog}
    {stage && createPortal(expanded ?? (url ? <FullImage url={url} name={name} save={save} alt={alt} language={language} />
      : <div className="image-viewer-status">{fallback ?? children}</div>), stage)}
  </>;
}

export function FullImage({ url, alt, name, language, save }: { url: string; alt: string; name: string; language: UiLanguage; save?: (name: string) => void }) {
  const t = sharedStrings(language);
  return <>
    <ViewerImage key={url} url={url} alt={alt} language={language} />
    <a className="image-viewer-save" href={url} download={name} onClick={downloadFromComputer(save)} aria-label={t.saveImage} title={t.saveImage}><IconDownload /></a>
  </>;
}

const initialView = { zoom: 1, x: 0, y: 0 };
const zoomSteps = [1, 1.5, 2, 3, 4, 6, 8];
const maxZoom = zoomSteps.at(-1)!;

function ViewerImage({ url, alt, language }: { url: string; alt: string; language: UiLanguage }) {
  const t = sharedStrings(language);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [ratio, setRatio] = useState(0);
  const [rotation, setRotation] = useState(0);
  const [view, setView] = useState(initialView);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize(entry.contentRect));
    observer.observe(frame.current!);
    return () => observer.disconnect();
  }, []);

  // Size the element to the actual picture so the empty margins remain clickable.
  const sideways = rotation % 180 !== 0;
  const aspect = sideways && ratio ? 1 / ratio : ratio;
  const width = Math.min(size.width, size.height * aspect);
  const height = aspect ? width / aspect : 0;
  function constrain({ zoom, x, y }: typeof initialView) {
    const maxX = Math.max(0, (width * zoom - size.width) / 2);
    const maxY = Math.max(0, (height * zoom - size.height) / 2);
    return { zoom, x: Math.max(-maxX, Math.min(maxX, x)), y: Math.max(-maxY, Math.min(maxY, y)) };
  }
  const { zoom, x, y } = constrain(view);
  function zoomTo(target: (current: number) => number, anchorX = 0, anchorY = 0) {
    setView(current => {
      const next = Math.max(1, Math.min(maxZoom, target(current.zoom)));
      const scale = next / current.zoom;
      const offset = constrain(current);
      return constrain({ zoom: next, x: anchorX + (offset.x - anchorX) * scale, y: anchorY + (offset.y - anchorY) * scale });
    });
  }

  return <>
    <div className="image-viewer-frame" ref={frame}>
      <img alt={alt} src={url} draggable={false} data-zoomed={zoom > 1 || undefined}
        onLoad={({ currentTarget }) => setRatio(currentTarget.naturalWidth / currentTarget.naturalHeight)}
        style={{ width: sideways ? height : width, rotate: `${rotation}deg`, scale: zoom, translate: `${x}px ${y}px` }}
        onWheel={event => {
          if (event.ctrlKey || event.metaKey || !event.deltaY) return;
          const rect = frame.current!.getBoundingClientRect();
          const delta = event.deltaMode === 0 ? event.deltaY : event.deltaY * 16;
          zoomTo(current => current * Math.exp(-delta * 0.002), event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
        }}
        onPointerDown={event => {
          if (zoom === 1 || !event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { x: event.clientX - x, y: event.clientY - y };
        }}
        onPointerMove={event => {
          if (!drag.current || !event.isPrimary) return;
          setView(constrain({ zoom, x: event.clientX - drag.current.x, y: event.clientY - drag.current.y }));
        }}
        onLostPointerCapture={() => { drag.current = null; }} />
    </div>
    <div className="image-viewer-tools">
      <button type="button" aria-label={t.zoomOut} title={t.zoomOut} disabled={zoom === 1}
        onClick={() => zoomTo(current => zoomSteps.findLast(step => step < current) ?? 1)}><IconMinus /></button>
      <button type="button" className="image-viewer-reset" aria-label={`${t.resetView} (${Math.round(zoom * 100)}%)`} title={t.resetView}
        onClick={() => { setView(initialView); setRotation(0); }}>
        {Math.round(zoom * 100)}%
      </button>
      <button type="button" aria-label={t.zoomIn} title={t.zoomIn} disabled={zoom === maxZoom}
        onClick={() => zoomTo(current => zoomSteps.find(step => step > current) ?? maxZoom)}><IconPlus /></button>
      <button type="button" aria-label={t.rotateImage} title={t.rotateImage} onClick={() => {
        setRotation((rotation + 90) % 360);
        setView({ zoom, x: 0, y: 0 });
      }}><IconRotateClockwise /></button>
    </div>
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
    let pressedOutside = false;
    dialog.addEventListener("keydown", onKeyDown, { signal: controller.signal });
    // The dialog fills the viewport, so the margins are inside its bounds.
    surface.addEventListener("pointerdown", event => { pressedOutside = event.target === surface; }, options);
    surface.addEventListener("click", event => {
      if (pressedOutside && event.target === surface) dialog.close();
    }, options);
    surface.addEventListener("touchstart", ({ touches }) => {
      start = touches.length === 1 && !surface.querySelector("[data-zoomed]") ? touches[0] : undefined;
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
  return <dialog ref={ref} className="image-viewer" aria-label={t.imagePreview} closedby="any"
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
    <div className="image-viewer-stage" ref={stage} />
    {gallery && <div className="image-viewer-nav">
      <button type="button" onClick={() => move(-1)} aria-label={t.previousPhoto}><IconChevronLeft /></button>
      <span aria-live="polite" aria-atomic="true">{gallery.index + 1} / {gallery.count}</span>
      <button type="button" onClick={() => move(1)} aria-label={t.nextPhoto}><IconChevronRight /></button>
    </div>}
  </dialog>;
}

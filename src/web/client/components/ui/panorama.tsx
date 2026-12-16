import { useContext, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import type { UiImage } from "../../../../openui/library.js";
import { AuthenticatedImage } from "../../authenticated-image.js";
import { LanguageContext } from "../../openui-language.js";
import { sharedStrings, type UiLanguage } from "../../i18n.js";
import { GalleryViewer, useImageViewer } from "./image-preview.js";

export function Panorama({ pictures }: { pictures: Array<ReturnType<typeof UiImage.props.parse>> }) {
  const language = useContext(LanguageContext);
  return <PhotoGallery language={language} slides={pictures.map((picture, i) => {
    const day = /^(.*?\d+)\s+·\s+(.+)$/u.exec(picture.alt);
    return {
      key: String(i), title: picture.alt, caption: picture.caption || picture.alt,
      panel: <AuthenticatedImage {...picture} caption="" language={language} />,
      tab: <><small>{day?.[1] ?? `${i + 1} / ${pictures.length}`}</small><span>{day?.[2] ?? picture.alt}</span></>,
    };
  })} />;
}

interface Slide { key: string; title: string; panel: ReactNode; tab: ReactNode; caption?: string }

export function PhotoGallery({ slides, language, thumbnails = false }: {
  slides: Slide[]; language: UiLanguage; thumbnails?: boolean;
}) {
  const [selectedKey, setSelectedKey] = useState(slides[0]?.key);
  const selected = Math.max(0, slides.findIndex(slide => slide.key === selectedKey));
  const id = useId();
  const tabs = useRef<HTMLDivElement>(null);
  const count = slides.length;
  const select = (index: number) => setSelectedKey(slides[index]!.key);
  function focusTab(index: number) {
    const target = tabs.current?.children[index];
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }
  const { viewer, dialog } = useImageViewer(language, count > 1 ? { index: selected, count, select, focusTab } : undefined);
  const move = (delta: number) => select((selected + delta + count) % count);
  // The photo arrows also change tabs. Scroll just the strip, never the conversation.
  useLayoutEffect(() => {
    const strip = tabs.current;
    const tab = strip?.children[selected];
    if (!strip || !(tab instanceof HTMLElement)) return;
    const left = tab.offsetLeft;
    const right = left + tab.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
  }, [selected, count]);
  function handleKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = (index + 1) % count; break;
      case "ArrowLeft": next = (index + count - 1) % count; break;
      case "Home": next = 0; break;
      case "End": next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    select(next);
    focusTab(next);
  }

  const t = sharedStrings(language);
  const previous = <button type="button" aria-label={t.previousPhoto} onClick={() => move(-1)}><IconChevronLeft size={18} /></button>;
  const next = <button type="button" aria-label={t.nextPhoto} onClick={() => move(1)}><IconChevronRight size={18} /></button>;
  return <div className={thumbnails ? "reply-panorama file-gallery" : "reply-panorama"}>
    <div className="reply-slides">
      {/* OpenUI must keep every private file registered. Ordinary files load via their visible thumbnails. */}
      {slides.map(({ key, panel }, i) => <div key={key} role="tabpanel" id={`${id}-slide-${i}`} aria-labelledby={`${id}-tab-${i}`} inert={i !== selected}>
        {(!thumbnails || i === selected) && <GalleryViewer.Provider value={i === selected ? viewer : null}>{panel}</GalleryViewer.Provider>}
      </div>)}
      {!thumbnails && <>{previous}{next}</>}
    </div>
    {thumbnails && previous}
    <div ref={tabs} role="tablist" aria-label={language === "uk" ? "Фотографії" : language === "ru" ? "Фотографии" : "Photos"}>
      {slides.map(({ key, title, tab }, i) =>
        <button key={key} type="button" role="tab" aria-selected={selected === i}
          id={`${id}-tab-${i}`} aria-controls={`${id}-slide-${i}`} tabIndex={selected === i ? 0 : -1}
          onClick={() => select(i)} onKeyDown={event => handleKey(event, i)} title={title} aria-label={thumbnails ? title : undefined}>
          {tab}
        </button>)}
    </div>
    {thumbnails && next}
    {thumbnails && <span className="sr-only" aria-live="polite">{selected + 1} / {count} · {slides[selected]?.title}</span>}
    {slides[selected]?.caption && <p aria-live="polite">{slides[selected].caption}</p>}
    {dialog}
  </div>;
}

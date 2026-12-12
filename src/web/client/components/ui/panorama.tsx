import { useContext, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import type { UiImage } from "../../../../openui/library.js";
import { AuthenticatedImage } from "../../authenticated-image.js";
import { LanguageContext } from "../../openui-language.js";

/** Overlap the slides so all their private file references stay registered while the gallery is mounted. */
export function Panorama({ pictures }: { pictures: Array<ReturnType<typeof UiImage.props.parse>> }) {
  const language = useContext(LanguageContext);
  const [selected, setSelected] = useState(0);
  const id = useId();
  const tabs = useRef<HTMLDivElement>(null);
  const count = pictures.length;
  const move = (delta: number) => setSelected(index => (index + delta + count) % count);
  // The photo arrows also change tabs. Scroll just the strip, never the conversation.
  useLayoutEffect(() => {
    const strip = tabs.current;
    const tab = strip?.children[selected];
    if (!strip || !(tab instanceof HTMLElement)) return;
    const left = tab.offsetLeft;
    const right = left + tab.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
  }, [selected]);
  function handleKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = (index + 1) % count; break;
      case "ArrowLeft": next = (index + count - 1) % count; break;
      case "Home": next = 0; break;
      case "End": next = count - 1; break;
      default: return;
    }
    event.preventDefault();
    setSelected(next);
    const target = tabs.current?.children[next];
    if (target instanceof HTMLElement) target.focus({ preventScroll: true });
  }

  return <div className="reply-panorama">
    <div className="reply-slides">
      {pictures.map((picture, i) => <div key={i} role="tabpanel" id={`${id}-slide-${i}`} aria-labelledby={`${id}-tab-${i}`} inert={i !== selected}>
        <AuthenticatedImage {...picture} caption="" language={language} />
      </div>)}
      <button type="button" aria-label={language === "ru" ? "Предыдущее фото" : "Previous photo"} onClick={() => move(-1)}><IconChevronLeft size={18} /></button>
      <button type="button" aria-label={language === "ru" ? "Следующее фото" : "Next photo"} onClick={() => move(1)}><IconChevronRight size={18} /></button>
    </div>
    <div ref={tabs} role="tablist" aria-label={language === "ru" ? "Фотографии" : "Photos"}>
      {pictures.map(({ alt }, i) => {
        const day = /^(.*?\d+)\s+·\s+(.+)$/u.exec(alt);
        return <button key={i} type="button" role="tab" aria-selected={selected === i}
          id={`${id}-tab-${i}`} aria-controls={`${id}-slide-${i}`} tabIndex={selected === i ? 0 : -1}
          onClick={() => setSelected(i)} onKeyDown={event => handleKey(event, i)} title={alt}>
          <small>{day?.[1] ?? `${i + 1} / ${count}`}</small>
          <span>{day?.[2] ?? alt}</span>
        </button>;
      })}
    </div>
    <p aria-live="polite">{pictures[selected]?.caption || pictures[selected]?.alt}</p>
  </div>;
}

import { useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconArrowUp, IconCheck, IconChevronLeft, IconChevronRight, IconPencil } from "@tabler/icons-react";
import { answerValues, formatAnswers } from "../../../application/answers.js";
import type { QuestionItem } from "../../../application/question.js";
import { resolveOpenUiLanguage } from "../../../openui/language.js";
import type { WebMessage } from "../../types.js";
import { chatStrings } from "./strings.js";

export function QuestionCard({ questionKey, items, progress, send }: {
  questionKey: string; items: QuestionItem[]; progress?: WebMessage["questionProgress"];
  send: (answer: string, values?: string[]) => void;
}) {
  // Keep the question pending for other clients, even when this tab reloads.
  const storageKey = `chat-question-dismissed:${questionKey}`;
  const [dismissed, setDismissed] = useState(() => {
    try { return sessionStorage.getItem(storageKey) === "1"; } catch { return false; }
  });
  function dismiss() {
    setDismissed(true);
    try { sessionStorage.setItem(storageKey, "1"); } catch { /* Storage can be disabled. */ }
  }

  const t = chatStrings(resolveOpenUiLanguage(items.map(item => item.title).join(" ")));
  const heading = useRef<HTMLHeadingElement>(null);
  // Follow Telegram until the first local edit. A polling refresh must
  // never overwrite text the user is currently typing on the website.
  const [local, setLocal] = useState<WebMessage["questionProgress"]>();
  const state = local ?? progress ?? { step: 0, selected: items.map(() => [] as number[]), custom: items.map(() => "") };
  const { step, selected, custom } = state;
  const [writing, setWriting] = useState(false);
  if (dismissed) return null;
  const { title, choices, multiple } = items[step];
  const batch = items.length > 1;
  const last = step === items.length - 1;
  const showInput = !choices.length || writing || !!custom[step];
  const scale = choices.length > 1 && choices.every(({ label, description }) => !description && /^\d{1,3}$/.test(label));
  const showNext = last ? batch || multiple || showInput : multiple || showInput || selected[step].length > 0;
  const answered = Boolean(selected[step].length || custom[step].trim());

  function move(index: number, next = state) {
    setWriting(false);
    setLocal({ ...next, step: index });
    heading.current?.focus({ preventScroll: true });
  }

  function choose(index: number) {
    if (!batch && !multiple) return send(choices[index].label);
    const next = {
      step,
      custom: multiple ? custom : custom.map((text, i) => i === step ? "" : text),
      selected: selected.map((value, i) => i !== step ? value
        : !multiple ? [index] : value.includes(index) ? value.filter(n => n !== index) : [...value, index]),
    };
    if (!multiple && !last) return move(step + 1, next);
    if (!multiple) setWriting(false);
    setLocal(next);
  }

  return <section className="chat-question-choices" aria-label={title}>
    <h3 tabIndex={-1} ref={heading} aria-live="polite">
      {batch && <span className="chat-question-step">{step + 1} / {items.length}</span>}
      {title}
    </h3>
    {multiple && <p className="chat-question-hint">{t.questionMultiple}</p>}
    <div className={scale ? "chat-question-scale" : "chat-question-options"}>
      {choices.map(({ label, description }, index) => {
        const checked = selected[step].includes(index);
        return <Button key={index} variant="secondary" className="chat-question-option"
          aria-pressed={batch || multiple ? checked : undefined} onClick={() => choose(index)}>
          <span>{label}{description && <span className="chat-question-note">{description}</span>}</span>
          {!scale && (batch || multiple ? <span aria-hidden="true" className="chat-question-mark" data-multiple={multiple}>
            {checked && <IconCheck size={14} />}
          </span> : <IconChevronRight aria-hidden="true" size={16} />)}
        </Button>;
      })}
    </div>
    {showInput && <textarea key={step} rows={2} aria-label={t.questionCustom} placeholder={t.questionCustom}
      autoFocus={writing} value={custom[step]} onChange={event => {
        setLocal({
          step, custom: custom.map((text, i) => i === step ? event.target.value : text),
          selected: multiple ? selected : selected.map((value, i) => i === step ? [] : value),
        });
      }} />}
    <div className="chat-question-nav">
      {step > 0 && <Button variant="ghost" onClick={() => move(step - 1)}><IconChevronLeft size={16} aria-hidden="true" />{t.questionBack}</Button>}
      {!showInput && <Button className="chat-question-custom" variant="ghost" onClick={() => { setLocal(state); setWriting(true); }}>
        <IconPencil size={16} aria-hidden="true" />{t.questionCustom}
      </Button>}
      <Button variant="ghost" onClick={dismiss}>{t.questionDecline}</Button>
      {showNext && (last ? <Button variant="primary" disabled={!answered} onClick={() => send(formatAnswers(items, selected, custom),
        !batch && multiple ? answerValues(items[0], selected[0], custom[0]) : undefined)}>
        {t.questionSend}<IconArrowUp size={16} aria-hidden="true" />
      </Button> : <Button variant="primary" disabled={!answered} onClick={() => move(step + 1)}>
        {t.questionNext}<IconChevronRight size={16} aria-hidden="true" />
      </Button>)}
    </div>
  </section>;
}

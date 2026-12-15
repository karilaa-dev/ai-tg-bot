import { useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconArrowUp, IconCheck, IconChevronLeft, IconChevronRight, IconPencil } from "@tabler/icons-react";
import { formatAnswers } from "../../../application/answers.js";
import type { QuestionItem } from "../../../application/question.js";
import { useChatStrings } from "./strings.js";

export function QuestionCard({ items, send }: { items: QuestionItem[]; send: (answer: string) => void }) {
  const t = useChatStrings();
  const heading = useRef<HTMLHeadingElement>(null);
  const [step, setStep] = useState(0);
  const [selected, setSelected] = useState(() => items.map(() => [] as number[]));
  const [custom, setCustom] = useState(() => items.map(() => ""));
  const [writing, setWriting] = useState(false);
  const { title, choices, multiple } = items[step];
  const batch = items.length > 1;
  const last = step === items.length - 1;
  const showInput = !choices.length || writing || !!custom[step];
  const scale = choices.length > 1 && choices.every(({ label, description }) => !description && /^\d{1,3}$/.test(label));
  const answer = formatAnswers(items, selected, custom);

  function move(index: number) {
    setWriting(false);
    setStep(index);
    heading.current?.focus({ preventScroll: true });
  }

  function choose(index: number) {
    if (!batch && !multiple) return send(choices[index].label);
    if (!multiple) {
      setCustom(custom.map((text, i) => i === step ? "" : text));
      setWriting(false);
    }
    setSelected(selected.map((value, i) => i !== step ? value
      : value.includes(index) ? value.filter(n => n !== index) : multiple ? [...value, index] : [index]));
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
        setCustom(custom.map((text, i) => i === step ? event.target.value : text));
        if (!multiple) setSelected(selected.map((value, i) => i === step ? [] : value));
      }} />}
    <div className="chat-question-nav">
      {step > 0 && <Button variant="ghost" onClick={() => move(step - 1)}><IconChevronLeft size={16} aria-hidden="true" />{t.questionBack}</Button>}
      {!showInput && <Button className="chat-question-custom" variant="ghost" onClick={() => setWriting(true)}>
        <IconPencil size={16} aria-hidden="true" />{t.questionCustom}
      </Button>}
      {(batch || multiple || showInput) && (last ? <Button variant="primary" disabled={!answer} onClick={() => send(answer)}>
        {t.questionSend}<IconArrowUp size={16} aria-hidden="true" />
      </Button> : <Button variant="primary" onClick={() => move(step + 1)}>
        {t.questionNext}<IconChevronRight size={16} aria-hidden="true" />
      </Button>)}
    </div>
  </section>;
}

import { Loader } from "@cloudflare/kumo/components/loader";
import { IconAlertCircle, IconBrain, IconChevronRight, IconPhoto } from "@tabler/icons-react";
import { toolGroupLabel, toolIcon, toolLabel, liveToolLabel } from "./tool-labels.js";
import { memo, useEffect, useId, useMemo, useState } from "react";
import type { ToolActivity, ToolCallDetail, ToolPayload } from "../../ai/toolActivity.js";
import type { WebThreadActivity } from "../types.js";
import { CodeBlock } from "./components/ui/code-block.js";
import { ToolPictures } from "./tool-images.js";
import { RichText } from "./rich-text.js";

import { plural, type UiLanguage as Language } from "./i18n.js";
export { toolLabel } from "./tool-labels.js";
const labels = {
  en: {
    workingFor: (time: string) => `Working for ${time}`, thought: "Thought",
    region: "Thinking and tool details", images: "Images", args: "Arguments", result: "Result", truncated: "Showing a shortened result",
    omitted: "Additional calls omitted", succeeded: "Completed", error: "Failed", blocked: "Blocked", attempt: "Unsuccessful", cancelled: "Cancelled", running: "Running", command: "Command",
    stdout: "Output", stderr: "Error output", details: "Details", seconds: "s", ms: "ms",
    thoughts: "Thoughts", thinkingNow: "Thinking", queued: "Waiting to start", finishing: "Finishing up", stopping: "Stopping", interrupted: "Interrupted",
    thoughtFor: (time: string) => `Thought for ${time}`, workedFor: (time: string) => `Worked for ${time}`, answeredIn: (time: string) => `Answered in ${time}`,
    stopped: "Stopped", stoppedAfter: (time: string) => `Stopped after ${time}`, queuedAhead: (count: number) => `${count} ahead`,
  },
  uk: {
    workingFor: (time: string) => `Працюю ${time}`, thought: "Міркування",
    region: "Міркування й інструменти", images: "Зображення", args: "Аргументи", result: "Результат", truncated: "Показано скорочений результат",
    omitted: "Інші виклики приховано", succeeded: "Виконано", error: "Помилка", blocked: "Перешкода", attempt: "Не вдалося", cancelled: "Скасовано", running: "Виконується", command: "Команда",
    stdout: "Вивід", stderr: "Вивід помилок", details: "Подробиці", seconds: "с", ms: "мс",
    thoughts: "Міркування", thinkingNow: "Думаю", queued: "У черзі", finishing: "Завершую", stopping: "Зупиняю", interrupted: "Перервано",
    thoughtFor: (time: string) => `Час на роздуми — ${time}`, workedFor: (time: string) => `Виконано за ${time}`, answeredIn: (time: string) => `Відповідь за ${time}`,
    stopped: "Зупинено", stoppedAfter: (time: string) => `Зупинено через ${time}`, queuedAhead: (count: number) => `попереду — ${count}`,
  },
  ru: {
    workingFor: (time: string) => `Работаю ${time}`, thought: "Рассуждение",
    region: "Рассуждения и инструменты", images: "Изображения", args: "Аргументы", result: "Результат", truncated: "Показан сокращённый результат",
    omitted: "Другие вызовы не показаны", succeeded: "Выполнено", error: "Ошибка", blocked: "Помеха", attempt: "Не удалось", cancelled: "Отменено", running: "Выполняется", command: "Команда",
    stdout: "Вывод", stderr: "Вывод ошибок", details: "Подробности", seconds: "с", ms: "мс",
    thoughts: "Рассуждения", thinkingNow: "Думаю", queued: "Ожидает очереди", finishing: "Завершаю", stopping: "Останавливаю", interrupted: "Прервано",
    thoughtFor: (time: string) => `Обдумано за ${time}`, workedFor: (time: string) => `Готово за ${time}`, answeredIn: (time: string) => `Ответ за ${time}`,
    stopped: "Остановлено", stoppedAfter: (time: string) => `Остановлено через ${time}`, queuedAhead: (count: number) => `впереди: ${count}`,
  },
};

function callCount(count: number, language: Language): string {
  if (language === "en") return `${count} tool ${count === 1 ? "call" : "calls"}`;
  const suffix = plural(language, count, language === "uk"
    ? { one: "виклик інструмента", few: "виклики інструментів", many: "викликів інструментів" }
    : { one: "вызов инструмента", few: "вызова инструментов", many: "вызовов инструментов" });
  return `${count} ${suffix}`;
}

/** Whole seconds under a minute, then minutes and seconds: "8s", "1m 12s". */
function formatElapsed(ms: number, language: Language): string {
  const total = ms > 0 ? Math.max(1, Math.round(ms / 1_000)) : 0;
  const [h, m, s] = { en: ["h", "m", "s"], ru: [" ч", " мин", " с"], uk: [" год", " хв", " с"] }[language];
  if (total < 60) return `${total}${s}`;
  const minutes = Math.floor(total / 60), seconds = total % 60;
  if (minutes < 60) return `${minutes}${m}${seconds ? ` ${seconds}${s}` : ""}`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return `${hours}${h}${rest ? ` ${rest}${m}` : ""}`;
}

const LEGACY_COUNTERS = /^(?:Tool calls|Вызовы инструментов|Виклики інструментів): (\d+)(?: · (?:Reasoning blocks|Блоков рассуждений|Блоки міркувань): \d+)?(?:\r?\n\r?\n|$)/;

export type ChainStep = { kind: "reasoning"; key: string; text: string; summary?: boolean } | { kind: "tool"; key: string; call: ToolCallDetail };

/** Reasoning and tool calls in the order they happened. Calls saved before ordering was recorded follow all reasoning. */
export function chainSteps(activity: ToolActivity | undefined, thinking: string | null | undefined): { steps: ChainStep[]; legacyCalls: number } {
  if (activity && (activity.calls.length || activity.summaryIndices?.length)) {
    const steps: ChainStep[] = [];
    const reasoning = activity.reasoning;
    let used = 0;
    const take = (until: number) => {
      for (; used < Math.min(until, reasoning.length); used++) if (reasoning[used]!.trim()) {
        steps.push({ kind: "reasoning", key: `r${used}`, text: reasoning[used]!, summary: activity.summaryIndices?.includes(used) });
      }
    };
    for (const call of activity.calls) {
      take(call.reasoningBefore ?? reasoning.length);
      steps.push({ kind: "tool", key: call.id, call });
    }
    take(reasoning.length);
    return { steps, legacyCalls: 0 };
  }
  if (!thinking?.trim()) return { steps: [], legacyCalls: 0 };
  // Older summaries begin with localized counters; their remaining text is one reasoning step.
  const counters = LEGACY_COUNTERS.exec(thinking);
  const content = counters ? thinking.slice(counters[0].length) : thinking;
  return { steps: content.trim() ? [{ kind: "reasoning", key: "r0", text: content }] : [], legacyCalls: counters ? Number(counters[1]) : 0 };
}

/** The first line of a reasoning summary, without Markdown emphasis, as a one-line preview. */
function headline(text: string): string {
  const line = text.trim().split("\n").find(row => row.trim()) ?? "";
  return line.replace(/^#+\s*/, "").replace(/[*_`]+/g, "").trim();
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

export interface LiveChainState {
  state: WebThreadActivity["state"];
  /** When generation started, from the server or when this tab first saw the turn. */
  startedAt: number;
  queuedTurns: number;
}

/**
 * One collapsible line for the assistant's work: "Thought for 12s" when finished, a live
 * "Thinking · 14s" with the current step while generating. Expanding shows reasoning and
 * tool calls as a single chronological chain; each call opens to its arguments and result.
 */
export function ResponseChain({ activity, thinking, language, durationMs = null, stopped = false, live = null, defaultOpen = false, grouped = false, answering = false }: {
  activity?: ToolActivity;
  thinking?: string | null;
  language: Language;
  durationMs?: number | null;
  stopped?: boolean;
  live?: LiveChainState | null;
  defaultOpen?: boolean;
  grouped?: boolean;
  answering?: boolean;
}) {
  const t = labels[language];
  const panelId = useId();
  const [open, setOpen] = useState(defaultOpen);
  const ticking = Boolean(live && live.state !== "queued" && live.state !== "interrupted");
  const now = useNow(ticking);
  const { steps, legacyCalls } = useMemo(() => chainSteps(activity, thinking), [activity, thinking]);
  const calls = activity?.calls.length ?? 0;
  const omitted = activity?.omittedCalls ?? 0;
  const expandable = steps.length > 0 || omitted > 0;
  const elapsed = ticking && live ? Math.max(0, now - live.startedAt) : durationMs;

  // Keep the public updates visible while work is in progress. The first answer
  // text replaces this live list with the same closed disclosure as saved replies.
  if (grouped && live?.state === "generating" && !answering) {
    return <div className="chain activity-flow" data-live={live.state}>
      <p className="activity-elapsed">{t.workingFor(formatElapsed(elapsed ?? 0, language))}</p>
      <ActivityList steps={steps} language={language} live omitted={omitted} />
    </div>;
  }

  let label: string | null;
  let time: string | null = null;
  let preview: string | null = null;
  const folding = grouped && (live?.state === "delivering" || (live?.state === "generating" && answering));
  if (folding && !expandable) return null;
  if (live && !folding) {
    const last = steps.at(-1);
    const running = steps.findLast((step): step is Extract<ChainStep, { kind: "tool" }> => step.kind === "tool" && step.call.status === "running");
    label = live.state === "queued" ? t.queued : live.state === "stopping" ? t.stopping : live.state === "interrupted" ? t.interrupted
      : live.state === "delivering" ? t.finishing : running ? toolLabel(running.call.name, language) : t.thinkingNow;
    if (ticking) time = formatElapsed(Math.max(0, now - live.startedAt), language);
    if (live.state === "queued" && live.queuedTurns > 1) preview = t.queuedAhead(live.queuedTurns - 1);
    else if (live.state === "generating" && !running && last?.kind === "reasoning") preview = headline(last.text) || null;
  } else {
    const duration = elapsed !== null && elapsed > 0 ? formatElapsed(elapsed, language) : null;
    label = stopped ? (duration ? t.stoppedAfter(duration) : t.stopped)
      : calls || legacyCalls ? (duration ? t.workedFor(duration) : callCount(calls + omitted || legacyCalls, language))
      : steps.length ? (duration ? t.thoughtFor(duration) : t.thoughts)
      : duration ? t.answeredIn(duration) : null;
  }
  if (!label) return null;

  const content = <>
    <span className={live && live.state !== "interrupted" && !(grouped && expandable) ? "chain-label is-live" : "chain-label"}>{label}</span>
    {time && <span className="chain-time">{time}</span>}
    {preview && <span className="chain-preview">{preview}</span>}
  </>;
  return <div className={grouped && expandable ? "chain activity-flow" : "chain"} data-live={grouped && answering ? undefined : live?.state} data-stopped={stopped || undefined}>
    {expandable
      ? <button type="button" className="chain-trigger" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
        {content}<IconChevronRight size={14} className="chain-chevron" aria-hidden="true" />
      </button>
      : <p className="chain-trigger is-static">{content}</p>}
    {open && expandable && <div id={panelId} className="chain-panel" role="region" aria-label={t.region}>
      {grouped ? <ActivityList steps={steps} language={language} omitted={omitted} /> : <ol className="chain-steps">
        {steps.map(step => step.kind === "reasoning"
          ? <li key={step.key} className="chain-step" data-kind="reasoning"><span className="chain-marker" aria-hidden="true"><span className="chain-dot" /></span>
            <div className="chain-reasoning"><RichText text={step.text} /></div></li>
          : <li key={step.key} className="chain-step" data-kind="tool"><ToolCall call={step.call} language={language} /></li>)}
      </ol>}
      {!grouped && omitted > 0 && <p className="tool-details-note">{t.omitted}: {omitted}</p>}
    </div>}
  </div>;
}

type ActivityRow = { kind: "update"; key: string; text: string } | { kind: "group"; key: string; steps: ChainStep[] };

/** A public message starts a new section. Internal activity between two messages
 * stays together, including the provider's displayable reasoning summaries. */
function activityRows(steps: ChainStep[]) {
  const rows: ActivityRow[] = [];
  for (const step of steps) {
    const last = rows.at(-1);
    if (step.kind === "reasoning" && !step.summary) rows.push({ kind: "update", key: step.key, text: step.text });
    else if (last?.kind === "group") last.steps.push(step);
    else rows.push({ kind: "group", key: step.key, steps: [step] });
  }
  return rows;
}

const ActivityList = memo(function ActivityList({ steps, language, live = false, omitted }: {
  steps: ChainStep[]; language: Language; live?: boolean; omitted: number;
}) {
  const rows = activityRows(steps);
  const last = rows.at(-1);
  const t = labels[language];
  const running = steps.some(step => step.kind === "tool" && step.call.status === "running");
  const thinking = live && !running && last?.kind === "group" && last.steps.at(-1)?.kind === "reasoning";
  return <div className="activity-list">
    {rows.map(row => row.kind === "update"
      ? <div className="chat-prose activity-update" key={row.key}><RichText text={row.text} /></div>
      : <ActivityGroup key={row.key} steps={row.steps} language={language} live={live} thinking={thinking && row === last} />)}
    {omitted > 0 && <p className="tool-details-note">{t.omitted}: {omitted}</p>}
    {live && !running && !thinking && <p className="activity-line"><IconBrain size={16} aria-hidden="true" />
      <span className="chain-label is-live">{t.thinkingNow}</span></p>}
  </div>;
});

// Older player calls saved no reason for an unsuccessful attempt. Show
// that outcome in the details without guessing whether the whole task failed.
function callStatus(call: ToolCallDetail) {
  if (call.name === "mc_play" && call.status === "error" && call.result?.format === "json"
    && /^\{\s*"details":\s*\{\}\s*\}$/.test(call.result.text)) return "attempt";
  return call.status;
}

function ActivityGroup({ steps, language, live, thinking }: { steps: ChainStep[]; language: Language; live: boolean; thinking: boolean }) {
  const [open, setOpen] = useState(false);
  const t = labels[language];
  const calls = steps.flatMap(step => step.kind === "tool" ? [step.call] : []);
  const running = live && calls.findLast(call => call.status === "running");
  const summary = steps.findLast(step => step.kind === "reasoning");
  const active = Boolean(running || thinking);
  const failed = calls.filter(call => callStatus(call) === "error").length;
  const cancelled = calls.some(call => call.status === "cancelled");
  const name = running ? running.name : thinking ? null : calls[0]?.name;
  const Icon = name ? toolIcon(name) : IconBrain;
  const label = running ? liveToolLabel(running.name, language) : thinking ? t.thinkingNow
    : calls.length ? toolGroupLabel(calls.map(call => call.name), language, callCount(calls.length, language))
    : steps.length === 1 ? t.thought : t.thoughts;
  return <details className="activity-group" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      {active && summary && <span className="activity-line activity-preview"><IconBrain size={16} aria-hidden="true" />
        <span>{summary.text.replace(/[*_`]+/g, "")}</span></span>}
      <span className="activity-line">
        <Icon size={16} aria-hidden="true" />
        <span className={active ? "chain-label is-live" : undefined}>{label}</span>
        {failed > 0 ? <span className="activity-error"><IconAlertCircle size={14} aria-hidden="true" />{t.error}{failed > 1 && ` × ${failed}`}</span>
          : cancelled && <span>{t.cancelled}</span>}
        <IconChevronRight className="activity-chevron" size={14} aria-hidden="true" />
      </span>
    </summary>
    {open && <div className="activity-details">
      {steps.map(step => step.kind === "tool" ? <ToolCall key={step.key} call={step.call} language={language} />
        : <div key={step.key} className="chain-reasoning"><IconBrain size={16} aria-hidden="true" /><RichText text={step.text} /></div>)}
    </div>}
  </details>;
}

function ToolCall({ call, language }: { call: ToolCallDetail; language: Language }) {
  const [open, setOpen] = useState(false);
  const t = labels[language];
  const ToolIcon = toolIcon(call.name);
  const status = callStatus(call);
  const duration = call.durationMs === null || call.status === "running" ? null : call.durationMs < 1_000 ? `${Math.round(call.durationMs)} ${t.ms}` : `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(call.durationMs / 1_000)} ${t.seconds}`;
  const label = toolLabel(call.name, language);
  const pictures = call.imageIds?.length ? [...new Set(call.imageIds)] : undefined;
  const args = useMemo(() => payloadContent(call.args, call.name, "args", language), [call.args, call.name, language]);
  const result = useMemo(() => payloadContent(call.result, call.name, "result", language), [call.result, call.name, language]);
  const summary = <>
    <span className="chain-marker tool-call-status-icon" aria-hidden="true">{call.status === "running" ? <Loader size={14} /> : <ToolIcon size={16} />}</span>
    <span className="tool-call-name">{label}{pictures && <span className="tool-picture-count"><IconPhoto size={14} aria-hidden="true" /><span className="sr-only">{t.images} </span>{pictures.length}</span>}</span>
    {call.status === "succeeded" ? <span className="sr-only">{t.succeeded}</span> : <span className="tool-call-status">{t[status]}</span>}
    {duration && <span className="tool-call-duration">{duration}</span>}
  </>;
  if (!args && !result && !pictures) {
    return <div className="tool-call" data-status={status} data-tool={call.name}><div className="tool-summary">{summary}</div></div>;
  }
  return <details className="tool-call" data-status={status} data-tool={call.name} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="tool-summary">{summary}<IconChevronRight size={14} className="tool-details-chevron" aria-hidden="true" /></summary>
    {open && <div className="tool-call-body">
      {pictures && <ToolPictures ids={pictures} label={label} language={language} />}
      {args}
      {result}
    </div>}
  </details>;
}

// Prune blank fields from structured metadata, preserving false, zero, literal
// output and the positions of entries in non-empty arrays.
function populated(value: unknown): unknown {
  if (value == null || typeof value === "string" && !value.trim()) return;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    const entries = value.map(populated);
    return entries.some(item => item !== undefined) ? entries.map((item, index) => item ?? value[index]) : undefined;
  }
  const fields = Object.entries(value).flatMap(([key, item]) => {
    const clean = populated(item);
    return clean === undefined ? [] : [[key, clean]];
  });
  return fields.length ? Object.fromEntries(fields) : undefined;
}

export function ToolPayloadView({ payload, name, section, language }: { payload: ToolPayload | null; name: string; section: "args" | "result"; language: Language }) {
  return payloadContent(payload, name, section, language);
}

/** JSON is parsed exactly once; text results and code are never interpreted as HTML or Markdown. */
function payloadContent(payload: ToolPayload | null, name: string, section: "args" | "result", language: Language) {
  if (!payload || !payload.text.trim()) return null;
  const t = labels[language];
  let value: unknown;
  if (payload.format === "json") {
    try {
      value = populated(JSON.parse(payload.text));
      if (value === undefined) return null;
    } catch { /* Malformed stored JSON remains readable as plain text. */ }
  }
  const blocks: Array<{ label: string; language: string; code: string }> = [];
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    // Native tool completion often repeats the status already shown in the row.
    if (section === "result" && Object.keys(value).length === 1 && "status" in value && value.status === "completed" && !payload.truncated) return null;
    const rest: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string" && section === "args" && (name === "bash" || name === "exec_command") && (key === "script" || key === "command")) {
        blocks.push({ label: t.command, language: "bash", code: item });
      } else if (typeof item === "string" && section === "args" && name === "codemode" && key === "code") {
        blocks.push({ label: t.command, language: "javascript", code: item });
      } else if (typeof item === "string" && section === "result" && name === "codemode" && key === "output") {
        blocks.push({ label: t.stdout, language: "text", code: item });
      } else if (typeof item === "string" && section === "result" && (key === "stdout" || key === "stderr") && item.length > 0) {
        blocks.push({ label: t[key], language: "text", code: item });
      } else rest[key] = item;
    }
    if (Object.keys(rest).length) blocks.push({ label: blocks.length ? t.details : t[section], language: "json", code: JSON.stringify(rest, null, 2) });
  }
  if (!blocks.length) blocks.push({ label: t[section], language: payload.format === "json" && value !== undefined ? "json" : "text",
    code: Array.isArray(value) ? JSON.stringify(value, null, 2) : payload.text });
  return <section className="tool-payload" aria-label={t[section]}>
    {blocks.map((block, index) => <CodeBlock key={index} heading={block.label} code={block.code} language={block.language} locale={language} preserveWhitespace />)}
    {payload.truncated && <p className="tool-details-note">{t.truncated}</p>}
  </section>;
}

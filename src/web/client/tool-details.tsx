import { Loader } from "@cloudflare/kumo/components/loader";
import {
  IconPlug, IconArrowsVertical, IconBrain, IconBrowser, IconCamera, IconChevronRight, IconClick, IconCode, IconDownload, IconFileCheck,
  IconFileDescription, IconFilePlus, IconFileSearch, IconFileText, IconKeyboard, IconMessageSearch, IconMicrophone, IconPaperclip,
  IconPencil, IconPhoto, IconTerminal2, IconTool, IconWorldSearch, IconWorldWww, type Icon,
} from "@tabler/icons-react";
import { useEffect, useId, useMemo, useState } from "react";
import type { ToolActivity, ToolCallDetail, ToolPayload } from "../../ai/toolActivity.js";
import type { WebThreadActivity } from "../types.js";
import { CodeBlock } from "./components/ui/code-block.js";
import { ToolPictures } from "./tool-images.js";
import { RichText } from "./rich-text.js";

import { plural, type UiLanguage as Language } from "./i18n.js";
const labels = {
  en: {
    region: "Thinking and tool details", images: "Images", args: "Arguments", result: "Result", truncated: "Showing a shortened result",
    omitted: "Additional calls omitted", succeeded: "Completed", error: "Failed", cancelled: "Cancelled", running: "Running", command: "Command",
    stdout: "Output", stderr: "Error output", details: "Details", seconds: "s", ms: "ms",
    thoughts: "Thoughts", thinkingNow: "Thinking", queued: "Waiting to start", finishing: "Finishing up", stopping: "Stopping", interrupted: "Interrupted",
    thoughtFor: (time: string) => `Thought for ${time}`, workedFor: (time: string) => `Worked for ${time}`, answeredIn: (time: string) => `Answered in ${time}`,
    stopped: "Stopped", stoppedAfter: (time: string) => `Stopped after ${time}`, queuedAhead: (count: number) => `${count} ahead`,
  },
  uk: {
    region: "Міркування й інструменти", images: "Зображення", args: "Аргументи", result: "Результат", truncated: "Показано скорочений результат",
    omitted: "Інші виклики приховано", succeeded: "Виконано", error: "Помилка", cancelled: "Скасовано", running: "Виконується", command: "Команда",
    stdout: "Вивід", stderr: "Вивід помилок", details: "Подробиці", seconds: "с", ms: "мс",
    thoughts: "Міркування", thinkingNow: "Думаю", queued: "У черзі", finishing: "Завершую", stopping: "Зупиняю", interrupted: "Перервано",
    thoughtFor: (time: string) => `Час на роздуми — ${time}`, workedFor: (time: string) => `Виконано за ${time}`, answeredIn: (time: string) => `Відповідь за ${time}`,
    stopped: "Зупинено", stoppedAfter: (time: string) => `Зупинено через ${time}`, queuedAhead: (count: number) => `попереду — ${count}`,
  },
  ru: {
    region: "Рассуждения и инструменты", images: "Изображения", args: "Аргументы", result: "Результат", truncated: "Показан сокращённый результат",
    omitted: "Другие вызовы не показаны", succeeded: "Выполнено", error: "Ошибка", cancelled: "Отменено", running: "Выполняется", command: "Команда",
    stdout: "Вывод", stderr: "Вывод ошибок", details: "Подробности", seconds: "с", ms: "мс",
    thoughts: "Рассуждения", thinkingNow: "Думаю", queued: "Ожидает очереди", finishing: "Завершаю", stopping: "Останавливаю", interrupted: "Прервано",
    thoughtFor: (time: string) => `Обдумано за ${time}`, workedFor: (time: string) => `Готово за ${time}`, answeredIn: (time: string) => `Ответ за ${time}`,
    stopped: "Остановлено", stoppedAfter: (time: string) => `Остановлено через ${time}`, queuedAhead: (count: number) => `впереди: ${count}`,
  },
};

const toolNames: Record<string, Record<Language, string>> = {
  web_search: { en: "Search the web", ru: "Поиск в интернете", uk: "Пошук в інтернеті" },
  web_extract: { en: "Read a web page", ru: "Чтение веб-страницы", uk: "Читання вебсторінки" },
  bash: { en: "Run a command", ru: "Выполнение команды", uk: "Виконання команди" },
  exec_command: { en: "Run a command", ru: "Выполнение команды", uk: "Виконання команди" },
  apply_patch: { en: "Edit files", ru: "Изменение файлов", uk: "Редагування файлів" },
  view_image: { en: "View an image", ru: "Просмотр изображения", uk: "Перегляд зображення" },
  get_metadata: { en: "Read video metadata", ru: "Чтение метаданных видео", uk: "Читання метаданих відео" },
  compact: { en: "Compact context", ru: "Сжатие контекста", uk: "Стиснення контексту" },
  mcp: { en: "Use an MCP tool", ru: "Вызов инструмента MCP", uk: "Виклик інструмента MCP" },
  codemode: { en: "Run a script", ru: "Выполнение скрипта", uk: "Виконання скрипту" },
  read: { en: "Read a file", ru: "Чтение файла", uk: "Читання файлу" },
  write: { en: "Write a file", ru: "Запись файла", uk: "Запис файлу" },
  edit: { en: "Edit a file", ru: "Изменение файла", uk: "Редагування файлу" },
  tool_search: { en: "Find tools", ru: "Поиск инструментов", uk: "Пошук інструментів" },
  memo: { en: "Use memory", ru: "Работа с памятью", uk: "Робота з пам’яттю" },
  search_thread: { en: "Search this chat", ru: "Поиск по чату", uk: "Пошук у чаті" },
  load_message: { en: "Open an earlier message", ru: "Открытие сообщения", uk: "Відкриття повідомлення" },
  search_in_file: { en: "Search a file", ru: "Поиск в файле", uk: "Пошук у файлі" },
  read_file_section: { en: "Read part of a file", ru: "Чтение части файла", uk: "Читання частини файлу" },
  materialize_chat_files: { en: "Prepare chat files", ru: "Подготовка файлов из чата", uk: "Підготовка файлів із чату" },
  render_pdf_pages: { en: "Preview PDF pages", ru: "Просмотр страниц PDF", uk: "Перегляд сторінок PDF" },
  inspect_office_file: { en: "Read an Office file", ru: "Чтение документа Office", uk: "Читання документа Office" },
  render_office_preview: { en: "Preview a document", ru: "Предпросмотр документа", uk: "Перегляд документа" },
  validate_office_file: { en: "Check a document", ru: "Проверка документа", uk: "Перевірка документа" },
  inspect_workspace_images: { en: "Look at images", ru: "Просмотр изображений", uk: "Перегляд зображень" },
  create_file: { en: "Create a file", ru: "Создание файла", uk: "Створення файлу" },
  transcribe_audio: { en: "Transcribe audio", ru: "Расшифровка аудио", uk: "Розпізнавання мовлення" },
  inspect_media: { en: "Analyze audio", ru: "Анализ аудио", uk: "Аналіз аудіо" },
  video_view: { en: "View video", ru: "Просмотр видео", uk: "Перегляд відео" },
  generate_audio: { en: "Generate audio", ru: "Генерация звука", uk: "Генерація звуку" },
  extend_audio: { en: "Render audio", ru: "Создание аудио", uk: "Створення аудіо" },
  get_audio_result: { en: "Check audio", ru: "Проверка аудио", uk: "Перевірка аудіо" },
  list_voices: { en: "Find voices", ru: "Поиск голосов", uk: "Пошук голосів" },
  search_voices: { en: "Search Fish Audio voices", ru: "Поиск голосов Fish Audio", uk: "Пошук голосів Fish Audio" },
  get_voice: { en: "Preview voice", ru: "Прослушивание голоса", uk: "Прослуховування голосу" },
  generate_speech: { en: "Generate speech", ru: "Озвучка текста", uk: "Озвучення тексту" },
  generate_image: { en: "Generate an image", ru: "Создание изображения", uk: "Створення зображення" },
  browser_request_user_action: { en: "Hand over the browser", ru: "Передача управления браузером", uk: "Передавання керування браузером" },
  browser_open: { en: "Open a browser tab", ru: "Открытие вкладки браузера", uk: "Відкриття вкладки браузера" },
  browser_list_tabs: { en: "List browser tabs", ru: "Список вкладок браузера", uk: "Список вкладок браузера" },
  browser_navigate: { en: "Go to a page", ru: "Переход на страницу", uk: "Перехід на сторінку" },
  browser_snapshot: { en: "Read the page", ru: "Чтение страницы", uk: "Читання сторінки" },
  browser_click: { en: "Click on the page", ru: "Нажатие на странице", uk: "Натискання на сторінці" },
  browser_type: { en: "Type on the page", ru: "Ввод текста на странице", uk: "Введення тексту на сторінці" },
  browser_press: { en: "Press a key", ru: "Нажатие клавиши", uk: "Натискання клавіші" },
  browser_scroll: { en: "Scroll the page", ru: "Прокрутка страницы", uk: "Прокручування сторінки" },
  browser_screenshot: { en: "Take a screenshot", ru: "Снимок экрана", uk: "Знімок екрана" },
  browser_list_downloads: { en: "List downloads", ru: "Список загрузок", uk: "Список завантажень" },
  browser_send_file: { en: "Send a downloaded file", ru: "Отправка загруженного файла", uk: "Надсилання завантаженого файлу" },
  browser_close_tab: { en: "Close a browser tab", ru: "Закрытие вкладки браузера", uk: "Закриття вкладки браузера" },
  browser_extend_session: { en: "Keep the browser open", ru: "Продление сеанса браузера", uk: "Продовження сеансу браузера" },
  browser_close_session: { en: "Close the browser", ru: "Закрытие браузера", uk: "Закриття браузера" },
};

/** Readable action names; unknown tools fall back to their identifier in sentence case. */
export function toolLabel(name: string, language: Language): string {
  const known = Object.hasOwn(toolNames, name) ? toolNames[name]?.[language] : undefined;
  if (known) return known;
  const words = name.replace(/[_.:-]+/g, " ").trim();
  return words ? words.charAt(0).toLocaleUpperCase() + words.slice(1) : name;
}

const toolIcons: Record<string, Icon> = {
  exec_command: IconTerminal2, apply_patch: IconPencil, view_image: IconPhoto, get_metadata: IconCamera,
  mcp: IconPlug, compact: IconArrowsVertical,
  web_search: IconWorldSearch, web_extract: IconWorldWww, bash: IconTerminal2, codemode: IconCode, read: IconFileText, read_file_section: IconFileText,
  write: IconFilePlus, create_file: IconFilePlus, edit: IconPencil, memo: IconBrain, search_thread: IconMessageSearch, load_message: IconMessageSearch,
  search_in_file: IconFileSearch, materialize_chat_files: IconPaperclip, render_pdf_pages: IconFileDescription, render_office_preview: IconFileDescription,
  inspect_office_file: IconFileSearch, validate_office_file: IconFileCheck, inspect_workspace_images: IconPhoto, generate_image: IconPhoto,
  generate_audio: IconMicrophone, extend_audio: IconMicrophone, get_audio_result: IconDownload,
  list_voices: IconMicrophone, search_voices: IconMicrophone, get_voice: IconMicrophone,
  transcribe_audio: IconMicrophone, inspect_media: IconMicrophone, generate_speech: IconMicrophone, video_view: IconCamera,
  browser_click: IconClick, browser_type: IconKeyboard, browser_press: IconKeyboard, browser_screenshot: IconCamera,
  browser_scroll: IconArrowsVertical, browser_list_downloads: IconDownload, browser_send_file: IconDownload,
};
const toolIcon = (name: string): Icon => (Object.hasOwn(toolIcons, name) ? toolIcons[name] : undefined) ?? (name.startsWith("browser_") ? IconBrowser : IconTool);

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

export type ChainStep = { kind: "reasoning"; key: string; text: string } | { kind: "tool"; key: string; call: ToolCallDetail };

/** Reasoning and tool calls in the order they happened. Calls saved before ordering was recorded follow all reasoning. */
export function chainSteps(activity: ToolActivity | undefined, thinking: string | null | undefined): { steps: ChainStep[]; legacyCalls: number } {
  if (activity?.calls.length) {
    const steps: ChainStep[] = [];
    const reasoning = activity.reasoning;
    let used = 0;
    const take = (until: number) => {
      for (; used < Math.min(until, reasoning.length); used++) if (reasoning[used]!.trim()) steps.push({ kind: "reasoning", key: `r${used}`, text: reasoning[used]! });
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
export function ResponseChain({ activity, thinking, language, durationMs = null, stopped = false, live = null, defaultOpen = false }: {
  activity?: ToolActivity;
  thinking?: string | null;
  language: Language;
  durationMs?: number | null;
  stopped?: boolean;
  live?: LiveChainState | null;
  defaultOpen?: boolean;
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

  let label: string | null;
  let time: string | null = null;
  let preview: string | null = null;
  if (live) {
    const last = steps.at(-1);
    const running = steps.findLast((step): step is Extract<ChainStep, { kind: "tool" }> => step.kind === "tool" && step.call.status === "running");
    label = live.state === "queued" ? t.queued : live.state === "stopping" ? t.stopping : live.state === "interrupted" ? t.interrupted
      : live.state === "delivering" ? t.finishing : running ? toolLabel(running.call.name, language) : t.thinkingNow;
    if (ticking) time = formatElapsed(Math.max(0, now - live.startedAt), language);
    if (live.state === "queued" && live.queuedTurns > 1) preview = t.queuedAhead(live.queuedTurns - 1);
    else if (live.state === "generating" && !running && last?.kind === "reasoning") preview = headline(last.text) || null;
  } else {
    const elapsed = durationMs !== null && durationMs > 0 ? formatElapsed(durationMs, language) : null;
    label = stopped ? (elapsed ? t.stoppedAfter(elapsed) : t.stopped)
      : calls || legacyCalls ? (elapsed ? t.workedFor(elapsed) : callCount(calls + omitted || legacyCalls, language))
      : steps.length ? (elapsed ? t.thoughtFor(elapsed) : t.thoughts)
      : elapsed ? t.answeredIn(elapsed) : null;
  }
  if (!label) return null;

  const content = <>
    <span className={live && live.state !== "interrupted" ? "chain-label is-live" : "chain-label"}>{label}</span>
    {time && <span className="chain-time">{time}</span>}
    {preview && <span className="chain-preview">{preview}</span>}
  </>;
  return <div className="chain" data-live={live ? live.state : undefined} data-stopped={stopped || undefined}>
    {expandable
      ? <button type="button" className="chain-trigger" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
        {content}<IconChevronRight size={14} className="chain-chevron" aria-hidden="true" />
      </button>
      : <p className="chain-trigger is-static">{content}</p>}
    {open && expandable && <div id={panelId} className="chain-panel" role="region" aria-label={t.region}>
      <ol className="chain-steps">
        {steps.map(step => step.kind === "reasoning"
          ? <li key={step.key} className="chain-step" data-kind="reasoning"><span className="chain-marker" aria-hidden="true"><span className="chain-dot" /></span>
            <div className="chain-reasoning"><RichText text={step.text} /></div></li>
          : <li key={step.key} className="chain-step" data-kind="tool"><ToolCall call={step.call} language={language} /></li>)}
      </ol>
      {omitted > 0 && <p className="tool-details-note">{t.omitted}: {omitted}</p>}
    </div>}
  </div>;
}

function ToolCall({ call, language }: { call: ToolCallDetail; language: Language }) {
  const [open, setOpen] = useState(false);
  const t = labels[language];
  const ToolIcon = toolIcon(call.name);
  const duration = call.durationMs === null || call.status === "running" ? null : call.durationMs < 1_000 ? `${Math.round(call.durationMs)} ${t.ms}` : `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(call.durationMs / 1_000)} ${t.seconds}`;
  const label = toolLabel(call.name, language);
  const pictures = call.imageIds?.length ? [...new Set(call.imageIds)] : undefined;
  const args = useMemo(() => payloadContent(call.args, call.name, "args", language), [call.args, call.name, language]);
  const result = useMemo(() => payloadContent(call.result, call.name, "result", language), [call.result, call.name, language]);
  const summary = <>
    <span className="chain-marker tool-call-status-icon" aria-hidden="true">{call.status === "running" ? <Loader size={14} /> : <ToolIcon size={16} />}</span>
    <span className="tool-call-name">{label}{pictures && <span className="tool-picture-count"><IconPhoto size={14} aria-hidden="true" /><span className="sr-only">{t.images} </span>{pictures.length}</span>}</span>
    {call.status === "succeeded" ? <span className="sr-only">{t.succeeded}</span> : <span className="tool-call-status">{t[call.status]}</span>}
    {duration && <span className="tool-call-duration">{duration}</span>}
  </>;
  if (!args && !result && !pictures) {
    return <div className="tool-call" data-status={call.status} data-tool={call.name}><div className="tool-summary">{summary}</div></div>;
  }
  return <details className="tool-call" data-status={call.status} data-tool={call.name} onToggle={event => setOpen(event.currentTarget.open)}>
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

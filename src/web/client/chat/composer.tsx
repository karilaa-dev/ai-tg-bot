import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { cn } from "@cloudflare/kumo/utils";
import { IconArrowUp, IconFile, IconPaperclip, IconPhoto, IconPlayerStopFilled, IconX } from "@tabler/icons-react";
import { fileSize, useUiLanguage, type UiLanguage } from "../i18n.js";
import { isEmptyDraft, type Draft } from "./drafts.js";
import { chatStrings, useChatStrings } from "./strings.js";
import { MAX_CHAT_UPLOAD_FILES } from "../../../files/limits.js";

const MAX_FILES = MAX_CHAT_UPLOAD_FILES;
const coarsePointer = () => matchMedia("(pointer: coarse)").matches;

export type FileProblem = { kind: "too-large" | "total-too-large"; names: string[]; maxBytes: number } | { kind: "too-many" };

export function fileProblemText(problem: FileProblem, language: UiLanguage): string {
  const t = chatStrings(language);
  switch (problem.kind) {
    case "too-large": return t.filesTooLarge(problem.names, fileSize(language, problem.maxBytes, 0));
    case "total-too-large": return t.filesTotalTooLarge(problem.names, fileSize(language, problem.maxBytes, 0));
    case "too-many": return t.tooManyFiles(MAX_FILES);
    default: {
      const _exhaustive: never = problem;
      return _exhaustive;
    }
  }
}

/** Any file type is accepted within the server's separate per-file and message limits.
 * Returns the files that fit, plus the reason any were left out. */
export function acceptFiles(current: File[], incoming: File[], maxBytes: number, maxTotalBytes = MAX_FILES * maxBytes): { files: File[]; problem: FileProblem | null } {
  const tooLarge = incoming.filter(file => file.size > maxBytes);
  const fitting = incoming.filter(file => file.size <= maxBytes);
  const files = [...current];
  let total = current.reduce((sum, file) => sum + file.size, 0);
  const overTotal: File[] = [];
  let overCount = false;
  for (const file of fitting) {
    if (files.length >= MAX_FILES) { overCount = true; continue; }
    if (total + file.size > maxTotalBytes) { overTotal.push(file); continue; }
    files.push(file);
    total += file.size;
  }
  const problem: FileProblem | null = tooLarge.length ? { kind: "too-large", names: tooLarge.map(file => file.name), maxBytes }
    : overTotal.length ? { kind: "total-too-large", names: overTotal.map(file => file.name), maxBytes: maxTotalBytes }
    : overCount ? { kind: "too-many" } : null;
  return { files, problem };
}

function DraftIcon({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(file.type)) return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  if (url) return <img src={url} alt="" onError={() => setUrl(undefined)} />;
  return file.type.startsWith("image/") ? <IconPhoto size={16} /> : <IconFile size={16} />;
}

/** The mounted composer owns drops across the workspace, including the sidebar. */
function useFileDrop(disabled: boolean, addFiles: (files: File[]) => void) {
  const [dragging, setDragging] = useState(false);
  const attach = useEffectEvent(addFiles);
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal, capture: true };
    let depth = 0;
    const reset = () => { depth = 0; setDragging(false); };
    const over = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = disabled ? "none" : "copy";
      if (event.type === "dragenter") {
        // A cancelled external drag can end without dragend or dragleave.
        if (!depth) window.addEventListener("pointermove", reset, { ...options, once: true });
        depth++;
      }
      if (!disabled) setDragging(true);
    };
    const leave = () => { if (--depth <= 0) reset(); };
    const drop = (event: DragEvent) => {
      reset();
      if (!event.dataTransfer?.types.includes("Files")) return;
      event.preventDefault();
      if (!disabled) attach([...event.dataTransfer.files]);
    };
    window.addEventListener("dragenter", over, options);
    window.addEventListener("dragover", over, options);
    window.addEventListener("dragleave", leave, options);
    window.addEventListener("dragend", reset, options);
    window.addEventListener("drop", drop, options);
    window.addEventListener("blur", reset, options);
    return () => controller.abort();
  }, [disabled]);
  return dragging && !disabled;
}

export function Composer({ draft, onDraftChange, onSubmit, maxFileBytes, placeholder, stop, disabled = false, autoFocus = false }: {
  draft: Draft;
  onDraftChange: (draft: Draft) => void;
  onSubmit: (draft: Draft) => void;
  maxFileBytes: number;
  placeholder?: string;
  stop?: { visible: boolean; busy: boolean; onStop: () => void };
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const [problem, setProblem] = useState<FileProblem | null>(null);
  const empty = isEmptyDraft(draft);
  const canStop = stop?.visible;
  const touch = coarsePointer();

  // Older WebViews need a measured height. CSS owns the same min/max in both paths.
  useLayoutEffect(() => {
    const node = input.current;
    if (!node || CSS.supports("field-sizing", "content")) return;
    node.style.height = "auto";
    node.style.height = node.scrollHeight + "px";
  }, [draft.text, canStop]);
  useEffect(() => { if (autoFocus && !disabled && !coarsePointer()) input.current?.focus({ preventScroll: true }); }, [autoFocus, disabled]);

  const addFiles = (incoming: File[]) => {
    if (!incoming.length) return;
    const result = acceptFiles(draft.files, incoming, maxFileBytes);
    setProblem(result.problem);
    onDraftChange({ ...draft, files: result.files, requestId: null });
  };
  const dragging = useFileDrop(disabled, files => {
    addFiles(files);
    input.current?.focus({ preventScroll: true });
  });
  const submit = () => {
    if (disabled || empty) return;
    setProblem(null);
    onSubmit(draft);
    input.current?.focus({ preventScroll: true });
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    // Touch keyboards have no Shift+Enter, so Return inserts a line there and the button sends.
    if (coarsePointer() && !event.metaKey && !event.ctrlKey) return;
    event.preventDefault();
    submit();
  };
  const paste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  };

  // Clicking the padding around the text still places the caret in the field.
  return <form className={cn("chat-composer", disabled && "is-disabled")} onSubmit={event => { event.preventDefault(); submit(); }} aria-label={t.composerLabel}
    onMouseDown={event => { if (event.target === event.currentTarget || event.target === input.current?.parentElement) { event.preventDefault(); input.current?.focus(); } }}>
    {dragging && <div className="chat-drop" aria-hidden="true"><IconFile size={28} /><span>{t.dropFiles}</span></div>}
    {draft.files.length > 0 && <ul className="chat-composer-files" aria-label={t.attachedFiles}>
      {draft.files.map((file, index) => <li key={`${file.name}-${file.size}-${file.lastModified}-${index}`} className="chat-file-chip">
        <span className="chat-file-chip-icon" aria-hidden="true"><DraftIcon file={file} /></span>
        <span className="chat-file-chip-copy"><span className="chat-file-chip-name">{file.name}</span><span className="chat-muted">{fileSize(language, file.size, 0)}</span></span>
        <Button variant="ghost" size="sm" shape="circle" className="chat-file-chip-remove" aria-label={t.removeFile(file.name)} disabled={disabled} onClick={() => { setProblem(null); onDraftChange({ ...draft, files: draft.files.filter((_, i) => i !== index), requestId: null }); }}><IconX size={14} aria-hidden="true" /></Button>
      </li>)}
    </ul>}
    {problem && <p className="chat-composer-problem" role="alert">{fileProblemText(problem, language)}</p>}
    <div className="chat-composer-bar">
      <input ref={picker} type="file" multiple hidden tabIndex={-1} onChange={event => { addFiles([...event.target.files ?? []]); event.target.value = ""; }} />
      <Button variant="ghost" shape="circle" className="chat-composer-tool" aria-label={t.attachFiles} title={t.attachFiles} disabled={disabled || draft.files.length >= MAX_FILES} onClick={() => picker.current?.click()}><IconPaperclip size={18} aria-hidden="true" /></Button>
      <textarea ref={input} className="chat-composer-input" rows={1} value={draft.text} placeholder={placeholder ?? t.messagePlaceholder} aria-label={t.messageLabel} aria-describedby={hintId}
        disabled={disabled} onKeyDown={keyDown} onPaste={paste} enterKeyHint={touch ? "enter" : "send"}
        onChange={event => onDraftChange({ ...draft, text: event.target.value, requestId: null })} />
      <span id={hintId} className="sr-only">{touch ? t.touchComposerHint : t.composerHint}</span>
      <span className="chat-composer-actions">
        {canStop && <Button variant={empty ? "primary" : "secondary"} shape="circle" className="chat-composer-send" aria-label={t.stop} title={t.stop} loading={stop.busy} disabled={stop.busy} onClick={stop.onStop}>
          {!stop.busy && <IconPlayerStopFilled size={14} aria-hidden="true" />}</Button>}
        {(!canStop || !empty) && <Button type="submit" variant="primary" shape="circle" className="chat-composer-send" aria-label={t.sendMessage} title={t.sendMessage} disabled={disabled || empty}><IconArrowUp size={18} stroke={2.25} aria-hidden="true" /></Button>}
      </span>
    </div>
  </form>;
}

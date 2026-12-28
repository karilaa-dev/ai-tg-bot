import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Loader } from "@cloudflare/kumo/components/loader";
import { useSidebar } from "@cloudflare/kumo/components/sidebar";
import { IconArrowLeft, IconChevronRight, IconX } from "@tabler/icons-react";
import kashkaIcon from "../../../../assets/kashka.png";
import type { ToyHistory, ToyThread } from "../../chat-types.js";
import { useUiLanguage } from "../i18n.js";
import { ChatApiError, kashkaApi } from "./api.js";
import { Composer } from "./composer.js";
import { emptyDraft, newRequestId, type Draft, type DraftStore } from "./drafts.js";
import { MobileNavButton } from "./shell-parts.js";
import type { useKashkaSpeech } from "./use-kashka-speech.js";
import { chatFormat, useChatStrings } from "./strings.js";

export function ToyboxIcon() {
  return <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 2Q13 6 17 7Q13 8 12 12Q11 8 7 7Q11 6 12 2Z" />
    <circle cx="6.5" cy="17.5" r="3.5" />
    <rect x="14" y="14" width="7" height="7" rx="1.5" />
  </svg>;
}

function CatIcon() {
  return <img className="kashka-icon" src={kashkaIcon} width={44} height={44} alt="" />;
}

export function ToyboxDialog({ open, onOpenChange, onKashka }: {
  open: boolean; onOpenChange: (open: boolean) => void; onKashka: () => void;
}) {
  const t = useChatStrings();
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog className="chat-dialog toybox-dialog">
      <Dialog.Title><ToyboxIcon />{t.toybox}</Dialog.Title>
      <Dialog.Close render={<Button variant="ghost" shape="circle" className="toybox-close" aria-label={t.dismiss}><IconX size={18} /></Button>} />
      <Dialog.Description>{t.toyboxDescription}</Dialog.Description>
      <ul>
        <li><button type="button" className="toybox-item" onClick={onKashka}>
          <CatIcon />
          <span><strong>{t.kashka}</strong><span className="chat-muted">{t.kashkaDescription}</span></span>
          <IconChevronRight size={18} aria-hidden="true" />
        </button></li>
      </ul>
    </Dialog>
  </Dialog.Root>;
}

export function KashkaThreads({ activeId, saved, paused, onSelect }: {
  activeId?: string; saved?: ToyHistory; paused: boolean; onSelect: (id: string) => void;
}) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const format = useMemo(() => chatFormat(language), [language]);
  const [items, setItems] = useState<ToyThread[]>([]);
  const [pages, setPages] = useState(1);
  const [more, setMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Never reveal a pending answer early in a sidebar preview.
    if (paused) return;
    const controller = new AbortController();
    const load = async () => {
      setLoading(true);
      setFailed(false);
      const threads = new Map<string, ToyThread>();
      let offset: number | null = 0;
      for (let page = 0; page < pages && offset !== null; page++) {
        const result = await kashkaApi.list(offset, controller.signal);
        if (controller.signal.aborted) return;
        for (const item of result.items) threads.set(item.id, item);
        offset = result.nextOffset;
      }
      setItems([...threads.values()]);
      setMore(offset !== null);
    };
    void load().catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [saved, paused, pages, retry]);

  return <nav aria-label={t.kashka}>
    {loading && !items.length && <p className="chat-sidebar-empty">{t.loadingChats}</p>}
    {failed && <p className="chat-sidebar-empty">{t.chatsFailed} <Button variant="ghost" size="sm" onClick={() => setRetry(n => n + 1)}>{t.retry}</Button></p>}
    {!loading && !failed && !items.length && <p className="chat-sidebar-empty">{t.kashkaEmpty}</p>}
    <ul className="chat-thread-list">
      {items.map(thread => <li key={thread.id}>
        <button type="button" className={thread.id === activeId ? "chat-thread is-active" : "chat-thread"}
          aria-current={thread.id === activeId ? "page" : undefined} onClick={() => onSelect(thread.id)}>
          <span className="chat-thread-line">
            <span className="chat-thread-title">{thread.title}</span>
            <time className="chat-thread-meta" dateTime={new Date(thread.lastActivity).toISOString()}>{format.listDate(thread.lastActivity)}</time>
          </span>
          <span className="chat-thread-preview" aria-hidden="true">{thread.preview}</span>
        </button>
      </li>)}
    </ul>
    {more && <div className="chat-sidebar-more"><Button variant="ghost" size="sm" disabled={loading} onClick={() => setPages(n => n + 1)}>{t.showMore}</Button></div>}
  </nav>;
}

export const newKashkaDraft = "toybox:kashka:new";

export function KashkaConversation({ threadId, drafts, saved, speech, maxFileBytes, onSaved, onLeave }: {
  speech: ReturnType<typeof useKashkaSpeech>; maxFileBytes: number;
  threadId?: string; drafts: DraftStore; saved?: ToyHistory; onSaved: (history: ToyHistory) => void; onLeave: () => void;
}) {
  const t = useChatStrings();
  const { isMobile, open } = useSidebar();
  const draftKey = threadId ? `toybox:kashka:${threadId}` : newKashkaDraft;
  const [draft, setDraft] = useState(() => drafts.read(draftKey));
  const [loaded, setLoaded] = useState<ToyHistory>();
  const history = saved ?? loaded;
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const sending = speech.phase !== "idle";
  const [error, setError] = useState<number>();
  const viewport = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const waiting = !!threadId && !history;

  useEffect(() => {
    if (!threadId || saved) return;
    const controller = new AbortController();
    setLoadFailed(false);
    void kashkaApi.history(threadId, controller.signal).then(result => {
      if (!controller.signal.aborted) setLoaded(result);
    }).catch(() => { if (!controller.signal.aborted) setLoadFailed(true); });
    return () => controller.abort();
  }, [threadId, saved, retry]);

  useLayoutEffect(() => () => pending.current?.abort(), []);
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [history, sending]);

  const write = (value: Draft) => {
    setDraft(value);
    drafts.write(draftKey, value);
  };
  const submit = async (value: Draft) => {
    if (pending.current || waiting || !drafts.active) return;
    const controller = new AbortController();
    pending.current = controller;
    setError(undefined);
    try {
      const requestId = threadId ? undefined : value.requestId ?? newRequestId();
      if (requestId) write({ ...value, requestId });
      // The turn is already saved while speech is pending. Leaving now must not restore it as a draft.
      const result = await speech.send({ text: value.text, revision: history?.revision ?? 0, requestId },
        controller.signal, () => drafts.write(draftKey, emptyDraft));
      if (controller.signal.aborted || !drafts.active) return;
      setDraft(emptyDraft);
      onSaved(result);
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof ChatApiError ? err.status : 0);
    } finally {
      pending.current = null;
    }
  };

  return <div className="chat-view kashka-view">
    <header className="chat-view-header">
      <MobileNavButton />
      <div className="chat-view-title"><CatIcon /><div className="chat-title-copy">
        <h1>{t.kashka}</h1>{history && <p>{history.title}</p>}
      </div></div>
      {(isMobile || !open) && <Button variant="primary" className="chat-return" onClick={onLeave}>
        <IconArrowLeft size={16} aria-hidden="true" />{t.regularChats}
      </Button>}
    </header>
    {waiting ? <div className="chat-home-body">
      {loadFailed ? <p role="alert">{t.chatLoadFailed} <Button variant="secondary" onClick={() => setRetry(n => n + 1)}>{t.retry}</Button></p> : t.loadingMessages}
    </div> : <>
      {!history && !sending ? <div className="kashka-welcome"><CatIcon /><p>{t.kashkaDescription}</p></div> :
        <div className="chat-scroller"><div className="chat-viewport" ref={viewport}>
          <div className="chat-transcript" role="log" aria-label={t.messages}>
            {history?.messages.map((message, index) => <article key={index} className="chat-message" data-role={message.role} aria-label={message.role === "user" ? t.you : t.kashka}>
              <p className={message.role === "user" ? "chat-bubble" : "kashka-answer"}>{message.content}</p>
            </article>)}
            {sending && <>
              <div className="chat-message" data-role="user" data-pending="sending"><p className="chat-bubble">{draft.text}</p></div>
              <div className="kashka-audio-status" role="status"><Loader size={16} />
                {speech.phase === "preparing" ? t.kashkaPreparing : <span className="sr-only">{t.sending}</span>}
              </div>
            </>}
          </div>
        </div></div>}
      <div className="chat-composer-dock">
        {error !== undefined && <p role="alert" className="chat-composer-problem">
          {error === 409 ? t.kashkaChanged : error === 413 ? t.kashkaTooLong : error === 429 ? t.kashkaBusy : t.kashkaUnavailable}
          {error === 409 && <Button variant="ghost" size="sm" onClick={() => location.reload()}>{t.reloadPage}</Button>}
        </p>}
        {speech.failed && <p role="status" className="kashka-audio-fallback">{t.kashkaAudioFailed}</p>}
        <Composer textOnly speech={speech} maxFileBytes={maxFileBytes} draft={sending ? emptyDraft : draft} onDraftChange={write} onSubmit={submit}
          placeholder={t.kashkaPlaceholder} disabled={sending || error === 409} autoFocus />
      </div>
    </>}
  </div>;
}

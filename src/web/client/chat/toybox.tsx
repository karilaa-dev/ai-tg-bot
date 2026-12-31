import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Loader } from "@cloudflare/kumo/components/loader";
import { useSidebar } from "@cloudflare/kumo/components/sidebar";
import { IconArrowLeft, IconChevronRight, IconX } from "@tabler/icons-react";
import kashkaIcon from "../../../../assets/kashka.png";
import type { ToyHistory, ToyThread } from "../../chat-types.js";
import { isToyView, toyViews, type ToyView } from "../../toy-views.js";
import { useUiLanguage } from "../i18n.js";
import { ChatApiError, chatJson, kashkaApi, listToyThreads } from "./api.js";
import { Composer } from "./composer.js";
import { emptyDraft, newRequestId, type Draft, type DraftStore } from "./drafts.js";
import { MobileNavButton } from "./shell-parts.js";
import { ThreadPreview } from "./thread-list.js";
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

export function PlayerIcon({ png, className = "mc-icon" }: { png?: string; className?: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!png) { setUrl(undefined); return; }
    const data = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const src = URL.createObjectURL(new Blob([data], { type: "image/png" }));
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [png]);
  if (url) return <img className={className} src={url} draggable={false} alt="" />;
  if (png) return null;
  return <svg aria-hidden="true" className="mc-icon" viewBox="0 0 40 40">
    <path fill="#68b295" d="M2 11 20 2l18 9-18 9z"/>
    <path fill="#337866" d="m2 11 18 9v19L2 30z"/>
    <path fill="#21514b" d="m20 20 18-9v19l-18 9z"/>
    <path fill="#a6e0ab" d="m2 11 18 9v6l-6-3v-3l-6-3v3l-6-3z"/>
    <path fill="#65bf99" d="m20 20 18-9v6l-6 3v3l-6 3v-3l-6 3z"/>
    <path fill="#ceefbb" d="m10 10 10-5 4 2-10 5z"/>
  </svg>;
}

const toyIcons = { kashka: CatIcon, minecraft: PlayerIcon };

export function ToyboxDialog({ open, onOpenChange, onSelect }: {
  open: boolean; onOpenChange: (open: boolean) => void; onSelect: (toy: ToyView) => void;
}) {
  const t = useChatStrings();
  const [head, setHead] = useState<string>();
  useEffect(() => {
    if (!open) { setHead(undefined); return; }
    const controller = new AbortController();
    void chatJson<{ head?: string }>("/api/chat/toybox/minecraft/textures?view=head", { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setHead(data.head); })
      .catch(() => { /* The default icon also works offline. */ });
    return () => controller.abort();
  }, [open]);
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog className="chat-dialog toybox-dialog">
      <Dialog.Title><ToyboxIcon />{t.toybox}</Dialog.Title>
      <Dialog.Close render={<Button variant="ghost" shape="circle" className="toybox-close" aria-label={t.dismiss}><IconX size={18} /></Button>} />
      <Dialog.Description>{t.toyboxDescription}</Dialog.Description>
      <ul>
        {toyViews.map(toy => {
          const Icon = toyIcons[toy];
          return <li key={toy}><button type="button" className="toybox-item" onClick={() => onSelect(toy)}>
            {toy === "minecraft" ? <PlayerIcon png={head} /> : <Icon />}
            <span><strong>{t[toy]}</strong><span className="chat-muted">{t[`${toy}Description`]}</span></span>
            <IconChevronRight size={18} aria-hidden="true" />
          </button></li>;
        })}
      </ul>
    </Dialog>
  </Dialog.Root>;
}

export function ToyboxThreads({ activeId, saved, paused, onSelect }: {
  activeId?: string; saved?: ToyThread; paused: boolean; onSelect: (toy: ToyView, id: string) => void;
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
        const result = await listToyThreads(offset, controller.signal);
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

  return <nav aria-label={t.toybox}>
    {loading && !items.length && <p className="chat-sidebar-empty">{t.loadingChats}</p>}
    {failed && <p className="chat-sidebar-empty">{t.chatsFailed} <Button variant="ghost" size="sm" onClick={() => setRetry(n => n + 1)}>{t.retry}</Button></p>}
    {!loading && !failed && !items.length && <p className="chat-sidebar-empty">{t.toyboxEmpty}</p>}
    <ul className="chat-thread-list">
      {items.map(thread => {
        // A cached client may see a newer toy. Never open its thread with the wrong toy.
        const toy = isToyView(thread.toy) ? thread.toy : null;
        const name = toy ? t[toy] : thread.toy;
        const Icon = toy ? toyIcons[toy] : ToyboxIcon;
        const active = thread.id === activeId;
        return <li key={thread.id}>
          <button type="button" className={`chat-thread toybox-thread${toy === "minecraft" ? " mc-thread" : ""}${active ? " is-active" : ""}`}
            aria-current={active ? "page" : undefined} disabled={!toy} onClick={() => toy && onSelect(toy, thread.id)}>
            <span className="toybox-thread-icon" role="img" aria-label={name} title={name}>{toy === "minecraft" ? <PlayerIcon png={thread.head} /> : <Icon />}</span>
            <span className="chat-thread-line">
              <span className="chat-thread-title">{thread.title}</span>
              {toy !== "minecraft" && <time className="chat-thread-meta" dateTime={new Date(thread.lastActivity).toISOString()}>{format.listDate(thread.lastActivity)}</time>}
            </span>
            <span className="chat-thread-preview" aria-hidden="true">{toy === "minecraft"
              ? <ThreadPreview text={thread.preview} fallback={name} /> : toy ? thread.preview : name}</span>
          </button>
        </li>;
      })}
    </ul>
    {more && <div className="chat-sidebar-more"><Button variant="ghost" size="sm" disabled={loading} onClick={() => setPages(n => n + 1)}>{t.showMore}</Button></div>}
  </nav>;
}

export const newToyDraft = (toy: ToyView) => `toybox:${toy}:new`;

export function KashkaConversation({ threadId, drafts, saved, speech, maxFileBytes, onSaved, onLeave }: {
  speech: ReturnType<typeof useKashkaSpeech>; maxFileBytes: number;
  threadId?: string; drafts: DraftStore; saved?: ToyHistory; onSaved: (history: ToyHistory) => void; onLeave: () => void;
}) {
  const t = useChatStrings();
  const { isMobile, open } = useSidebar();
  const [draftKey, setDraftKey] = useState(threadId ? `toybox:kashka:${threadId}` : newToyDraft("kashka"));
  const snapshot = useCallback(() => drafts.pending(draftKey), [drafts, draftKey]);
  const queue = useSyncExternalStore(drafts.subscribe, snapshot, snapshot);
  const [paused, setPaused] = useState(() => queue.length > 0);
  const [active, setActive] = useState<{ text: string; requestId: string }>();
  const [draft, setDraft] = useState(() => drafts.read(draftKey));
  const [loaded, setLoaded] = useState<ToyHistory>();
  const history = saved ?? loaded;
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const next = queue[0];
  const [error, setError] = useState<number>();
  const viewport = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const waiting = !!threadId && !history;

  // A response can be lost after commit. The saved thread may already have local
  // edits by the time the user retries from the unsaved view.
  const reconcile = useEffectEvent((result: ToyHistory, sentId?: string) => {
    const key = `toybox:kashka:${result.id}`;
    const moving = key !== draftKey;
    const acknowledged = new Set(result.messages.map(message => message.requestId));
    if (sentId) acknowledged.add(sentId);
    const existing = drafts.pending(key);
    const combined = moving ? [...existing, ...drafts.pending(draftKey)] : existing;
    const remaining = new Map(combined.filter(item => !acknowledged.has(item.requestId)).map(item => [item.requestId, item]));
    drafts.writeTextQueue(key, [...remaining.values()]);
    if (moving && existing.some(item => remaining.has(item.requestId))) setPaused(true);
    if (!remaining.size) setPaused(false);

    let restored = drafts.read(key);
    if (restored.requestId && acknowledged.has(restored.requestId)) restored = emptyDraft;
    if (moving) {
      // Keep a distinct unsent draft in New chat if the destination already has one.
      if (!restored.text) {
        restored = drafts.read(draftKey);
        drafts.write(draftKey, emptyDraft);
      }
      drafts.writeTextQueue(draftKey, []);
      setDraftKey(key);
    }
    drafts.write(key, restored);
    setDraft(restored);
  });

  useEffect(() => {
    if (!threadId || saved) return;
    const controller = new AbortController();
    setLoadFailed(false);
    void kashkaApi.history(threadId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      reconcile(result);
      setLoaded(result);
    }).catch(() => { if (!controller.signal.aborted) setLoadFailed(true); });
    return () => controller.abort();
  }, [threadId, saved, retry]);

  useLayoutEffect(() => () => pending.current?.abort(), []);
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [history, active, queue]);

  const write = (value: Draft) => {
    setDraft(value);
    drafts.write(draftKey, value);
  };
  const submit = (value: Draft) => {
    if (waiting || !drafts.active) return;
    const item = { text: value.text, requestId: value.requestId ?? newRequestId() };
    if (speech.enabled && speech.phase === "idle") speech.unlock();
    drafts.writeTextQueue(draftKey, [...drafts.pending(draftKey), item]);
    write(emptyDraft);
    if (!paused) setError(undefined);
  };

  // Keep the head in tab storage until the server confirms it. A new chat gets its
  // permanent key before audio arrives, including any follow-ups typed meanwhile.
  const runNext = useEffectEvent(async () => {
    if (!next || pending.current || !drafts.active || speech.phase !== "idle") return;
    const controller = new AbortController();
    pending.current = controller;
    setActive(next);
    try {
      const result = await speech.send({ text: next.text, revision: history?.revision ?? 0, requestId: next.requestId },
        controller.signal);
      if (controller.signal.aborted || !drafts.active) return;
      reconcile(result, next.requestId);
      setActive(undefined);
      onSaved(result);
    } catch (err) {
      if (controller.signal.aborted || !drafts.active) return;
      setActive(undefined);
      setError(err instanceof ChatApiError ? err.status : 0);
      if (drafts.pending(draftKey).length === 1 && !drafts.read(draftKey).text) {
        write({ ...emptyDraft, text: next.text, requestId: next.requestId });
        drafts.writeTextQueue(draftKey, []);
      } else {
        setPaused(true);
      }
    } finally {
      pending.current = null;
    }
  });
  useEffect(() => {
    if (active || waiting || speech.phase !== "idle") return;
    if (next && !paused) void runNext();
    else speech.stop();
  }, [next, active, paused, waiting, speech.phase, speech.stop]);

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
      {!history && !active && !queue.length ? <div className="kashka-welcome"><CatIcon /><p>{t.kashkaDescription}</p></div> :
        <div className="chat-scroller"><div className="chat-viewport" ref={viewport}>
          <div className="chat-transcript" role="log" aria-label={t.messages}>
            {history?.messages.map((message, index) => <article key={index} className="chat-message" data-role={message.role} aria-label={message.role === "user" ? t.you : t.kashka}>
              <p className={message.role === "user" ? "chat-bubble" : "kashka-answer"}>{message.content}</p>
            </article>)}
            {active && <div className="chat-message" data-role="user" data-pending="sending"><p className="chat-bubble">{active.text}</p></div>}
            {(active || speech.phase === "preparing") && <div className="kashka-audio-status" role="status"><Loader size={16} />
              {speech.phase === "preparing" ? t.kashkaPreparing : <span className="sr-only">{t.sending}</span>}
            </div>}
            {queue.map(item => item.requestId === active?.requestId ? null :
              <div key={item.requestId} className="chat-message" data-role="user" data-pending="queued">
                <p className="chat-bubble">{item.text}</p>
                <div className="chat-message-meta">{t.kashkaQueued}
                  <Button size="sm" variant="ghost" shape="square" aria-label={t.discardMessage} onClick={() => {
                    const remaining = drafts.pending(draftKey).filter(entry => entry.requestId !== item.requestId);
                    drafts.writeTextQueue(draftKey, remaining);
                    if (!remaining.length) { setPaused(false); setError(undefined); }
                  }}><IconX size={14} /></Button>
                </div>
              </div>)}
          </div>
        </div></div>}
      <div className="chat-composer-dock">
        {error !== undefined && <p role="alert" className="chat-composer-problem">
          {error === 409 ? t.kashkaChanged : error === 413 ? t.kashkaTooLong : error === 429 ? t.kashkaBusy : t.kashkaUnavailable}
          {error === 409 && <Button variant="ghost" size="sm" onClick={() => location.reload()}>{t.reloadPage}</Button>}
        </p>}
        {speech.failed && <p role="status" className="kashka-audio-fallback">{t.kashkaAudioFailed}</p>}
        {paused && next && error !== 409 && <Button size="sm" variant="secondary" onClick={() => {
          if (speech.enabled) speech.unlock();
          setError(undefined);
          setPaused(false);
        }}>{t.retry}</Button>}
        <Composer textOnly speech={speech} maxFileBytes={maxFileBytes} draft={draft} onDraftChange={write} onSubmit={submit}
          placeholder={t.kashkaPlaceholder} disabled={error === 409} autoFocus />
      </div>
    </>}
  </div>;
}

import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Loader } from "@cloudflare/kumo/components/loader";
import { IconArrowLeft, IconArrowRight, IconPlus, IconRefresh, IconArrowsMaximize, IconBrowser, IconCheck, IconKeyboard, IconX } from "@tabler/icons-react";
import type { BrowserAction, BrowserState } from "../../../browserUse/view.js";
import { chatFetch, chatUserId } from "./api.js";
import { useChatStrings } from "./strings.js";

interface Props {
  threadId: string;
  messageId: number;
  origin: string;
  signIn?: boolean;
  hasThumbnail?: boolean;
  send: (text: string) => void;
}

export function BrowserPreview({ threadId, messageId, origin, signIn, hasThumbnail, send }: Props) {
  const t = useChatStrings();
  const path = `/api/chat/threads/${threadId}/browser/${messageId}`;
  const [open, setOpen] = useState(() => new URLSearchParams(location.search).get("browser") === String(messageId));
  const [thumbnail, setThumbnail] = useState<string>();
  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get("browser") === String(messageId)) {
      url.searchParams.delete("browser");
      history.replaceState(history.state, "", url);
    }
    if (!hasThumbnail) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void chatFetch(path, { signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const blob = await response.blob();
      if (!controller.signal.aborted) setThumbnail(objectUrl = URL.createObjectURL(blob));
    }).catch(() => { /* The site name and button work even without a thumbnail. */ });
    return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [path, messageId, hasThumbnail]);

  return <Dialog.Root open={open} onOpenChange={setOpen}>
    <button className="browser-preview" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <span className="browser-preview-site"><IconBrowser size={18} /><bdi>{origin}</bdi></span>
      {thumbnail && <img alt="" src={thumbnail} />}
      <span className="browser-preview-action">{signIn ? t.browserSignIn : t.browserOpen}<IconArrowsMaximize size={17} /></span>
    </button>
    <Dialog className="chat-dialog browser-dialog">
      <Dialog.Title className="sr-only">{t.browserTitle}</Dialog.Title>
      {open && <BrowserSession threadId={threadId} messageId={messageId} close={() => setOpen(false)}
        done={() => { setOpen(false); send(t.browserDone); }} />}
    </Dialog>
  </Dialog.Root>;
}

type Phase = "loading" | "live" | "expired" | "restore" | "failed";
const keys = ["Enter", "Tab", "Backspace", "Delete", "Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"] as const;
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(n)));

function BrowserSession({ threadId, messageId, close, done }: { threadId: string; messageId: number; close(): void; done(): void }) {
  const t = useChatStrings();
  const [attempt, retry] = useState(0);
  const [phase, setPhase] = useState<Phase>("loading");
  const [browser, setBrowser] = useState<BrowserState>();
  const [address, editAddress] = useState<string>();
  const locationBar = useRef<HTMLInputElement>(null);
  const activeTab = useRef<HTMLDivElement>(null);
  useEffect(() => {
    activeTab.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    editAddress(undefined);
    if (browser && !browser.url) locationBar.current?.focus();
  }, [browser?.target]);
  const [navigationFailed, setNavigationFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const screen = useRef<HTMLCanvasElement>(null);
  const keyboard = useRef<HTMLTextAreaElement>(null);
  const enqueue = useRef<(action: BrowserAction) => void>(() => {});
  const pointer = useRef<{ x: number; y: number; scrolling: boolean } | null>(null);

  useEffect(() => {
    const canvas = screen.current!;
    const ctx = canvas.getContext("2d", { alpha: false })!;
    const box = canvas.parentElement!;
    const dialog = box.closest<HTMLElement>('[role="dialog"]')!;
    const controller = new AbortController();
    const { signal } = controller;
    const actions: BrowserAction[] = [];
    const endpoint = new URL("/api/chat/browser/live", location.href);
    endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(endpoint);
    const size = () => ({ width: clamp(box.clientWidth, 320, 1920), height: clamp(box.clientHeight, 240, 1080) });
    let sentSize: ReturnType<typeof size> | undefined;
    let target = "", painted = "", queued = 0, flushId = 0;
    let decoding = false, latest: Blob | undefined;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    setPhase("loading");
    setBrowser(undefined);
    setPending(false);
    socket.onopen = () => {
      sentSize = size();
      socket.send(JSON.stringify({ type: "open", userId: chatUserId(), threadId, messageId, ...sentSize }));
    };
    socket.onclose = event => {
      target = "";
      if (!signal.aborted) setPhase(event.code === 4001 ? "expired" : event.code === 4011 ? "restore" : "failed");
    };

    // One decode at a time. If the phone is slow, paint the latest image next.
    async function paint() {
      if (decoding) return;
      decoding = true;
      try {
        while (latest && !signal.aborted) {
          const blob = latest, frameTarget = target;
          latest = undefined;
          const image = await createImageBitmap(blob);
          if (frameTarget === target && target && !signal.aborted) {
            if (canvas.width !== image.width) canvas.width = image.width;
            if (canvas.height !== image.height) canvas.height = image.height;
            ctx.drawImage(image, 0, 0);
            painted = target;
            setPhase("live");
          }
          image.close();
        }
      } catch { socket.close(); }
      finally { decoding = false; }
    }

    socket.onmessage = ({ data }) => {
      if (signal.aborted) return;
      if (data instanceof Blob) {
        latest = data;
        void paint();
      } else if (data === "reconnecting") {
        target = painted = "";
        sentSize = undefined;
        latest = undefined;
        actions.length = 0;
        setPhase("loading");
      } else if (data === "navigation-failed") {
        setNavigationFailed(true);
      } else if (data === "ok") {
        queued = Math.max(0, queued - 1);
        if (actions.length && !flushId) flush();
        setPending(queued > 0 || actions.length > 0);
      } else {
        const state: BrowserState = JSON.parse(data);
        if (target !== state.target) {
          actions.length = 0;
          setPending(queued > 0);
          if (target) sentSize = undefined;
          target = state.target;
          painted = "";
          pointer.current = null;
          latest = undefined;
          setNavigationFailed(false);
          setPhase("loading");
          enqueue.current({ type: "resize", ...size() });
        }
        setBrowser(state);
      }
    };

    const encoder = new TextEncoder();
    function flush() {
      if (flushId) {
        cancelAnimationFrame(flushId);
        flushId = 0;
      }
      // Keep the next input ready without building a long queue of wheel
      // events or individual letters on a high-latency connection.
      if (!actions.length || queued >= 2 || socket.readyState !== WebSocket.OPEN) return;
      let count = Math.min(actions.length, 32);
      let payload: string;
      while (true) {
        payload = JSON.stringify({ type: "input", target, actions: actions.slice(0, count) });
        if (encoder.encode(payload).length <= 32768) break;
        count = Math.floor(count / 2);
        if (!count) return socket.close();
      }
      const batch = actions.splice(0, count);
      const resized = batch.findLast(item => item.type === "resize");
      if (resized) sentSize = { width: resized.width, height: resized.height };
      socket.send(payload);
      queued++;
      if (actions.length && queued < 2) flushId = requestAnimationFrame(flush);
    }
    enqueue.current = action => {
      if (!target || signal.aborted || (action.type !== "resize" && painted !== target)) return;
      if (action.type === "resize") {
        const current = actions.findLast(item => item.type === "resize") ?? sentSize;
        if (action.width === current?.width && action.height === current.height) return;
      }
      const last = actions.at(-1);
      if (action.type === "text" && last?.type === "text" && last.text.length + action.text.length <= 4096) last.text += action.text;
      else if (action.type === "scroll" && last?.type === "scroll") {
        last.dx = clamp(last.dx + action.dx, -4000, 4000);
        last.dy = clamp(last.dy + action.dy, -4000, 4000);
      } else if (action.type === "resize" && last?.type === "resize") {
        last.width = action.width;
        last.height = action.height;
      } else actions.push(action);
      setPending(true);
      if (queued < 2) {
        if (action.type === "scroll" || (action.type === "text" && queued > 0)) {
          if (!flushId) flushId = requestAnimationFrame(flush);
        } else {
          flush();
        }
      }
    };
    const resize = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => enqueue.current({ type: "resize", ...size() }), 120);
    });
    resize.observe(box);
    const fit = () => {
      const viewport = window.visualViewport;
      if (!viewport) return;
      dialog.style.setProperty("--browser-height", `${viewport.height}px`);
      dialog.style.setProperty("--browser-center", `${viewport.offsetTop + viewport.height / 2}px`);
    };
    fit();
    window.visualViewport?.addEventListener("resize", fit, { signal });
    window.visualViewport?.addEventListener("scroll", fit, { signal });
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? canvas.height : 1;
      enqueue.current({ type: "scroll", ...point(event), dx: clamp(event.deltaX * scale, -4000, 4000), dy: clamp(event.deltaY * scale, -4000, 4000) });
    }, { passive: false, signal });
    keyboard.current!.addEventListener("beforeinput", event => {
      if (!event.isComposing && ["deleteContentBackward", "insertLineBreak"].includes(event.inputType)) {
        event.preventDefault();
        enqueue.current({ type: "key", key: event.inputType === "insertLineBreak" ? "Enter" : "Backspace" });
      }
    }, { signal });
    return () => {
      controller.abort();
      cancelAnimationFrame(flushId);
      clearTimeout(resizeTimer);
      resize.disconnect();
      socket.close();
      actions.length = 0;
      enqueue.current = () => {};
    };
  }, [threadId, messageId, attempt]);

  function point(event: { clientX: number; clientY: number }) {
    const rect = screen.current!.getBoundingClientRect();
    const unit = (value: number) => Math.max(0, Math.min(1, value));
    return {
      x: rect.width > 0 ? unit((event.clientX - rect.left) / rect.width) : 0,
      y: rect.height > 0 ? unit((event.clientY - rect.top) / rect.height) : 0,
    };
  }

  function move(event: PointerEvent<HTMLCanvasElement>) {
    const previous = pointer.current;
    if (!previous || event.pointerType === "mouse") return;
    const dx = previous.x - event.clientX, dy = previous.y - event.clientY;
    if (!previous.scrolling && Math.hypot(dx, dy) < 5) return;
    pointer.current = { x: event.clientX, y: event.clientY, scrolling: true };
    enqueue.current({ type: "scroll", ...point(event), dx: Math.round(dx), dy: Math.round(dy) });
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.key === "Escape") return;
    event.stopPropagation();
    const key = event.ctrlKey || event.metaKey
      ? event.key === "a" ? "Control+a" : event.key === "z" ? "Control+z" : undefined
      : event.key === "Tab" && event.shiftKey ? "Shift+Tab" : keys.find(key => key === event.key);
    if (!key) return;
    event.preventDefault();
    enqueue.current({ type: "key", key });
  }

  const focus = () => keyboard.current?.focus({ preventScroll: true });
  const live = phase === "live";
  return <>
    <header>
      <div className="browser-toolbar browser-tabs">
        <div className="browser-strip">
          {browser?.tabs.map(tab => <div className="browser-tab" key={tab.id}
            ref={tab.id === browser.active ? activeTab : undefined}>
            <button type="button" aria-pressed={tab.id === browser.active} title={tab.label || t.browserNewTab}
              onClick={() => { if (tab.id !== browser.active) enqueue.current({ type: "select", id: tab.id }); }}>{tab.label || t.browserNewTab}</button>
            {browser.tabs.length > 1 && <button type="button" aria-label={t.browserCloseTab} title={t.browserCloseTab}
              onClick={() => enqueue.current({ type: "close", id: tab.id })}><IconX size={14} /></button>}
          </div>)}
        </div>
        <Button variant="ghost" aria-label={t.browserNewTab} title={t.browserNewTab} disabled={!live}
          onClick={() => enqueue.current({ type: "new" })}><IconPlus size={18} /></Button>
        <Button variant="ghost" aria-label={t.searchClose} title={t.searchClose} onClick={close}><IconX size={18} /></Button>
      </div>
      <div className="browser-toolbar browser-navigation">
        <Button variant="ghost" aria-label={t.questionBack} title={t.questionBack} disabled={!live} onClick={() => enqueue.current({ type: "back" })}><IconArrowLeft size={18} /></Button>
        <Button variant="ghost" aria-label={t.browserForward} title={t.browserForward} disabled={!live} onClick={() => enqueue.current({ type: "forward" })}><IconArrowRight size={18} /></Button>
        <Button variant="ghost" aria-label={t.browserReload} title={t.browserReload} disabled={!live} onClick={() => enqueue.current({ type: "reload" })}><IconRefresh size={17} /></Button>
        <input ref={locationBar} aria-label={t.browserAddress} placeholder={t.browserAddress} dir="ltr" inputMode="url"
          value={address ?? browser?.url ?? ""} autoComplete="off" spellCheck={false} autoCapitalize="none"
          onFocus={event => event.currentTarget.select()} onChange={event => editAddress(event.target.value)}
          onBlur={() => editAddress(undefined)} onKeyDown={event => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            const raw = event.currentTarget.value.trim();
            const url = URL.parse(raw.includes("://") ? raw : "https://" + raw);
            if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 8192) {
              event.currentTarget.select();
              return;
            }
            enqueue.current({ type: "navigate", url: url.href });
            event.currentTarget.blur();
          }} />
        <Button variant="ghost" aria-label={t.browserKeyboard} title={t.browserKeyboard} disabled={!live} onClick={focus}><IconKeyboard size={20} /></Button>
      </div>
    </header>
    <div className="browser-screen">
      <canvas ref={screen} hidden={!live} aria-label={t.browserTitle}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          pointer.current = { x: event.clientX, y: event.clientY, scrolling: false };
        }}
        onPointerMove={move} onPointerCancel={() => { pointer.current = null; }}
        onPointerUp={event => {
          if (!event.isPrimary || event.button !== 0) return;
          if (pointer.current && !pointer.current.scrolling) {
            enqueue.current({ type: "click", ...point(event) });
            if (event.pointerType === "mouse") focus();
          }
          pointer.current = null;
        }} />
      <textarea ref={keyboard} aria-label={t.browserKeyboard} className="browser-input" tabIndex={-1}
        autoComplete="off" spellCheck={false} autoCorrect="off" autoCapitalize="none" onKeyDown={keyDown}
        onCompositionEnd={event => {
          event.currentTarget.value = "";
          if (event.data) enqueue.current({ type: "text", text: event.data.slice(0, 4096) });
        }}
        onInput={event => {
          if ((event.nativeEvent as InputEvent).isComposing) return;
          const text = event.currentTarget.value;
          event.currentTarget.value = "";
          if (text) enqueue.current({ type: "text", text: text.slice(0, 4096) });
        }} />
      {!live && <div className="browser-status" role="status">
        {phase === "loading" ? <><Loader />{t.browserLoading}</> : <>
          <span>{phase === "expired" ? t.browserExpired : phase === "restore" ? t.browserRestoreFailed : t.browserFailed}</span>
          <Button variant="secondary" onClick={() => retry(attempt + 1)}>{t.browserReopen}</Button>
        </>}
      </div>}
    </div>
    <footer className="browser-toolbar">
      <Dialog.Description aria-live="polite">{navigationFailed ? t.browserNavigationFailed : t.browserHint}</Dialog.Description>
      <Button variant="primary" disabled={!live || pending} onClick={done} icon={<IconCheck size={16} />}>{t.browserDone}</Button>
    </footer>
  </>;
}

import { type ReactNode, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Loader } from "@cloudflare/kumo/components/loader";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { InventoryViewer, Location, Vitals } from "./minecraft-inventory.js";
import { IconCalendarClock, IconTerminal2, IconFiles, IconMessageCircle, IconMessage, IconRoute, IconBackpack, IconRobot, IconBook2, IconChevronDown, IconDownload, IconFile, IconListCheck, IconPlayerPause, IconPlayerPlay, IconPlayerStop, IconPlug, IconPlugOff } from "@tabler/icons-react";
import { keepsPlayerOnline, openTask, type Activity, type BotFile, type Snapshot } from "../../../minecraft/types.js";
import type { ToyThread } from "../../chat-types.js";
import { TranscriptSkeleton } from "./transcript.js";
import { useActivityScrollback } from "./minecraft-history.js";
import { MinecraftChat } from "./minecraft-chat.js";
import { MinecraftSettings, Setup, type Preview, type Action } from "./minecraft-settings.js";
import { MinecraftNotebook } from "./minecraft-notebook.js";
import { chatJson } from "./api.js";
import { ownerMinecraft, useMinecraftReads } from "./minecraft-reads.js";
import { type DraftStore } from "./drafts.js";
import { useUiLanguage } from "../i18n.js";
import { minecraftProgress, useMinecraftStrings } from "./minecraft-strings.js";
import { ScheduleDialog } from "./schedules.js";
import { MobileNavButton } from "./shell-parts.js";
import { useChatStrings } from "./strings.js";
import { PlayerIcon } from "./toybox.js";

const endpoint = ownerMinecraft.endpoint;
const post = (data: object) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
type LogView = "inventory" | "chat" | "all" | "files" | "route";
type View = LogView | "messages" | "notebook" | "terra";
function download(data: Blob, name: string) {
  const a = document.createElement("a");
  const url = URL.createObjectURL(data);
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
function FileLink({ file, fail }: { file: BotFile; fail: () => void }) {
  const api = useMinecraftReads();
  return <button type="button" className="mc-file" onClick={async () => {
    try {
      const response = await api.fetch(api.endpoint + "/files/" + file.id);
      if (!response.ok) return fail();
      download(await response.blob(), file.name);
    } catch { fail(); }
  }}><IconFile size={18} /><span>{file.name}</span><small>{Math.ceil(file.size / 1024)} KB</small><IconDownload size={16} /></button>;
}
const historyUrl = (view: LogView, filter: string, before?: number) => {
  const query = new URLSearchParams({ view });
  if (before) query.set("before", String(before));
  if (filter) query.set(view === "chat" ? "peer" : "task", filter);
  return "/history?" + query;
};

// The server validates access on every request. Each mounted panel owns one
// validator, with no message data in HTTP storage or a cross-user cache.
function pollReader<T>(api: typeof ownerMinecraft, signal: AbortSignal) {
  let previous = "", etag: string | null = null;
  return async (url: string): Promise<T | undefined> => {
    const response = await api.fetch(api.endpoint + url, { signal, headers: previous === url && etag ? { "If-None-Match": etag } : undefined });
    if (response.status === 304) return;
    if (!response.ok) throw new Error("Minecraft refresh failed.");
    const value: T = await response.json();
    previous = url;
    etag = response.headers.get("ETag");
    return value;
  };
}

function PlayerPanel({ view, snap, fail }: { view: LogView; snap: Snapshot; fail: () => void }) {
  const t = useMinecraftStrings(), common = useChatStrings();
  const api = useMinecraftReads();
  const [filter, setFilter] = useState("");
  const historyPage = (before?: number) => api.json<Activity[]>(api.endpoint + historyUrl(view, filter, before));
  const [peers, setPeers] = useState<{ uuid: string; name: string | null }[]>([]);
  const [older, setOlder] = useState<Activity[]>([]);
  const [latest, setLatest] = useState<Activity[]>([]);
  const [end, setEnd] = useState(false);
  const [pending, setPending] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const report = useEffectEvent(fail);
  useEffect(() => {
    if (view !== "chat") return;
    const controller = new AbortController();
    void api.json<typeof peers>(api.endpoint + "/private-players", { signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted) setPeers(rows); })
      .catch(() => { if (!controller.signal.aborted) report(); });
    return () => controller.abort();
  }, [api, view]);
  const current = latest;
  const items = [...older.filter(row => row.id < (current[0]?.id ?? Infinity)), ...current];
  useActivityScrollback(latest, stick, pending, setOlder, setEnd);
  const anchor = useRef<{ node: Element; top: number } | null>(null);
  useLayoutEffect(() => {
    const before = anchor.current;
    if (before && viewport.current && before.node.isConnected)
      viewport.current.scrollTop += before.node.getBoundingClientRect().top - before.top;
    anchor.current = null;
  }, [older]);
  useEffect(() => {
    if (view === "files" || view === "inventory") return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = pollReader<Activity[]>(api, controller.signal);
    let loading = false;
    const refresh = async () => {
      if (document.hidden || loading) return;
      clearTimeout(timer);
      loading = true;
      try {
        const page = await read(historyUrl(view, filter));
        if (page && !controller.signal.aborted) {
          setLatest(page);
          if (view === "chat") setPeers(previous => {
            const names = new Map(previous.map(p => [p.uuid, p.name]));
            for (const row of page) {
              if (row.channel !== "whisper") continue;
              const id = row.kind === "chat" ? row.senderUuid : row.recipientUuid;
              const name = row.kind === "chat" ? row.actor : row.recipientName;
              if (id && (name || !names.has(id))) names.set(id, name ?? null);
            }
            return Array.from(names, ([uuid, name]) => ({ uuid, name })).sort((a, b) => (a.name ?? a.uuid).localeCompare(b.name ?? b.uuid));
          });
        }
      } catch { if (!controller.signal.aborted) report(); }
      finally { loading = false; }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 3000);
    };
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [api, view, filter]);
  useLayoutEffect(() => {
    const v = viewport.current;
    if (v && stick.current && view !== "files") v.scrollTop = v.scrollHeight;
  }, [items.at(-1)?.id, view]);
  const selectFilter = (value: string) => {
    setFilter(value); setLatest([]); setOlder([]); setEnd(false); stick.current = true;
  };
  const more = async () => {
    setPending(true);
    try {
      const page = await historyPage(items[0].id);
      const node = viewport.current?.querySelector("article");
      if (node) anchor.current = { node, top: node.getBoundingClientRect().top };
      setOlder(rows => [...page, ...rows]);
      setEnd(page.length < 80);
    } catch { fail(); } finally { setPending(false); }
  };
  const exportLog = async () => {
    setPending(true);
    try {
      const parts: string[] = [];
      let before: number | undefined;
      while (true) {
        const page: Activity[] = await historyPage(before);
        parts.unshift(page.map(item => JSON.stringify(item) + "\n").join(""));
        if (page.length < 80) break;
        before = page[0].id;
      }
      download(new Blob(parts, { type: "application/x-ndjson" }), "minecraft-" + view + (filter ? "-" + filter : "") + ".jsonl");
    } catch { fail(); } finally { setPending(false); }
  };
  if (view === "inventory") return <div className="chat-scroller"><div className="chat-viewport">
    <InventoryViewer inventory={snap.board?.inventory} online={snap.board?.player === "online"} />
  </div></div>;
  return <div className="chat-scroller"><div className="chat-viewport" ref={viewport} onScroll={e => {
    const v = e.currentTarget;
    stick.current = v.scrollHeight - v.scrollTop - v.clientHeight < 64;
  }}>
    <div className="chat-transcript mc-log" data-panel={view} role="log" aria-label={t[view]}>
      {view === "files" ? <>
        {!snap.files.length && <p className="chat-muted">{t.empty}</p>}
        {snap.files.map(file => <FileLink key={file.id} file={file} fail={fail} />)}
      </> : <>
        <div className="mc-log-tools">
          {view === "all" && !!snap.board?.tasks.length && <select value={filter} aria-label={t.tasks} disabled={pending}
            onChange={e => selectFilter(e.target.value)}>
            <option value="">{t.allTasks}</option>
            {snap.board.tasks.map(task => <option key={task.id} value={task.id}>{task.title}</option>)}
          </select>}
          {view === "chat" &&
            <select value={filter} aria-label={t.privateChats} disabled={pending} onChange={e => selectFilter(e.target.value)}>
              <option value="">{t.allChat}</option>
              <option value="private">{t.privateChats}</option>
              {!!peers.length && <optgroup label={t.privateChats}>
                {peers.map(peer => <option key={peer.uuid} value={peer.uuid}>{peer.name ?? peer.uuid.slice(0, 8)}</option>)}
              </optgroup>}
            </select>
          }
          {view === "route" && snap.board?.death && <span className="mc-route-point">{t.death}<Location last={snap.board.death} /></span>}
          <Button size="sm" variant="secondary" disabled={pending} onClick={exportLog}><IconDownload size={15} />{t.export}</Button>
        </div>
        {!end && current.length === 80 && <Button size="sm" variant="ghost" disabled={pending} onClick={more}>{common.showMore}</Button>}
        {!items.length && <p className="chat-muted">{t.empty}</p>}
        {items.map(item => <article key={item.id} className="mc-event" data-kind={item.kind}>
          <time title={new Date(item.at).toLocaleString()}>{new Date(item.at).toLocaleTimeString([], { hour12: false })}</time>
          {item.kind === "status" || item.kind === "death" ? <div className="mc-route-point">
            {item.kind === "death" && <strong>{t.died}</strong>}
            {item.snapshot ? <Location last={item.snapshot} /> : "—"}
          </div> : <div><strong>{item.actor ?? (item.kind === "bot" ? snap.profile?.name : item.kind === "agent" ? t.terra : item.kind)}{item.recipientName && " → " + item.recipientName}</strong> {item.channel === "whisper" && <small className="mc-whisper">{t.whisper}</small>} {item.kind === "action" && item.text.length > 180
              ? <details><summary>{item.text.slice(0, 95)}…</summary>{item.text}</details> : item.text}
            {item.delivery && <small className="mc-delivery" data-delivery={item.delivery}>{item.delivery === "failed" ? t.deliveryFailed : t[item.delivery]}</small>}
            {item.files?.map(file => <FileLink key={file.id} file={file} fail={fail} />)}</div>}
        </article>)}
      </>}
    </div>
  </div></div>;
}

type MinecraftProps = {
  admin?: never; onThread: (thread: ToyThread) => void; drafts: DraftStore; maxFileBytes: number;
} | {
  admin: {
    header: (snap: Snapshot | undefined, showCosts: () => void, selected: boolean) => ReactNode;
    costs: (snap: Snapshot) => ReactNode;
  };
  onThread?: never; drafts?: never; maxFileBytes?: never;
};

export function MinecraftConversation({ onThread, drafts, maxFileBytes, admin }: MinecraftProps) {
  const api = useMinecraftReads();
  const t = useMinecraftStrings(), common = useChatStrings();
  const [snap, set] = useState<Snapshot & { maxFileBytes?: number; panel?: "chat" | "terra" | "files" | "board" }>();
  const [preview, setPreview] = useState<Preview>();
  const [view, setView] = useState<View | "costs">(admin ? "costs" : "messages");
  const [expanded, expand] = useState(true);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [revision, bump] = useState(0);
  const refresh = useCallback(() => bump(n => n + 1), []);
  const panel = view === "messages" ? "chat" : view === "terra" || view === "files" ? view : "board";
  const [pending, setPending] = useState(false);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string>();
  const [stale, setStale] = useState(false);
  const version = useRef(0);
  const onSettings = (value: Snapshot) => {
    version.current++;
    set(value);
    setStale(false);
    setError(undefined);
    if (!value.board) setView("messages");
    refresh();
  };
  const refreshThread = useEffectEvent((thread: ToyThread) => onThread?.(thread));
  useEffect(() => { if (snap?.thread) refreshThread(snap.thread); }, [snap?.thread]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const read = pollReader<Snapshot>(api, controller.signal);
    let loading = false, interval = 3000;
    const key = panel === "chat" ? "messages" : panel === "terra" ? "terra" : undefined;
    let rows: Activity[] = [];
    const poll = async () => {
      if (loading || document.hidden && !snap?.link) return;
      clearTimeout(timer);
      loading = true;
      const last = version.current;
      try {
        // Messages and delivered attachments are immutable. A streaming reply
        // only needs the new events and current draft, never the last 80 files.
        const cursor = rows.at(-1)?.id;
        const value = await read("?panel=" + panel + (cursor ? "&after=" + cursor : ""));
        if (!controller.signal.aborted && last === version.current) {
          setStale(false);
          if (value) {
            if (key && value.board) {
              const added = value[key] ?? [];
              if (added.length) rows = [...rows, ...added].slice(-80);
              value[key] = rows;
            } else rows = [];
            set({ ...value, panel });
            interval = value.link || value.busy || (value.board && !["online","offline"].includes(value.board.player))
              ? 1000 : value.board?.player === "online" ? 2500 : 8000;
          }
        }
      } catch { if (!controller.signal.aborted) { setStale(true); interval = 3000; } }
      finally { loading = false; }
      if (!controller.signal.aborted) timer = setTimeout(poll, interval);
    };
    void poll();
    const visible = () => { if (!document.hidden) void poll(); };
    document.addEventListener("visibilitychange", visible);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, [api, panel, revision, !!snap?.link, snap?.busy, snap?.board?.player]);
  const mutate = async (request: () => Promise<Snapshot | Preview>, control?: string) => {
    const interrupt = control === "stop-all" || control === "disconnect";
    if (pending && !(joining && interrupt)) return;
    // A slow join can be superseded by the owner. Its eventual response
    // cannot overwrite a later Stop or Disconnect.
    const attempt = ++version.current;
    setPending(true);
    setJoining(control === "connect" || control === "resume");
    setError(undefined);
    try {
      const value = await request();
      if (attempt !== version.current) return;
      if ("key" in value) setPreview(value);
      else { set(value); setPreview(undefined); }
      setStale(false);
    } catch (e) { if (attempt === version.current) setError(e instanceof Error ? e.message : t.failed); }
    finally {
      if (attempt === version.current) { version.current++; setPending(false); setJoining(false); }
    }
  };
  const action: Action = (action, data) => void mutate(() => chatJson(endpoint, post({ action, ...data })), action);
  const board = snap?.board;
  const open = board?.tasks.filter(openTask) ?? [];
  const last = board?.last;
  const online = board?.player === "online";
  const disconnectable = online || board?.player === "joining" || board?.player === "recovering";
  const controlsBusy = pending && !joining;
  const language = useUiLanguage();
  const progress = board?.progress && minecraftProgress(board.progress.text, language);
  const problem = error ?? snap?.issue ?? board?.issue ?? (stale ? t.failed : undefined);
  return <div className="chat-view mc-view">
    {admin ? admin.header(snap, () => setView("costs"), view === "costs") : <header className="chat-view-header">
      <MobileNavButton />
      <div className="chat-view-title"><PlayerIcon png={snap?.profile?.head} />
        <div className="chat-title-copy"><h1 title={snap?.profile?.name}>{board ? snap?.profile?.name : common.minecraft}</h1>
          <p title={snap?.server?.address}>{board ? <><span data-online={online}>{t[board.player]}</span> · {snap?.server?.address}</> : "Java Edition"}</p>
        </div>
      </div>
      {board && <>
        <Button size="sm" shape="square" variant="ghost" aria-haspopup="dialog" data-online={!!board.schedule?.enabled}
          title={board.schedule ? board.schedule.title + " · " + (board.schedule.enabled
            ? new Date(board.schedule.nextRunAt).toLocaleString() : common.schedulePaused) : common.scheduleChat}
          aria-label={board.schedule ? common.editSchedule : common.scheduleChat} disabled={controlsBusy} onClick={() => setScheduleOpen(true)}>
          <IconCalendarClock size={17} />
        </Button>
        <ScheduleDialog open={scheduleOpen} onOpenChange={setScheduleOpen} thread={snap?.thread ?? null} schedule={board.schedule ?? null}
          schedules={{ description: t.scheduleDescription, placeholder: t.schedulePrompt,
            minecraft: async request => onSettings(await chatJson<Snapshot>(endpoint, post({ action: "schedule", request }))) }} />
        <MinecraftSettings snap={snap!} pending={pending} onSnapshot={onSettings} />
        <Button className="mc-stop-trigger" size="sm" shape="square" variant="ghost" title={t.stopTitle}
          aria-label={common.stop} aria-haspopup="dialog" onClick={() => setStopOpen(true)}
          disabled={controlsBusy || (board.player === "offline" && !joining && !snap?.busy && !open.length && !board.schedule)}>
          <IconPlayerStop size={17} />
        </Button>
        <button type="button" className="mc-connection" data-disconnect={disconnectable}
          disabled={controlsBusy || board.player === "disconnecting" || (joining && !disconnectable)}
          onClick={() => action(disconnectable ? "disconnect" : "connect")}>
          {disconnectable ? <IconPlugOff size={16} /> : <IconPlug size={16} />}
          {disconnectable ? t.disconnect : t.connect}
        </button>
        <Dialog.Root open={stopOpen} onOpenChange={setStopOpen}>
          <Dialog className="chat-dialog mc-stop-dialog">
            <Dialog.Title>{t.stopTitle}</Dialog.Title><Dialog.Description>{t.stopText}</Dialog.Description>
            <div className="chat-dialog-actions">
              <Dialog.Close render={<Button variant="secondary">{common.cancel}</Button>} />
              <button type="button" className="mc-stop" disabled={controlsBusy} onClick={() => { setStopOpen(false); action("stop-all"); }}>{t.stopConfirm}</button>
            </div>
          </Dialog>
        </Dialog.Root>
      </>}
    </header>}
    {problem && <p role="alert" className="chat-error-text mc-problem">{problem}</p>}
    {!snap ? <div className="mc-empty">{stale ? <Button variant="secondary" onClick={refresh}>{common.retry}</Button> : <Loader size={20} />}</div> : !board ?
      admin ? <div className="mc-empty"><PlayerIcon png={snap.profile?.head} />
        <h2>{!snap.configured ? "Minecraft is unavailable" : snap.profile ? "Setup incomplete" : "No Minecraft bot"}</h2>
        {snap.configured && <p>This user hasn’t finished setting up a Minecraft player.</p>}
      </div> :
      <Setup snap={snap} preview={preview} change={() => { setPreview(undefined); setError(undefined); }} action={action} pending={pending} /> : <>
        <nav className="mc-menu" aria-label={common.minecraft}>
          {([["messages",IconMessageCircle],["files",IconFiles],["notebook",IconBook2],["chat",IconMessage],
            ["inventory",IconBackpack],["route",IconRoute],["terra",IconRobot],["all",IconTerminal2]] as const)
            .map(([v, Icon]) => <button key={v} type="button" aria-label={t[v]} aria-pressed={view === v} onClick={() => setView(v)}>
              <Icon size={16} /><span>{t[v]}</span></button>)}
        </nav>
        {last && <div className="mc-place" data-current={online} title={t.seen + " · " + new Date(last.at).toLocaleString()}>
          <Location last={last} /><Vitals last={last} />
        </div>}
        {!admin && view === "messages" && online && !open.some(keepsPlayerOnline) && <p className="mc-chat-policy">{t.idlePolicy}</p>}
        {view === "messages" && open.length > 0 && <section className="mc-tasks">
          <div className="mc-taskbar">
            <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}><IconListCheck size={17} />{t.tasks} · {open.length}<IconChevronDown size={14} /></button>
            {expanded && board.progress && <p className="mc-progress" title={progress}>{new Date(board.progress.at).toLocaleTimeString()} · {progress}</p>}
            {!admin && open.length > 0 && <Button size="sm" variant="ghost" disabled={pending || (board.paused && board.player === "recovering")} onClick={() => action(board.paused ? "resume" : "pause")}>
              {board.paused ? <IconPlayerPlay size={15} /> : <IconPlayerPause size={15} />}{board.paused ? t.resume : t.pause}</Button>}
          </div>
          {expanded && <ul>{open.map(task =>
            <li key={task.id} data-state={task.state}>
              <span>{board.paused && openTask(task) ? t.paused : t[task.state]}</span>
              <div>{task.title}{task.detail && <small>{task.detail}</small>}</div>
              {!admin && openTask(task) && <Button variant="ghost" size="sm" disabled={pending} onClick={() => action("stop", { task: task.id })}>{common.cancel}</Button>}
            </li>)}</ul>}
        </section>}
        {view === "costs" ? admin?.costs(snap) : snap.panel && snap.panel !== panel && panel !== "board" ? <div className="chat-scroller">
          <div className="chat-viewport"><div className="chat-transcript"><TranscriptSkeleton /></div></div>
        </div> : view === "messages" || view === "terra" ? <MinecraftChat key={view + snap.thread?.id} snap={snap} drafts={drafts}
          maxFileBytes={maxFileBytes ?? snap.maxFileBytes ?? 0} terra={view === "terra"} action={admin ? undefined : action} refresh={refresh} fail={() => setError(t.failed)} />
          : view === "notebook" ? <MinecraftNotebook key={snap.server?.address} revision={snap.thread?.lastActivity} />
          : <PlayerPanel view={view} key={view + snap.server?.address} snap={snap} fail={() => setError(t.failed)} />}
        {view === "chat" && <footer className="mc-chat-policy">{board.owner ? (board.trustServerWhispers ? t.ownerRelayed : t.ownerChat).replace("{name}", board.owner.name) : t.safe}</footer>}
      </>}
  </div>;
}

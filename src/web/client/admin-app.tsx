import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button as BaseButton } from "@base-ui/react/button";
import { Input } from "@base-ui/react/input";
import { IconArchive, IconArrowDown, IconArrowLeft, IconBrain, IconChartBar, IconChevronRight, IconFingerprint, IconFolderOpen, IconGitFork, IconKey, IconLoader2, IconLock, IconMessage, IconMessageChatbot, IconMoon, IconSearch, IconSun, IconUsers } from "@tabler/icons-react";
import { startPoll, type PollState } from "./request-state.js";
import { AdminGate } from "./auth.js";
import { BrandMark } from "./brand.js";
import { apiJson } from "./api.js";
import { Memories } from "./memories.js";
import { CodexConnection } from "./codex-connection.js";
import { AllowedUsers } from "./allowed-users.js";
import { AdminPasskeyOffer, AdminSignIn, useAdminPasskeys } from "./admin-passkeys.js";
import { userLabel, type WebAttachment, type WebHistory, type WebMessage, type WebPage, type WebThread, type WebUser } from "../types.js";
import { AttachmentLoader, type LoadedAttachment } from "./attachments.js";
import { RichText } from "./rich-text.js";
import { Button } from "./components/ui/button.js";
import { FileAttachment } from "./file-attachment.js";
import { cn } from "./lib/utils.js";
import { ThinkingDetails } from "./thinking-details.js";
import { ThreadActivity, activityLabel } from "./thread-activity.js";
import { MessageUsage, ThreadUsage, UsageDashboard } from "./usage.js";
import { isUuid } from "../../utils/uuid.js";

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  return apiJson<T>(url, { signal });
}
const timestamp = (value: number) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });


function Notice({ title, description }: { title: string; description?: string }) {
  return <div className="notice"><h3>{title}</h3>{description && <p>{description}</p>}</div>;
}
function Loading() { return <div className="loading" role="status"><IconLoader2 className="activity-spinner" size={16} aria-hidden="true" />Loading…</div>; }
function Failure({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="failure" role="alert">{message}{retry && <Button variant="outline" size="sm" onClick={retry}>Retry</Button>}</div>;
}

type AdminView = "users" | "threads" | "messages" | "memories" | "codex" | "allowed-users" | "sign-in" | "usage";
function selection() {
  const params = new URLSearchParams(location.search);
  const parse = (name: string) => { const value = Number(params.get(name)); return Number.isSafeInteger(value) && value > 0 ? value : null; };
  const thread = params.get("thread");
  const threadId = thread !== null && isUuid(thread) ? thread : null;
  const userId = parse("user");
  const section = params.get("view");
  let view: AdminView;
  if (section === "codex" || section === "allowed-users" || section === "sign-in") view = section;
  else if (threadId) view = "messages";
  else if (section === "usage") view = "usage";
  else if (userId && section === "memories") view = "memories";
  else view = userId ? "threads" : "users";
  return { view, userId, threadId, threadUsage: view === "messages" && (params.get("usage") === "thread" || section === "usage") };
}

function usePages<T extends Pick<WebUser, "id"> | Pick<WebThread, "id">>(url: string | null) {
  const [items, setItems] = useState<T[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [poll, setPoll] = useState<PollState<string>>({ kind: "ready" });
  const error = "error" in poll ? poll.error : "";
  const loading = poll.kind === "loading" || poll.kind === "retrying";
  const [revision, setRevision] = useState(0);
  const count = useRef(1);
  const more = useCallback(() => { count.current++; setRevision(v => v + 1); }, []);
  useEffect(() => { if (url) { count.current = 1; setItems([]); setNext(null); } }, [url]);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let busy = false;
    const load = async () => {
      if (busy || document.hidden) return;
      busy = true;
      setPoll(startPoll);
      try {
        const all: T[] = [];
        let offset: number | null = 0;
        for (let page = 0; page < count.current && offset !== null; page++) {
          const result: WebPage<T> = await get(`${url}${url.includes("?") ? "&" : "?"}offset=${offset}`, controller.signal);
          all.push(...result.items);
          offset = result.nextOffset;
        }
        if (!controller.signal.aborted) { setItems([...new Map(all.map(item => [item.id, item])).values()]); setNext(offset); setPoll({ kind: "ready" }); }
      } catch (err) { if (!controller.signal.aborted) setPoll({ kind: "failed", error: String(err instanceof Error ? err.message : err) }); }
      finally { busy = false; }
    };
    void load();
    const interval = setInterval(() => void load(), 10_000);
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { controller.abort(); clearInterval(interval); document.removeEventListener("visibilitychange", visible); };
  }, [url, revision]);
  return { items, next, more, error, loading, retry: () => setRevision(v => v + 1) };
}

function ThemeToggle() {
  const [dark, setDark] = useState(() => document.documentElement.dataset.mode === "dark");
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.dataset.mode === "dark"));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
    return () => observer.disconnect();
  }, []);
  return <Button variant="ghost" size="icon-sm" aria-label={`Switch to ${dark ? "light" : "dark"} theme`} title={`Switch to ${dark ? "light" : "dark"} theme`} onClick={() => window.dispatchEvent(new Event("conversation-theme"))}>{dark ? <IconSun aria-hidden="true" /> : <IconMoon aria-hidden="true" />}</Button>;
}

function App() {
  const [selected, setSelected] = useState(selection);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const view = selected.view === "usage" || selected.view === "codex" || selected.view === "allowed-users" || selected.view === "sign-in" ? selected.view : "conversations";
  const passkeys = useAdminPasskeys();
  const users = usePages<WebUser>(view !== "conversations" ? null : `/api/users?q=${encodeURIComponent(query)}`);
  const threads = usePages<WebThread>(selected.userId && view === "conversations" ? `/api/users/${selected.userId}/threads` : null);
  const user = users.items.find(u => u.id === selected.userId);
  useEffect(() => { const timeout = setTimeout(() => setQuery(search), 250); return () => clearTimeout(timeout); }, [search]);
  useEffect(() => { const pop = () => setSelected(selection()); window.addEventListener("popstate", pop); return () => window.removeEventListener("popstate", pop); }, []);
  const navigate = (userId: number | null, threadId: string | null, usage = false) => {
    const params = new URLSearchParams();
    if (userId) params.set("user", String(userId));
    if (threadId) params.set("thread", String(threadId));
    if (usage) { if (threadId) params.set("usage", "thread"); else params.set("view", "usage"); }
    history.pushState(null, "", `/admin${params.size ? `?${params}` : ""}`);
    setSelected(selection());
  };
  const openCodex = () => { history.pushState(null, "", "/admin?view=codex"); setSelected(selection()); };
  const openAllowedUsers = () => { history.pushState(null, "", "/admin?view=allowed-users"); setSelected(selection()); };
  const openSignIn = () => { history.pushState(null, "", "/admin?view=sign-in"); setSelected(selection()); };
  const openMemories = () => { history.pushState(null, "", `/admin?user=${selected.userId}&view=memories`); setSelected(selection()); };
  const screen = selected.view === "memories" ? "messages" : selected.view;
  return <div className="app-shell">
    <a className="skip-link" href="#main-content">Skip to main content</a>
    <nav className="app-navigation" aria-label="Main navigation">
      <a className="nav-brand" href="/admin" aria-label="AI KaRiLaA home" onClick={event => { event.preventDefault(); navigate(null, null); }}><BrandMark /><span>AI KaRiLaA</span></a>
      <div className="nav-destinations">
        <BaseButton className="nav-item" aria-current={view === "conversations" ? "page" : undefined} onClick={() => navigate(null, null)}><IconMessage aria-hidden="true" /><span>Conversations</span></BaseButton>
        <BaseButton className="nav-item" aria-current={view === "usage" ? "page" : undefined} onClick={() => navigate(null, null, true)}><IconChartBar aria-hidden="true" /><span>Usage</span></BaseButton>
        <BaseButton className="nav-item" aria-current={view === "codex" ? "page" : undefined} onClick={openCodex}><IconKey aria-hidden="true" /><span>Codex</span></BaseButton>
        <BaseButton className="nav-item" aria-current={view === "allowed-users" ? "page" : undefined} onClick={openAllowedUsers}><IconUsers aria-hidden="true" /><span>Allowed users</span></BaseButton>
        {passkeys.available && <BaseButton className="nav-item" aria-current={view === "sign-in" ? "page" : undefined} onClick={openSignIn}><IconFingerprint aria-hidden="true" /><span>Sign-in</span></BaseButton>}
      </div>
      <div className="nav-account"><ThemeToggle /><a className="nav-item nav-chat" href="/" aria-label="Back to chat" title="Back to chat"><IconMessageChatbot aria-hidden="true" /><span>Back to chat</span></a></div>
    </nav>
    <div className="workspace" data-screen={screen} data-view={view}>
    {view === "conversations" && <>
    <aside className="users-pane pane" aria-label="People">
      <div className="pane-tools"><label className="search-label" htmlFor="user-search"><IconSearch size={16} aria-hidden="true" /><Input id="user-search" type="search" aria-label="Find a person" placeholder="Search people…" value={search} onChange={e => setSearch(e.target.value)} /></label></div>
      <div className="list-caption"><IconUsers aria-hidden="true" className="size-3.5" /><span>People</span><span className="list-count">{users.items.length}{users.next !== null ? "+" : ""}</span></div>
      <div className="pane-scroll">
        {users.error && <Failure message={users.error} retry={users.retry} />}
        {!users.items.length && users.loading ? <Loading /> : !users.items.length && !users.error ? <Notice title={query ? "No matching people" : "Your inbox starts here"} description={query ? "Try a name, username, or Telegram ID." : "People appear here after they message your Telegram bot."} /> : null}
        <div className="user-list">{users.items.map(u => <BaseButton key={u.id} className={cn("user-row", selected.userId === u.id && "selected")} onClick={() => navigate(u.id, null)} aria-current={selected.userId === u.id ? "true" : undefined}>
          <span className="initial" aria-hidden="true">{(u.name || u.username || "?").slice(0, 1).toUpperCase()}</span><span className="user-copy"><span className="user-name"><strong>{userLabel(u)}</strong>{u.username && u.name && <span>{u.name}</span>}</span><small>{u.threadCount} {u.threadCount === 1 ? "conversation" : "conversations"} · <time dateTime={new Date(u.lastActivity).toISOString()} title={timestamp(u.lastActivity)}>{new Date(u.lastActivity).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</time></small></span><IconChevronRight size={14} className="user-chevron" aria-hidden="true" />
        </BaseButton>)}</div>
        {users.next !== null && <Button className="m-4" variant="outline" onClick={users.more} disabled={users.loading}>Load more people</Button>}
      </div>
    </aside>
    <aside className="threads-pane pane" aria-label="Conversations">
      <header className="pane-header"><Button className="mobile-back" variant="ghost" size="icon-sm" aria-label="Back to people" onClick={() => navigate(null, null)}><IconArrowLeft aria-hidden="true" /></Button><div><h2>{user ? userLabel(user) : "Threads"}</h2>{selected.userId && <details className="person-details"><summary>Details</summary><p>Telegram ID {selected.userId}</p></details>}</div></header>
      {selected.userId && <div className="person-usage"><Button variant="ghost" onClick={openMemories} aria-pressed={selected.view === "memories"}><IconBrain aria-hidden="true" /> Memories</Button><Button variant="ghost" onClick={() => navigate(selected.userId, null, true)}><IconChartBar aria-hidden="true" /> Usage</Button></div>}
      <div className="pane-scroll thread-list">
        {threads.error && <Failure message={threads.error} retry={threads.retry} />}
        {!selected.userId ? null : !threads.items.length && threads.loading ? <Loading /> : !threads.items.length ? <Notice title="No conversations yet" /> : <div className="conversation-list">{threads.items.map(t => <BaseButton key={t.id} className={cn("thread-row", selected.threadId === t.id && "selected")} aria-current={selected.threadId === t.id ? "true" : undefined} onClick={() => navigate(selected.userId, t.id)}>
          <span className="thread-icon" aria-hidden="true">{t.archived ? <IconArchive aria-hidden="true" size={17} /> : <IconMessage aria-hidden="true" size={17} />}</span>
          <span className="thread-copy"><strong>{t.title}</strong><time dateTime={new Date(t.lastActivity).toISOString()}>{new Date(t.lastActivity).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</time>
            {(t.archived || t.parentThreadId) && <span className="thread-labels">{t.archived && <span>Archived</span>}{t.parentThreadId && <span><IconGitFork aria-hidden="true" size={13} /> Fork</span>}</span>}
            {!threads.error && t.activity && <span className="thread-row-activity"><span className="status-dot" />{activityLabel(t.activity)}</span>}
          </span>
        </BaseButton>)}</div>}
        {threads.next !== null && <Button variant="outline" className="mt-4" disabled={threads.loading} onClick={threads.more}>Load more conversations</Button>}
      </div>
    </aside>
    </>}
    <main id="main-content" tabIndex={-1} className="messages-pane pane" aria-label={selected.view === "memories" ? "Saved memories" : selected.view === "codex" ? "Codex connection" : selected.view === "allowed-users" ? "Allowed users" : selected.view === "sign-in" ? "Sign-in" : selected.view === "usage" ? "Usage statistics" : "Message history"}>
      {selected.view === "memories" && selected.userId ? <Memories key={selected.userId} load={(offset, signal) => apiJson(`/api/users/${selected.userId}/memories?offset=${offset}`, { signal })} back={() => navigate(selected.userId, null)} /> : selected.view === "codex" ? <CodexConnection /> : selected.view === "allowed-users" ? <AllowedUsers /> : selected.view === "sign-in" && passkeys.available ? <AdminSignIn passkeys={passkeys} /> : selected.view === "usage" ? <UsageDashboard key={selected.userId} userId={selected.userId} title={selected.userId ? user ? userLabel(user) : `Telegram ID ${selected.userId}` : "All conversations"} back={() => navigate(selected.userId, null)} all={() => navigate(null, null, true)} openThread={navigate} /> : selected.threadId ? <Transcript key={selected.threadId} threadId={selected.threadId} back={() => navigate(selected.userId, null)} showUsage={selected.threadUsage} /> : <><header className="pane-header"><div><h2>Messages</h2></div><span className="read-only-label"><IconLock aria-hidden="true" size={13} /> Read-only</span></header><div className="welcome"><div className="welcome-mark"><IconFolderOpen size={28} aria-hidden="true" /></div><Notice title={selected.userId ? "Select a conversation" : "Select a person"} description={selected.userId ? "Choose a thread to view its messages and shared files." : "Then choose a conversation to view its messages."} /></div></>}
    </main>
    </div>
    <AdminPasskeyOffer offer={passkeys.offer} />
  </div>;
}

function Transcript({ threadId, back, showUsage }: { threadId: string; back: () => void; showUsage: boolean }) {
  const [data, setData] = useState<WebHistory | null>(null);
  const dataRef = useRef<WebHistory | null>(null);
  const [poll, setPoll] = useState<PollState<string>>({ kind: "ready" });
  const error = "error" in poll ? poll.error : "";
  const busy = poll.kind === "loading" || poll.kind === "retrying";
  const [revision, setRevision] = useState(0);
  const [files, setFiles] = useState(new Map<string, LoadedAttachment>());
  const [loader] = useState(() => new AttachmentLoader(threadId, setFiles));
  const autoLoad = useCallback((file: WebAttachment) => loader.load(file, "auto"), [loader]);
  const controller = useRef<AbortController | null>(null);
  const fetching = useRef<AbortSignal | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const scrollPosition = useRef<{ top: number; height: number } | null>(null);
  const positioned = useRef(false);
  const [canJump, setCanJump] = useState(false);
  const checkScroll = () => {
    const node = viewport.current;
    if (node) setCanJump(node.scrollHeight - node.scrollTop - node.clientHeight > 40);
  };
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !data) return;
    if (scrollPosition.current) {
      node.scrollTop = scrollPosition.current.top + node.scrollHeight - scrollPosition.current.height;
      scrollPosition.current = null;
    } else if (!positioned.current) {
      node.scrollTop = node.scrollHeight;
      positioned.current = true;
    }
    checkScroll();
  }, [data?.messages]);
  useEffect(() => {
    const content = viewport.current?.firstElementChild;
    if (!content) return;
    const observer = new ResizeObserver(checkScroll);
    observer.observe(content);
    return () => observer.disconnect();
  }, [Boolean(data)]);
  const load = useCallback(async (older = false) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || fetching.current === signal) return;
    fetching.current = signal; setPoll(startPoll);
    try {
      const previous = dataRef.current;
      let cursor: number | null = older ? previous?.olderCursor ?? null : previous?.messages.slice(-50)[0]?.id ?? null;
      let latest: WebHistory;
      const received: WebMessage[] = [];
      do {
        latest = await get<WebHistory>(`/api/threads/${threadId}/messages${cursor === null ? "" : `?${older ? "before" : "after"}=${cursor}`}`, signal);
        received.push(...latest.messages);
        cursor = older ? null : latest.newerCursor;
      } while (cursor !== null);
      if (signal.aborted) return;
      const messages = [...new Map([...(previous?.messages ?? []), ...received].map(m => [m.id, m])).values()].sort((a, b) => a.id - b.id);
      const merged = { ...latest, messages, olderCursor: older || !previous ? latest.olderCursor : previous.olderCursor };
      if (older && viewport.current) scrollPosition.current = { top: viewport.current.scrollTop, height: viewport.current.scrollHeight };
      dataRef.current = merged; setData(merged); setPoll({ kind: "ready" });
    } catch (err) { if (!signal.aborted) setPoll({ kind: "failed", error: err instanceof Error ? err.message : "Could not load this conversation." }); }
    finally { if (fetching.current === signal) fetching.current = null; }
  }, [threadId]);
  useEffect(() => {
    controller.current = new AbortController();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!document.hidden) await load();
      if (!stopped) timer = setTimeout(() => void poll(), dataRef.current?.thread.activity ? 3_000 : 10_000);
    };
    void poll();
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { stopped = true; controller.current?.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, [load, revision]);
  useEffect(() => () => loader.dispose(), [loader]);
  return <>
    <header className="pane-header conversation-header"><Button className="mobile-back" variant="ghost" size="icon-sm" aria-label="Back to conversations" onClick={back}><IconArrowLeft aria-hidden="true" /></Button><div><h2>{data?.thread.title ?? "Conversation"}</h2><p>{data ? userLabel(data.user) : "Loading messages"}</p><ThreadActivity activity={data?.thread.activity} unavailable={Boolean(error && data)} /></div>{data?.thread.archived && <span className="archive-label">Archived</span>}</header>
    {error && <div className="px-5"><Failure message={error} retry={() => setRevision(v => v + 1)} /></div>}
    <ThreadUsage threadId={threadId} initiallyOpen={showUsage} />
    {!data ? !error && <Loading /> : <>
      {data.thread.parentThreadId && <div className="fork-note"><IconGitFork aria-hidden="true" className="size-3.5" />Forked conversation</div>}
      <div className="message-scroller">
        <div ref={viewport} className="message-viewport" tabIndex={0} aria-label="Conversation messages" onScroll={checkScroll}><div className="transcript" aria-live="off">
          {data.olderCursor !== null && <div className="flex justify-center"><Button variant="outline" disabled={busy} onClick={() => void load(true)}>Load older</Button></div>}
          {!data.messages.length && <Notice title="No messages yet" />}
          {data.messages.map((message, index) => <div key={message.id} data-message-id={message.id}>
            {(message.threadId !== data.messages[index - 1]?.threadId && (message.threadId !== threadId || index > 0)) && <div className="history-boundary">{message.threadId === threadId ? "This conversation" : `Inherited from ${data.chain.find(t => t.id === message.threadId)?.title ?? "parent conversation"}`}</div>}
            <article className="message" data-role={message.role}>
              <header className={message.role === "system" ? undefined : "sr-only"}>{message.role === "user" ? userLabel(data.user) : message.role === "assistant" ? "Bot" : "System"}</header>
              {message.thinking && <ThinkingDetails text={message.thinking} />}
              {message.text && <div className="message-bubble"><RichText text={message.text} /></div>}
              {message.attachments.map(file => <FileAttachment key={file.id} file={file} messageText={message.text} messageAttachments={message.attachments} state={files.get(file.id)} maxBytes={data.maxFileBytes}
                autoLoad={file.size !== null && file.size > 0 && file.size <= data.autoLoadMaxBytes ? autoLoad : undefined}
                load={(allowSandbox = false) => loader.load(file, "download", true, allowSandbox)} />)}
              <footer><time dateTime={new Date(message.createdAt).toISOString()}>{timestamp(message.createdAt)}</time></footer>
              {message.role === "assistant" && <MessageUsage usage={message.usage} />}
            </article>
          </div>)}
        </div></div>{canJump && <Button className="jump-to-latest" variant="outline" size="icon-sm" aria-label="Jump to latest" onClick={() => { const node = viewport.current; if (node) node.scrollTop = node.scrollHeight; }}><IconArrowDown aria-hidden="true" /></Button>}
      </div>
    </>}
  </>;
}

export function AdminApp() {
  return <AdminGate><App /></AdminGate>;
}

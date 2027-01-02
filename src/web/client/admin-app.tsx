import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Sidebar, useSidebar } from "@cloudflare/kumo/components/sidebar";
import { cn } from "@cloudflare/kumo/utils";
import { IconArchive, IconArrowDown, IconBrain, IconBrandApple, IconBrandLinux, IconBrandWindows, IconChartBar, IconCube, IconChevronRight, IconDevices, IconFingerprint, IconGitFork, IconKey, IconLoader2, IconLock, IconMessage, IconMessageChatbot, IconMoon, IconSearch, IconShieldCheck, IconSun, IconUser, IconUsers, IconX } from "@tabler/icons-react";
import { AdminHeader, AdminPage } from "./admin-page.js";
import { WorkspaceShell, WorkspaceSidebarHeader } from "./chat/shell-parts.js";
import { ThreadPreview } from "./chat/thread-list.js";
import { chatFormat } from "./chat/strings.js";
import { startPoll, type PollState } from "./request-state.js";
import { useTheme } from "./use-theme.js";
import { AdminGate, useAdminAccount } from "./auth.js";
import { apiJson } from "./api.js";
import { Memories } from "./memories.js";
import { CodexConnection, CodexNotice } from "./codex-connection.js";
import { AllowedUsers } from "./allowed-users.js";
import { AdminPasskeyOffer, AdminSignIn, useAdminPasskeys } from "./admin-passkeys.js";
import { userLabel, type WebMessage, type WebPage, type WebThread, type WebUser } from "../types.js";
import type { AdminDevice } from "../admin-types.js";
import type { ChatHistory, ChatThread } from "../chat-types.js";
import { adminAttachmentSource } from "./attachments.js";
import { mergeMessages, TranscriptContent, useLiveChain, useTranscriptScroll } from "./chat/transcript.js";
import { AdminMinecraft } from "./admin-minecraft.js";
import { UserProfile } from "./user-profile.js";
import { ThreadActivity, activityLabel } from "./thread-activity.js";
import { ComputerLabel, MessageUsage, ThreadUsage, UsageDashboard } from "./usage.js";
import { isUuid } from "../../utils/uuid.js";

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  return apiJson<T>(url, { signal });
}

function Notice({ title, description }: { title: string; description?: string }) {
  return <div className="notice"><h3>{title}</h3>{description && <p>{description}</p>}</div>;
}
function Loading() { return <div className="loading" role="status"><IconLoader2 className="activity-spinner" size={16} aria-hidden="true" />Loading…</div>; }
function Failure({ message, retry }: { message: string; retry?: () => void }) {
  return <div className="failure" role="alert">{message}{retry && <Button variant="secondary" size="sm" onClick={retry}>Retry</Button>}</div>;
}

function selection() {
  const params = new URLSearchParams(location.search);
  const view = params.get("view");
  if (view === "codex" || view === "allowed-users" || view === "sign-in") return { view, userId: null, threadId: null } as const;
  const user = Number(params.get("user"));
  const userId = Number.isSafeInteger(user) && user > 0 ? user : null;
  const threadId = params.get("thread");
  if (threadId && isUuid(threadId)) {
    return { view: "messages", userId, threadId, threadUsage: params.get("usage") === "thread" || view === "usage" } as const;
  }
  if (view === "usage") return { view, userId, threadId: null } as const;
  if (!userId) return { view: "users", userId: null, threadId: null } as const;
  return { view: view === "minecraft" || view === "memories" || view === "profile" || view === "devices" ? view : "threads", userId, threadId: null } as const;
}

type DirectoryItem = WebUser | WebThread | AdminDevice;

function usePages<T extends DirectoryItem>(url: string | null) {
  const [items, setItems] = useState<T[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [poll, setPoll] = useState<PollState<string>>({ kind: "loading" });
  const error = "error" in poll ? poll.error : "";
  const loading = poll.kind === "loading" || poll.kind === "retrying";
  const [revision, setRevision] = useState(0);
  const count = useRef(1);
  const more = useCallback(() => { count.current++; setRevision(v => v + 1); }, []);
  // Keep loaded pages when a settings view pauses polling. Never show another user's rows.
  const [scope, setScope] = useState(url);
  if (url && scope !== url) {
    setScope(url);
    setItems([]);
    setNext(null);
    setPoll({ kind: "loading" });
  }
  useEffect(() => { count.current = 1; }, [scope]);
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

const sections = [
  { id: "conversations", label: "Conversations", icon: IconMessage },
  { id: "usage", label: "Usage", icon: IconChartBar },
  { id: "allowed-users", label: "Allowed users", icon: IconUsers },
  { id: "codex", label: "Codex", icon: IconKey },
  { id: "sign-in", label: "Sign-in", icon: IconFingerprint },
] as const;

function useDirectorySearch(id: "user-search" | "device-search") {
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const people = id === "user-search";
  useEffect(() => {
    const timeout = setTimeout(() => setQuery(search.trim()), 250);
    return () => clearTimeout(timeout);
  }, [search]);
  const field = <div className="admin-search">
    <label htmlFor={id}><IconSearch size={18} aria-hidden="true" /></label>
    <input ref={searchInput} id={id} type="search" aria-label={people ? "Find a person" : "Find a device"}
      placeholder={people ? "Name, username or Telegram ID" : "Computer name or operating system"} maxLength={200} value={search} onChange={e => setSearch(e.target.value)} />
    {search ? <Button variant="ghost" shape="square" aria-label="Clear search" onClick={() => {
      setSearch(""); setQuery(""); searchInput.current?.focus();
    }}><IconX size={17} aria-hidden="true" /></Button> : people && <kbd aria-hidden="true">{/Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>}
  </div>;
  return { field, query };
}

function App() {
  const [selected, setSelected] = useState(selection);
  const [usageDays, setUsageDays] = useState(30);
  const { field, query } = useDirectorySearch("user-search");
  const { isMobile, openMobile, setOpenMobile, open } = useSidebar();
  const account = useAdminAccount();
  const theme = useTheme();
  const passkeys = useAdminPasskeys();
  const { view, userId, threadId } = selected;
  const section = sections.find(item => item.id === view) ?? sections[0];
  const browsing = section.id === "conversations";
  const users = usePages<WebUser>(browsing ? `/api/users?q=${encodeURIComponent(query)}` : null);
  const threads = usePages<ChatThread>(userId && browsing ? `/api/users/${userId}/threads` : null);
  const user = users.items.find(u => u.id === userId);
  const name = user ? userLabel(user) : `Telegram ID ${userId}`;
  const themeLabel = `Switch to ${theme.dark ? "light" : "dark"} theme`;

  useEffect(() => {
    const pop = () => { setSelected(selection()); setOpenMobile(false); };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [setOpenMobile]);

  const visit = useCallback((url: string, focus = "main-content") => {
    if (url !== location.pathname + location.search) history.pushState(null, "", url);
    setSelected(selection());
    if (isMobile) setOpenMobile(false);
    requestAnimationFrame(() => document.getElementById(focus)?.focus());
  }, [isMobile, setOpenMobile]);
  const home = () => visit("/admin");
  const findPerson = useCallback(() => visit("/admin", "user-search"), [visit]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.code !== "KeyK" || document.querySelector('[role="dialog"]')) return;
      event.preventDefault();
      findPerson();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [findPerson]);
  const openThread = (person: number, id: string, usage = false) => visit(`/admin?user=${person}&thread=${id}${usage ? "&usage=thread" : ""}`);
  const back = () => visit(userId ? `/admin?user=${userId}` : "/admin");
  const openProfile = (id: number) => visit(`/admin?user=${id}&view=profile`);
  const openDevices = () => visit(`/admin?user=${userId}&view=devices`);
  const openMemories = () => visit(`/admin?user=${userId}&view=memories`);
  const openMinecraft = () => visit(`/admin?user=${userId}&view=minecraft`);
  const openUsage = () => visit(`/admin?user=${userId}&view=usage`);
  const people = <PeopleList users={users} activeId={userId} filtered={Boolean(query)} onSelect={id => visit(`/admin?user=${id}`)} />;
  const conversations = userId && <ConversationList threads={threads} activeId={threadId} onSelect={id => openThread(userId, id)} />;

  function content() {
    switch (view) {
      case "codex": return <CodexConnection />;
      case "allowed-users": return <AllowedUsers />;
      case "devices": return <AdminDevices key={userId} userId={userId} name={name} back={back} />;
      case "sign-in": return <AdminSignIn passkeys={passkeys} />;
      case "usage": return <UsageDashboard key={userId} userId={userId} title={userId ? name : "All conversations"} back={back}
        days={usageDays} setDays={setUsageDays} all={() => visit("/admin?view=usage")}
        openUser={id => visit(`/admin?user=${id}&view=usage`)} openThread={openThread} />;
      case "minecraft": return <AdminMinecraft key={userId} userId={userId} name={name} back={back} />;
      case "profile": return <UserProfile key={userId} userId={userId} back={back} openThread={id => openThread(userId, id)}
        openMinecraft={openMinecraft} openMemories={openMemories} openUsage={openUsage} openDevices={openDevices} />;
      case "memories": return <div className="chat-view chat-memories">
        <Memories key={userId} renderHeader={props => <AdminHeader {...props} back={back} icon={IconBrain} />} load={(offset, signal) => apiJson(`/api/users/${userId}/memories?offset=${offset}`, { signal })} />
      </div>;
      case "messages": return <Transcript key={threadId} threadId={threadId} back={back} openProfile={openProfile} showUsage={selected.threadUsage} />;
      case "threads": return <AdminPage key={userId} title={name} icon={IconUser} description={user ? [user.username && user.name, `Telegram ID ${userId}`].filter(Boolean).join(" · ") : undefined} back={home} backLabel="Back to people">
        <div className="admin-person-actions" role="group" aria-label="User actions">
          <Button variant="secondary" onClick={() => openProfile(userId)} icon={<IconUser size={16} aria-hidden="true" />}>Profile</Button>
          <Button variant="secondary" onClick={openDevices} icon={<IconDevices size={16} aria-hidden="true" />}>Devices</Button>
          <Button variant="secondary" onClick={openMemories} icon={<IconBrain size={16} aria-hidden="true" />}>Memories</Button>
          <Button variant="secondary" onClick={openMinecraft} icon={<IconCube size={16} aria-hidden="true" />}>Minecraft</Button>
          <Button variant="secondary" onClick={openUsage} icon={<IconChartBar size={16} aria-hidden="true" />}>Usage</Button>
        </div>
        {conversations}
      </AdminPage>;
      case "users": return <div className="chat-view chat-home">
        <AdminHeader title="Conversations" icon={IconMessage} refresh={users.retry} busy={users.loading} refreshLabel="Refresh people" />
        <div className="chat-home-body admin-directory">
          {field}
          {people}
        </div>
      </div>;
    }
  }

  return <>
    {!isMobile && open && <a className="skip-link" href="#main-content">Skip to main content</a>}
    <Sidebar className="chat-sidebar admin-sidebar" role="navigation" aria-label="Main navigation" inert={isMobile ? undefined : !open}>
      <WorkspaceSidebarHeader href="/admin" onHome={home} collapseLabel="Collapse navigation" />
      <div className="chat-sidebar-actions">
        <a className="chat-side-action chat-new" href="/"><IconMessageChatbot size={18} aria-hidden="true" />Back to chat</a>
        <button type="button" className="chat-side-action" title="Search people (Ctrl/⌘ K)" aria-keyshortcuts="Control+K Meta+K" aria-label="Search people" onClick={findPerson}><IconSearch size={18} aria-hidden="true" /></button>
      </div>
      <Sidebar.Content className="chat-sidebar-content">
        <div className="chat-sidebar-pages admin-sections">
          {sections.map(({ id, label, icon: Icon }) => id === "sign-in" && !passkeys.available ? null :
            <button key={id} type="button" className="chat-side-action" aria-current={section.id === id ? "page" : undefined} onClick={() => visit(id === "conversations" ? "/admin" : `/admin?view=${id}`)}>
              <Icon size={18} aria-hidden="true" /><span>{label}</span>
            </button>)}
        </div>
        {browsing && userId && <div className="admin-related">
          {view === "threads" ? people : <>
            <button type="button" className="chat-side-action" onClick={back}><IconUser size={18} aria-hidden="true" /><span>{name}</span><IconChevronRight size={14} aria-hidden="true" /></button>
            {conversations}
          </>}
        </div>}
      </Sidebar.Content>
      <Sidebar.Footer className="chat-sidebar-foot h-auto! px-2! py-2!">
        <div className="admin-account">
          <span className="chat-avatar"><IconShieldCheck size={18} aria-hidden="true" /></span>
          <span className="chat-account-copy"><span className="chat-account-name">Admin</span><span className="chat-muted">Telegram ID {account.userId}</span></span>
          {theme.canToggle && <Button variant="ghost" shape="square" aria-label={themeLabel} title={themeLabel} onClick={theme.toggle}>
            {theme.dark ? <IconSun size={18} aria-hidden="true" /> : <IconMoon size={18} aria-hidden="true" />}
          </Button>}
        </div>
      </Sidebar.Footer>
    </Sidebar>
    <main id="main-content" tabIndex={-1} className="chat-main admin-main" inert={isMobile && openMobile}>
      {view !== "codex" && <CodexNotice open={() => visit("/admin?view=codex")} />}
      <AdminPasskeyOffer offer={passkeys.offer} />
      {content()}
    </main>
  </>;
}

const dates = chatFormat("en");

function ActivityDate({ time }: { time: number }) {
  const date = new Date(time);
  return <time className="chat-thread-meta" dateTime={date.toISOString()} title={dates.full(time)}>
    {date.toDateString() === new Date().toDateString() ? dates.time(time) : dates.runDate(time)}
  </time>;
}

type Pages<T extends DirectoryItem> = ReturnType<typeof usePages<T>>;

function DirectoryList({ title, pages, children, empty }: {
  title: string; pages: Pages<DirectoryItem>; children: ReactNode; empty: ReactNode;
}) {
  const { items, error, retry, loading, next, more } = pages;
  return <section className="admin-list" aria-label={title}>
    <h2>{title}<span>{items.length}{next !== null && "+"}</span></h2>
    {error && <Failure message={error} retry={retry} />}
    {!items.length && !error && (loading ? <Loading /> : empty)}
    <ul className="chat-thread-list">{children}</ul>
    {next !== null && <div className="chat-sidebar-more"><Button variant="ghost" disabled={loading} onClick={more}>Load more {title.toLowerCase()}</Button></div>}
  </section>;
}

const platforms = {
  windows: { label: "Windows", Icon: IconBrandWindows },
  macos: { label: "macOS", Icon: IconBrandApple },
  linux: { label: "Linux", Icon: IconBrandLinux },
};

function AdminDevices({ userId, name, back }: { userId: number; name: string; back: () => void }) {
  const { field, query } = useDirectorySearch("device-search");
  const devices = usePages<AdminDevice>(`/api/users/${userId}/devices?q=${encodeURIComponent(query)}`);
  return <div className="chat-view chat-home">
    <AdminHeader title="Devices" description={name} back={back} icon={IconDevices} refresh={devices.retry} busy={devices.loading} refreshLabel="Refresh devices" />
    <div className="chat-home-body admin-directory">
      {field}
      <DirectoryList title="Paired computers" pages={devices} empty={query
        ? <Notice title="No matching devices" description="Try another computer name or operating system." />
        : <Notice title="No paired computers yet" />}>
        {devices.items.map(device => {
          const { label, Icon } = platforms[device.platform];
          return <li key={device.id} className="admin-device">
            <span className={cn("admin-thread-icon", !device.online && "is-archived")}><Icon size={19} aria-hidden="true" /></span>
            <div className="admin-row-copy">
              <div className="admin-device-heading">
                <strong><bdi>{device.name}</bdi></strong>
                {devices.error ? <Badge variant="neutral">Status unavailable</Badge>
                  : <Badge variant={device.online ? "success" : "neutral"} appearance="dot">{device.online ? "Online" : "Offline"}</Badge>}
              </div>
              <div className="chat-muted">{label} · <time dateTime={new Date(device.pairedAt).toISOString()} title={dates.full(device.pairedAt)}>Paired {dates.day(device.pairedAt)}</time></div>
              {device.online && !devices.error && <>
                <div>Client {device.clientVersion || "unknown"}</div>
                <div className="chat-muted">{device.verified ? "Authenticated connection" : "Connection unavailable"} · {device.autoEnabled ? "Auto on" : "Auto off"} · {device.fullEnabled ? "Full access on" : "Full access off"}</div>
              </>}
            </div>
          </li>;
        })}
      </DirectoryList>
    </div>
  </div>;
}

function PeopleList({ users, activeId, filtered, onSelect }: {
  users: Pages<WebUser>; activeId: number | null; filtered: boolean; onSelect: (id: number) => void;
}) {
  return <DirectoryList title="People" pages={users} empty={filtered
    ? <Notice title="No matching people" description="Try another name, username or Telegram ID." />
    : <Notice title="No people yet" description="People appear here after they message your Telegram bot." />}>
    {users.items.map(user => {
      const active = activeId === user.id;
      const label = user.name || userLabel(user);
      return <li key={user.id}>
        <button type="button" className={cn("chat-thread admin-row", active && "is-active")} aria-current={active || undefined} onClick={() => onSelect(user.id)}>
          <span className="chat-avatar" aria-hidden="true">{label.replace(/^@/, "").split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join("").toUpperCase()}</span>
          <span className="admin-row-copy">
            <span className="chat-thread-line"><span className="chat-thread-title" title={label}>{label}</span>
              {user.name && user.username && <span className="admin-handle">@{user.username}</span>}
            </span>
            <span className="chat-thread-preview">{user.threadCount} {user.threadCount === 1 ? "conversation" : "conversations"} <span className="admin-person-id">· ID {user.id}</span></span>
          </span>
          <ActivityDate time={user.lastActivity} />
          <IconChevronRight size={16} aria-hidden="true" />
        </button>
      </li>;
    })}
  </DirectoryList>;
}

function ConversationList({ threads, activeId, onSelect }: {
  threads: Pages<ChatThread>; activeId: string | null; onSelect: (id: string) => void;
}) {
  return <DirectoryList title="Conversations" pages={threads} empty={<Notice title="No conversations yet" />}>
    {threads.items.map(thread => {
      const active = activeId === thread.id;
      const Icon = thread.archived ? IconArchive : thread.computer ? platforms[thread.computer.platform].Icon : IconMessage;
      return <li key={thread.id}>
        <button type="button" className={cn("chat-thread admin-row", active && "is-active")} aria-current={active || undefined} onClick={() => onSelect(thread.id)}>
          <span className={cn("admin-thread-icon", thread.archived && "is-archived")}><Icon size={19} aria-hidden="true" /></span>
          <span className="admin-row-copy">
            <span className="chat-thread-title" title={thread.title}>{thread.title}</span>
            {thread.preview && <span className="chat-thread-preview"><ThreadPreview text={thread.preview} /></span>}
            <span className="admin-thread-labels">
              {thread.computer && <ComputerLabel computer={thread.computer} />}
              {thread.archived && <span>Archived</span>}
              {thread.parentThreadId && <span><IconGitFork aria-hidden="true" size={13} />Fork</span>}
              {!threads.error && thread.activity && <span className="admin-activity">{activityLabel(thread.activity)}</span>}
            </span>
          </span>
          <ActivityDate time={thread.lastActivity} />
          <IconChevronRight size={16} aria-hidden="true" />
        </button>
      </li>;
    })}
  </DirectoryList>;
}

function Transcript({ threadId, back, openProfile, showUsage }: { threadId: string; back: () => void; openProfile: (id: number) => void; showUsage: boolean }) {
  const [usageVisible, setUsageVisible] = useState(showUsage);
  useEffect(() => setUsageVisible(showUsage), [showUsage]);
  const [data, setData] = useState<ChatHistory | null>(null);
  const dataRef = useRef<ChatHistory | null>(null);
  const [poll, setPoll] = useState<PollState<string>>({ kind: "ready" });
  const error = "error" in poll ? poll.error : "";
  const busy = poll.kind === "loading" || poll.kind === "retrying";
  const [revision, setRevision] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const fetching = useRef<AbortSignal | null>(null);
  const { viewport, capturePosition, showJump, measure, toBottom } = useTranscriptScroll(data);
  const load = useCallback(async (older = false) => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || fetching.current === signal) return;
    fetching.current = signal; setPoll(startPoll);
    try {
      const previous = dataRef.current;
      let cursor: number | null = older ? previous?.olderCursor ?? null : previous?.messages.slice(-50)[0]?.id ?? null;
      let latest: ChatHistory;
      const received: WebMessage[] = [];
      do {
        latest = await get<ChatHistory>(`/api/threads/${threadId}/messages${cursor === null ? "" : `?${older ? "before" : "after"}=${cursor}`}`, signal);
        received.push(...latest.messages);
        cursor = older ? null : latest.newerCursor;
      } while (cursor !== null);
      if (signal.aborted) return;
      const messages = mergeMessages(previous?.messages, received);
      // An older page carries the same live draft; keep the newest one seen.
      const merged: ChatHistory = { ...latest, messages, olderCursor: older || !previous ? latest.olderCursor : previous.olderCursor, draft: older && previous ? previous.draft : latest.draft };
      if (older) capturePosition();
      dataRef.current = merged; setData(merged); setPoll({ kind: "ready" });
    } catch (err) { if (!signal.aborted) setPoll({ kind: "failed", error: err instanceof Error ? err.message : "Could not load this conversation." }); }
    finally { if (fetching.current === signal) fetching.current = null; }
  }, [threadId, capturePosition]);
  useEffect(() => {
    controller.current = new AbortController();
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!document.hidden) await load();
      if (!stopped) timer = setTimeout(() => void poll(), dataRef.current?.thread.activity ? 1_500 : 10_000);
    };
    void poll();
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { stopped = true; controller.current?.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", visible); };
  }, [load, revision]);
  const live = useLiveChain(data?.thread.activity ?? null);
  const usageFor = useCallback((message: WebMessage) => message.role === "assistant" ? <MessageUsage usage={message.usage} /> : null, []);
  return <>
    <AdminHeader back={back} title={data?.thread.title ?? "Conversation"}
      description={data ? <>
        <button className="admin-profile-link" onClick={() => openProfile(data.user.id)} aria-label={`Open profile for ${userLabel(data.user)}`} title="Open profile">{userLabel(data.user)}</button>
        <span> · {data.thread.origin === "web" ? "Web chat" : data.thread.topicId !== null ? "Telegram topic" : "Telegram"}</span>
        {data.thread.computer && <> · <ComputerLabel computer={data.thread.computer} /></>}
      </> : "Loading messages"}
      status={<ThreadActivity activity={data?.thread.activity} unavailable={Boolean(error && data)} />}
      actions={<div className="admin-thread-marks">
        {data?.thread.parentThreadId && <span className="chat-view-mark" title="Forked conversation"><IconGitFork size={16} aria-label="Forked conversation" /></span>}
        {data?.thread.archived && <span className="admin-archived" title="Archived"><IconArchive size={16} aria-hidden="true" /><span>Archived</span></span>}
        <span className="admin-read-only" title="Read-only"><IconLock size={15} aria-hidden="true" /><span>Read-only</span></span>
        <Button size="sm" variant={usageVisible ? "primary" : "secondary"} aria-pressed={usageVisible}
          onClick={() => setUsageVisible(value => !value)} icon={<IconChartBar size={16} aria-hidden="true" />}>Usage</Button>
      </div>} />
    {error && <div className="px-5"><Failure message={error} retry={() => setRevision(v => v + 1)} /></div>}
    {usageVisible && <ThreadUsage threadId={threadId} computer={data?.thread.computer} initiallyOpen={showUsage} />}
    {!data ? !error && <Loading /> : <>
      <div className="chat-view">
        <div className="chat-scroller">
          <div ref={viewport} className="chat-viewport" tabIndex={0} aria-label="Conversation messages" onScroll={measure}>
            <div className="chat-transcript" role="log" aria-label="Messages">
              {data.olderCursor !== null && <div className="chat-older"><Button variant="secondary" disabled={busy} onClick={() => void load(true)}>Load older</Button></div>}
              {!data.messages.length && !live && <Notice title="No messages yet" />}
              <TranscriptContent history={data} threadId={threadId} source={adminAttachmentSource}
                cloudActivity={data.groupedActivity} after={usageVisible ? usageFor : undefined} live={live} />
            </div>
          </div>
          {showJump && <Button className="chat-jump" variant="secondary" shape="square" aria-label="Jump to latest" onClick={toBottom}><IconArrowDown aria-hidden="true" /></Button>}
        </div>
      </div>
    </>}
  </>;
}

export function AdminApp() {
  return <AdminGate><WorkspaceShell><App /></WorkspaceShell></AdminGate>;
}

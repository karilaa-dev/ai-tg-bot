import type { RequestState } from "../request-state.js";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Sidebar, useSidebar } from "@cloudflare/kumo/components/sidebar";
import { SkeletonLine } from "@cloudflare/kumo/components/loader";
import { IconAlertCircle, IconArrowLeft, IconArrowUpRight, IconBrain, IconCalendarClock, IconEdit, IconMessage, IconSearch, IconSettings } from "@tabler/icons-react";
import type { ChatThread, ToyHistory } from "../../chat-types.js";
import { isToyView, type ToyView } from "../../toy-views.js";
import { MAX_FILE_BYTES } from "../../../files/limits.js";
import { BrandMark } from "../brand.js";
import { useUiLanguage } from "../i18n.js";
import { Memories } from "../memories.js";
import { AccountMenu } from "./account-menu.js";
import { ChatApiError, chatApi, chatPasskeyApi, describeError } from "./api.js";
import { NewChatComposer, type ComputerChoice } from "./devices.js";
import { ComputerIcon } from "./computer-icon.js";
import { ComputersSettings } from "./computer-settings.js";
import { Conversation } from "./conversation.js";
import { emptyDraft, newRequestId, type Draft, type DraftStore } from "./drafts.js";
import { WorkspaceLoading, type SignedIn } from "./gate.js";
import { ChatPreferences } from "./preferences.js";
import { SchedulesView, useSchedules } from "./schedules.js";
import { ChatSearch } from "./search.js";
import { ChatSettingsView } from "./settings.js";
import { MobileNavButton, WorkspaceShell, WorkspaceSidebarHeader } from "./shell-parts.js";
import { useChatStrings } from "./strings.js";
import { ThreadList, ThreadPreview } from "./thread-list.js";
import { TimeZonePrompt } from "./time-zone-prompt.js";
import { PasskeyPrompt, usePasskeyOffer } from "./passkey-prompt.js";
import { MinecraftConversation } from "./minecraft.js";
import { KashkaConversation, newToyDraft, ToyboxDialog, ToyboxIcon, ToyboxThreads } from "./toybox.js";
import { useKashkaSpeech } from "./use-kashka-speech.js";
import { useThreads } from "./use-threads.js";
import { isUuid } from "../../../utils/uuid.js";

type ToyRoute = { view: ToyView; threadId?: string; saved?: ToyHistory; instance?: string };
type Route =
  | { view: "home" }
  | { view: "thread"; threadId: string }
  | ToyRoute
  | { view: "computers"; setup?: boolean }
  | { view: "settings" | "memories" | "schedules" };

const isToyRoute = (route: Route): route is ToyRoute => isToyView(route.view);
const newToyRoute = (view: ToyView): ToyRoute => ({ view, instance: newRequestId() });

function readRoute(): Route {
  const params = new URLSearchParams(location.search);
  const thread = params.get("thread");
  const view = params.get("view");
  if (isToyView(view)) return isUuid(thread) ? { view, threadId: thread } : newToyRoute(view);
  if (thread !== null && isUuid(thread)) return { view: "thread", threadId: thread };
  if (view === "computers") return { view, setup: params.get("setup") === "1" };
  return view === "settings" || view === "memories" || view === "schedules" ? { view } : { view: "home" };
}
function routeUrl(route: Route) {
  if (route.view === "home") return location.pathname;
  if (route.view === "computers" && route.setup) return `${location.pathname}?view=computers&setup=1`;
  if (isToyRoute(route)) return `${location.pathname}?view=${route.view}${route.threadId ? `&thread=${route.threadId}` : ""}`;
  const query = route.view === "thread" ? `thread=${route.threadId}` : `view=${route.view}`;
  return `${location.pathname}?${query}`;
}
const sameRoute = (a: Route, b: Route) => routeUrl(a) === routeUrl(b);
const shortcutLabel = () => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘K" : "Ctrl K";

interface ChatAppProps { session: SignedIn; signOut: () => Promise<void>; updateReady: boolean }

export function ChatApp(props: ChatAppProps) {
  const { session } = props;
  return <ChatPreferences userId={session.user.id} fallback={<WorkspaceLoading />}>
    <WorkspaceShell><Workspace {...props} /></WorkspaceShell>
  </ChatPreferences>;
}

function Workspace({ session, signOut, updateReady }: ChatAppProps) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const [route, setRoute] = useState(readRoute);
  const [searchOpen, setSearchOpen] = useState(false);
  const [toyboxOpen, setToyboxOpen] = useState(false);
  const [computer, setComputer] = useState<ComputerChoice | undefined>(session.drafts.restoredComputer);
  const regularRoute = useRef<Route>({ view: "home" });
  const inToy = isToyRoute(route);
  const speech = useKashkaSpeech(session.user.id, route.view === "kashka" ? route : undefined);
  const threads = useThreads(!inToy);
  const schedules = useSchedules(!inToy);
  const scheduledThreads = useMemo(() => new Set(schedules.items.filter(item => item.enabled).map(item => item.threadId)), [schedules.items]);
  const { isMobile, setOpenMobile } = useSidebar();

  useEffect(() => {
    // Retired views such as the old usage page resolve to the home screen.
    if (location.search && readRoute().view === "home") history.replaceState(null, "", location.pathname);
    const pop = () => {
      setToyboxOpen(false); setSearchOpen(false); setRoute(readRoute());
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  const current = route.view === "thread" ? threads.threads.find(thread => thread.id === route.threadId) : undefined;
  useEffect(() => {
    // Tabs show the chat's own name; only the home screen names the app.
    const titles = { home: t.appName, settings: t.settings,
      computers: route.view === "computers" && route.setup ? t.device.add : t.device.computers, memories: t.memories, schedules: t.schedules };
    document.title = route.view === "thread" ? current?.title ?? t.chat : isToyRoute(route) ? t[route.view] : titles[route.view];
  }, [route, current?.title, t]);

  const navigate = useCallback((next: Route, replace = false) => {
    if (!session.drafts.active) return;
    if (replace) history.replaceState(null, "", routeUrl(next));
    else if (!sameRoute(next, readRoute())) history.pushState(null, "", routeUrl(next));
    setRoute(next);
    if (isMobile) setOpenMobile(false);
    // Chat views focus their composer; other pages move focus to the new content.
    if (next.view !== "thread" && next.view !== "home" && !isToyRoute(next)) requestAnimationFrame(() => document.getElementById("chat-main")?.focus({ preventScroll: true }));
  }, [isMobile, setOpenMobile, session.drafts]);
  const leaveToy = () => navigate(regularRoute.current);
  const openComputers = () => navigate({ view: "computers" });
  const newChat = () => {
    if (!inToy) return navigate({ view: "home" });
    // Starting over during the first send must unmount the pending conversation even at the same URL.
    const draftKey = newToyDraft(route.view);
    if (!route.threadId && session.drafts.pending(draftKey).length) {
      session.drafts.write(draftKey, emptyDraft);
      session.drafts.writeTextQueue(draftKey, []);
    }
    navigate(newToyRoute(route.view));
  };
  const openThread = useCallback((thread: ChatThread) => {
    if (!session.drafts.active) return;
    threads.remember(thread); navigate({ view: "thread", threadId: thread.id });
  }, [threads.remember, navigate, session.drafts]);
  const openSearch = useCallback(() => { if (session.drafts.active) setSearchOpen(true); }, [session.drafts]);
  const passkeysAvailable = session.passkeyAvailable === true;
  const passkeyApi = useMemo(() => chatPasskeyApi(session.user.id), [session.user.id]);
  // The offer lives above every page, so it is claimed wherever the visit starts and survives
  // navigation while the claim is still in flight.
  const passkeyOffer = usePasskeyOffer(session.user.id, passkeyApi, passkeysAvailable);
  // One question at a time: the passkey offer, then the time zone.
  const zonePrompt = passkeyOffer.phase.kind !== "hidden" ? null
    : <TimeZonePrompt userId={session.user.id} onChoose={() => navigate({ view: "settings" })} />;
  const searchShortcut = useRef(shortcutLabel());

  useEffect(() => {
    if (inToy || toyboxOpen) return;
    // KeyK matches the physical key, so the shortcut also works with a Cyrillic layout.
    const keydown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.code !== "KeyK") return;
      event.preventDefault();
      openSearch();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [openSearch, inToy, toyboxOpen]);

  const deleteMemory = useCallback(async (memoryId: number) => {
    if (!session.drafts.active) return;
    try { await chatApi.deleteMemory(memoryId); }
    catch (error) {
      // Another tab may have removed it already; the list reloads either way.
      if (error instanceof ChatApiError && error.status === 404) return;
      throw error;
    }
  }, [session.drafts]);
  // Promotion keeps this mounted composer. Back to an unsaved URL creates a fresh instance.
  const kashkaKey = inToy ? route.instance ?? route.threadId : undefined;
  const maxFileBytes = session.maxFileBytes ?? MAX_FILE_BYTES;
  return <>
    <Sidebar className="chat-sidebar">
      <WorkspaceSidebarHeader href={location.pathname} onHome={() => navigate({ view: "home" })} />
      <div className="chat-sidebar-actions" data-toy={inToy || undefined}>
        {route.view !== "minecraft" && <button type="button" className="chat-side-action chat-new" aria-current={route.view === "home" || (inToy && !route.threadId) ? "page" : undefined} onClick={newChat}>
          <IconEdit size={18} aria-hidden="true" /><span>{t.newChat}</span>
        </button>}
        {!inToy && <button type="button" className="chat-side-action" aria-label={t.searchChats} title={`${t.searchChats} (${searchShortcut.current})`} aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K" onClick={openSearch}>
          <IconSearch size={18} aria-hidden="true" />
        </button>}
        <button type="button" className="chat-side-action chat-toybox" aria-haspopup="dialog" onClick={() => setToyboxOpen(true)}>
          <ToyboxIcon /><span>{t.toybox}</span>
        </button>
        {inToy && <button type="button" className="chat-side-action chat-return" onClick={leaveToy}>
          <IconArrowLeft size={19} aria-hidden="true" /><span>{t.regularChats}</span>
        </button>}
      </div>
      <Sidebar.Content className="chat-sidebar-content" key={inToy ? "toybox" : "regular"}>
        {inToy ? <ToyboxThreads paused={speech.phase === "sending"} activeId={route.threadId} saved={route.saved}
          onSelect={(view, threadId) => navigate(view === route.view && threadId === route.threadId ? route : { view, threadId })} /> : <>
          {threads.status === "loading" && <div className="chat-thread-skeleton" aria-label={t.loadingChats}>{[80, 60, 70, 50].map(width => <SkeletonLine key={width} minWidth={width - 20} maxWidth={width} />)}</div>}
          {threads.error !== null && <Banner className="chat-sidebar-banner" variant="error" size="sm" icon={<IconAlertCircle aria-hidden="true" />} description={describeError(threads.error, t.chatsFailed, language)}
            action={<Button size="sm" variant="ghost" onClick={threads.refresh}>{t.retry}</Button>} />}
          {threads.status === "ready" && threads.error === null && !threads.threads.length && <p className="chat-sidebar-empty">{t.noChats}</p>}
          <nav aria-label={t.chats}>
            <ThreadList threads={threads.threads} activeId={route.view === "thread" ? route.threadId : null} scheduled={scheduledThreads} onSelect={thread => navigate({ view: "thread", threadId: thread.id })} />
          </nav>
          {threads.next !== null && <div className="chat-sidebar-more"><Button variant="ghost" size="sm" onClick={threads.more}>{t.showMore}</Button></div>}
        </>}
      </Sidebar.Content>
      <Sidebar.Footer className="chat-sidebar-foot h-auto! px-2! py-2!">
        {!inToy && <div className="chat-sidebar-pages">
          <button type="button" className="chat-side-action" aria-current={route.view === "schedules" ? "page" : undefined} onClick={() => navigate({ view: "schedules" })}><IconCalendarClock size={18} aria-hidden="true" /><span>{t.schedules}</span></button>
          <button type="button" className="chat-side-action" aria-current={route.view === "memories" ? "page" : undefined} onClick={() => navigate({ view: "memories" })}><IconBrain size={18} aria-hidden="true" /><span>{t.memories}</span></button>
          <button type="button" className="chat-side-action" aria-current={route.view === "settings" || route.view === "computers" ? "page" : undefined} onClick={() => navigate({ view: "settings" })}><IconSettings size={18} aria-hidden="true" /><span>{t.settings}</span></button>
        </div>}
        <AccountMenu session={session} signOut={signOut} onSettings={() => navigate({ view: "settings" })} />
      </Sidebar.Footer>
    </Sidebar>
    <main id="chat-main" className="chat-main" tabIndex={-1}>
      <p className="chat-update-status" role="status">{updateReady ? t.appUpdateReady : null}</p>
      {passkeyOffer.phase.kind !== "hidden" && <div className="chat-workspace-notice"><PasskeyPrompt offer={passkeyOffer} /></div>}
      {route.view === "minecraft" && <MinecraftConversation drafts={session.drafts} maxFileBytes={maxFileBytes}
        onThread={thread => {
          const saved = { ...thread, messages: [], revision: 0 };
          if (route.threadId !== thread.id) navigate({ view: "minecraft", threadId: thread.id, saved }, true);
          else if (route.saved?.lastActivity !== thread.lastActivity) setRoute({ ...route, saved });
        }} />}
      {route.view === "kashka" && <KashkaConversation key={kashkaKey} threadId={route.threadId} drafts={session.drafts}
        speech={speech} maxFileBytes={maxFileBytes} saved={route.saved} onLeave={leaveToy} onSaved={saved => navigate({ view: "kashka", threadId: saved.id, instance: kashkaKey, saved })} />}
      {route.view === "thread" && <Conversation key={route.threadId} threadId={route.threadId} drafts={session.drafts} maxFileBytes={maxFileBytes} onThreadChange={threads.refresh} onOpenThread={openThread} onRead={threads.markRead} notice={zonePrompt} schedules={schedules} />}
      {route.view === "home" && <Home recent={threads.threads.slice(0, 3)} scheduled={scheduledThreads} name={session.user.name} drafts={session.drafts} maxFileBytes={maxFileBytes}
        computer={computer} setComputer={setComputer} onOpenComputers={openComputers} onStarted={openThread} onSearch={openSearch} notice={zonePrompt} />}
      {route.view === "schedules" && <SchedulesView schedules={schedules} threads={threads.threads} onOpenThread={threadId => navigate({ view: "thread", threadId })} />}
      {route.view === "settings" && <ChatSettingsView onOpenComputers={openComputers} onOpenMemories={() => navigate({ view: "memories" })} passkeys={passkeysAvailable ? passkeyApi : null} onPasskeyAdded={passkeyOffer.answered} passkeysRevision={passkeyOffer.created} />}
      {route.view === "computers" && <ComputersSettings onDeviceChange={threads.refresh} onSettings={() => navigate({ view: "settings" })}
        adding={!!route.setup} onSetup={setup => navigate({ view: "computers", setup }, !setup)} />}
      {route.view === "memories" && <div className="chat-view chat-memories"><Memories byTopic load={chatApi.memories} onDelete={deleteMemory} subtitle={t.memoriesSubtitle}
        describeError={(error, fallback) => describeError(error, fallback, language)} leading={<MobileNavButton />} /></div>}
    </main>
    <ToyboxDialog open={toyboxOpen} onOpenChange={setToyboxOpen} onSelect={toy => {
      if (!inToy) regularRoute.current = route.view === "thread" ? route : { view: "home" };
      setToyboxOpen(false);
      navigate(newToyRoute(toy));
    }} />
    <ChatSearch open={searchOpen} onOpenChange={setSearchOpen} recent={threads.threads} onOpen={openThread} />
  </>;
}

function Home({ recent, scheduled, name, drafts, maxFileBytes, computer, setComputer, onOpenComputers, onStarted, onSearch, notice }: {
  recent: ChatThread[]; scheduled: ReadonlySet<string>; name: string | null; drafts: DraftStore; maxFileBytes: number;
  computer?: ComputerChoice; setComputer: (value?: ComputerChoice) => void; onOpenComputers: () => void;
  onStarted: (thread: ChatThread) => void; onSearch: () => void; notice?: ReactNode;
}) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const [draft, setDraftState] = useState<Draft>(() => drafts.read("new"));
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [creation, setCreation] = useState<RequestState>({ kind: "idle" });
  const setDraft = (next: Draft) => { setDraftState(next); drafts.write("new", next, computer); };
  const start = async (value: Draft) => {
    if (creation.kind === "pending" || !mounted.current || !drafts.active) return;
    setCreation({ kind: "pending" });
    try {
      const thread = await chatApi.createThread(undefined, computer?.target);
      if (!mounted.current || !drafts.active) return;
      // An older server could silently strip an unknown field. Never enqueue the message on another target.
      if (thread.device?.deviceId !== computer?.target.deviceId || thread.device?.mode !== computer?.target.mode) throw new Error();
      drafts.queueStart(thread.id, value);
      setDraft(emptyDraft);
      setComputer(undefined);
      onStarted(thread);
    } catch (err) {
      if (!mounted.current || !drafts.active) return;
      // A rejected creation can still have consumed the one-time confirmation.
      if (computer?.target.mode === "full") setComputer({ ...computer, expiresAt: 0, target: { ...computer.target, confirmation: undefined } });
      setCreation({ kind: "failed", error: err ?? new Error() });
    }
  };
  return <div className="chat-view chat-home">
    <header className="chat-view-header chat-home-header">
      <MobileNavButton />
      <div className="chat-home-brand"><BrandMark /><span>{t.appName}</span></div>
      <Button variant="ghost" shape="square" className="chat-home-search" aria-label={t.searchChats} aria-haspopup="dialog" onClick={onSearch}>
        <IconSearch size={20} aria-hidden="true" />
      </Button>
    </header>
    <div className="chat-home-body">
      <BrandMark />
      <h1 className="chat-home-title">{t.greeting(new Date().getHours())}{name ? `, ${name.split(" ")[0]}` : ""}</h1>
      {creation.kind === "failed" && <Banner variant="error" size="sm" icon={<IconAlertCircle aria-hidden="true" />} description={describeError(creation.error, t.startFailed, language)} />}
      <NewChatComposer draft={draft} onDraftChange={setDraft} onSubmit={value => void start(value)} maxFileBytes={maxFileBytes}
        choice={computer} onOpenComputers={onOpenComputers} disabled={creation.kind === "pending"}
        onChange={value => { drafts.write("new", draft, value); setComputer(value); setCreation({ kind: "idle" }); }} />
      {notice}
      {recent.length > 0 && <section className="chat-recents">
        <h2>{t.searchRecent}</h2>
        {recent.map(thread => {
          const Icon = scheduled.has(thread.id) ? IconCalendarClock : IconMessage;
          return <a key={thread.id} href={routeUrl({ view: "thread", threadId: thread.id })} onClick={event => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
            event.preventDefault();
            onStarted(thread);
          }}>
            {thread.device ? <ComputerIcon device={thread.device} size={20} /> : <Icon size={20} aria-hidden="true" />}
            <span><span className="chat-thread-title">{thread.title}</span>
              {thread.preview && <span className="chat-thread-preview"><ThreadPreview text={thread.preview} /></span>}</span>
            <IconArrowUpRight size={17} aria-hidden="true" />
          </a>;
        })}
      </section>}
    </div>
  </div>;
}

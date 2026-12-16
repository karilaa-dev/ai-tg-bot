import { sha256Hex } from "../files/hash.js";
import { throwIfAborted } from "../files/cancel.js";
import { BrowserUseRuntimeError, SCREEN, DEFAULT_VIEWPORT, inspectPage, capturePage } from "./pageOperations.js";
import { prepareHandoff, restartAddress, savedBrowserHandoff, type BrowserHandoff } from "./handoff.js";
import { BrowserView, type BrowserInput, type BrowserOpen, type BrowserStream } from "./view.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { AppConfig } from "../config.js";
import type { Repos } from "../db/repos/index.js";
import type { Logger } from "../logger.js";
import {
  BrowserUseHttpError,
  createBrowserUseClient,
  redactBrowserUseError,
  type BrowserUseDownload,
  type BrowserUseProfile,
  type BrowserUseSession,
} from "./client.js";

const DEADLINE_MARGIN_MS = 15_000;
const MAX_BROWSER_MINUTES = 240;
const EXTENSION_REQUIRED_MS = 60_000;
const STOP_RETRY_DELAY_MS = 30_000;
const STOP_RETRIES = 3;
const PROFILE_SAVE_TIMEOUT_MS = 5_000;
const PROFILE_SAVE_POLL_MS = 250;
const STORAGE_STATE_TIMEOUT_MS = 2_000;

type BrowserUseRuntimeConfig = Pick<
  AppConfig,
  | "WEB_ENABLED"
  | "BROWSER_USE_API_KEY"
  | "BROWSER_USE_DEPLOYMENT_ID"
  | "BROWSER_USE_DEFAULT_TIMEOUT_MINUTES"
  | "BROWSER_USE_IDLE_TIMEOUT_MS"
  | "BROWSER_USE_API_TIMEOUT_MS"
  | "BROWSER_USE_NAVIGATION_TIMEOUT_MS"
>;

interface BrowserUseApi {
  listProfiles(query: string, signal?: AbortSignal): Promise<BrowserUseProfile[]>;
  createProfile(input: { name: string; userId: string }, signal?: AbortSignal): Promise<BrowserUseProfile>;
  getProfile(profileId: string, signal?: AbortSignal): Promise<BrowserUseProfile>;
  createBrowser(input: {
    profileId: string;
    proxyCountryCode: null;
    timeout: number;
    browserScreenWidth: number;
    browserScreenHeight: number;
    allowResizing: boolean;
    enableRecording: false;
  }, signal?: AbortSignal): Promise<BrowserUseSession>;
  stopBrowser(sessionId: string, signal?: AbortSignal): Promise<BrowserUseSession>;
  listDownloads(
    sessionId: string,
    input?: { includeUrls?: boolean; cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<{ files: BrowserUseDownload[]; nextCursor?: string | null; hasMore: boolean }>;
}

interface TabState {
  id: string;
  ownerThreadId: string;
  page: Page;
  refs: Map<string, { href?: string }>;
}

interface DownloadHint {
  tabId: string;
  filename: string;
  startedAt: number;
}

interface SessionState {
  id: string;
  profileId: string;
  storageSignature: string | null;
  providerTimeoutAt: number;
  timeoutAt: number;
  timeoutMinutes: number;
  lastInteractionAt?: number;
  browser: Browser;
  context: BrowserContext;
  tabs: Map<string, TabState>;
  view?: BrowserView;
  lastViewed?: { messageId: number; page: Page };
  downloadHints: DownloadHint[];
  downloadSelections: Map<string, string[]>;
}

type BrowserSession =
  | { phase: "closed" }
  | { phase: "open"; value: SessionState }
  | { phase: "stop_pending"; id: string; timeoutAt: number; profileSave?: { id: string; before?: BrowserUseProfile; browser?: Browser } };

interface UserState {
  userId: number;
  activeTurns: Map<string, number>;
  lock: AsyncLock;
  profilePromise?: Promise<string>;
  session: BrowserSession;
  idleTimer?: NodeJS.Timeout;
  deadlineTimer?: NodeJS.Timeout;
}

export interface BrowserUseToolRuntime {
  handoff(tabId: string, signal?: AbortSignal): Promise<BrowserHandoff>;
  open(url: string, timeoutMinutes?: number, signal?: AbortSignal): Promise<Record<string, unknown>>;
  listTabs(signal?: AbortSignal): Promise<Record<string, unknown>>;
  navigate(tabId: string, url: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  snapshot(tabId: string, offset: number, includeScreenshot: boolean, signal?: AbortSignal): Promise<Record<string, unknown>>;
  click(tabId: string, target: { ref?: string; selector?: string; doubleClick?: boolean }, signal?: AbortSignal): Promise<Record<string, unknown>>;
  type(tabId: string, target: { ref?: string; selector?: string; text: string; clear?: boolean; submit?: boolean }, signal?: AbortSignal): Promise<Record<string, unknown>>;
  press(tabId: string, key: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  scroll(tabId: string, direction: "up" | "down" | "left" | "right", amount: number, signal?: AbortSignal): Promise<Record<string, unknown>>;
  screenshot(tabId: string, fullPage: boolean, signal?: AbortSignal): Promise<{ bytes: Buffer; mediaType: string; viewport: { width: number; height: number }; session_remaining_seconds: number }>;
  listDownloads(tabId: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  sessionRemaining(tabId: string, substantial: boolean, signal?: AbortSignal): Promise<number>;
  resolveDownload(tabId: string, downloadIndex: number, signal?: AbortSignal): Promise<{ url: string; filename: string }>;
  resolveLink(tabId: string, ref: string, signal?: AbortSignal): Promise<string>;
  closeTab(tabId: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  extendSession(timeoutMinutes: number, signal?: AbortSignal): Promise<Record<string, unknown>>;
  closeSession(signal?: AbortSignal): Promise<Record<string, unknown>>;

}

export class BrowserUseRuntimeManager {
  private readonly states = new Map<number, UserState>();
  private lifecycle:
    | { phase: "running" }
    | { phase: "stopping"; done: Promise<void> }
    | { phase: "stopped" } = { phase: "running" };
  private readonly api: BrowserUseApi;
  private readonly connect: (cdpUrl: string, timeoutMs: number) => Promise<Browser>;

  constructor(private readonly input: {
    config: BrowserUseRuntimeConfig;
    repos: Repos;
    logger?: Logger;
    api?: BrowserUseApi;
    connect?: (cdpUrl: string, timeoutMs: number) => Promise<Browser>;
  }) {
    this.api = input.api ?? createBrowserUseClient(input.config);
    this.connect = input.connect ?? ((cdpUrl, timeoutMs) => chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs }));
  }

  // Called by the single bot worker before it accepts turns. Reuse the normal
  // stop/retry path so reopening cannot race an unacknowledged provider stop.
  async recoverSessions() {
    const sessions = await this.input.repos.browserUseProfiles.sessions(this.input.config.BROWSER_USE_DEPLOYMENT_ID);
    await Promise.all(sessions.map(row => {
      const state = this.state(row.user_id);
      state.session = { phase: "stop_pending", id: row.session_id, timeoutAt: row.session_timeout_at };
      return this.autoClose(state, state.session, "retry");
    }));
  }

  async beginTurn(userId: number, threadId: string): Promise<void> {
    const state = this.state(userId);
    state.activeTurns.set(threadId, (state.activeTurns.get(threadId) ?? 0) + 1);
    await state.lock.run(async () => {
      if (state.session.phase !== "open") return;
      const session = state.session.value;
      if (session.view?.request.threadId === threadId) session.view.dispose();
      if (!session.view && session.lastInteractionAt !== undefined) this.resumeTask(session);
      this.scheduleCleanup(state);
    });
  }

  async endTurn(userId: number, threadId: string): Promise<void> {
    const state = this.states.get(userId);
    if (!state || this.lifecycle.phase !== "running") return;
    const count = state.activeTurns.get(threadId) ?? 0;
    if (count <= 1) state.activeTurns.delete(threadId);
    else state.activeTurns.set(threadId, count - 1);
    await state.lock.run(async () => {
      this.scheduleCleanup(state);
    });
  }

  forThread(userId: number, threadId: string): BrowserUseToolRuntime {
    return {
      handoff: (tabId, signal) => this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
        const handoff = await prepareHandoff(tab.id, tab.page);
        // A pending login gets the full idle window even if the AI spent
        // most of its own session allowance reaching the sign-in page.
        session.timeoutAt = session.providerTimeoutAt;
        if (!session.view) session.lastInteractionAt = Date.now();
        return handoff;
      }),
      open: (url, timeout, signal) => this.open(userId, threadId, url, timeout, signal),
      listTabs: (signal) => this.listTabs(userId, threadId, signal),
      navigate: (tabId, url, signal) => this.navigate(userId, threadId, tabId, url, signal),
      snapshot: (tabId, offset, includeScreenshot, signal) =>
        this.snapshot(userId, threadId, tabId, offset, includeScreenshot, signal),
      click: (tabId, target, signal) => this.click(userId, threadId, tabId, target, signal),
      type: (tabId, target, signal) => this.type(userId, threadId, tabId, target, signal),
      press: (tabId, key, signal) => this.press(userId, threadId, tabId, key, signal),
      scroll: (tabId, direction, amount, signal) =>
        this.scroll(userId, threadId, tabId, direction, amount, signal),
      screenshot: (tabId, fullPage, signal) => this.screenshot(userId, threadId, tabId, fullPage, signal),
      listDownloads: (tabId, signal) => this.listDownloads(userId, threadId, tabId, signal),
      sessionRemaining: (tabId, substantial, signal) =>
        this.sessionRemaining(userId, threadId, tabId, substantial, signal),
      resolveDownload: (tabId, index, signal) => this.resolveDownload(userId, threadId, tabId, index, signal),
      resolveLink: (tabId, ref, signal) => this.resolveLink(userId, threadId, tabId, ref, signal),
      closeTab: (tabId, signal) => this.closeTab(userId, threadId, tabId, signal),
      extendSession: (timeout, signal) => this.extendSession(userId, threadId, timeout, signal),
      closeSession: (signal) => this.closeSession(userId, threadId, signal),
    };
  }

  private async pendingHandoff(userId: number, threadId: string, messageId: number) {
    const [thread, message] = await Promise.all([
      this.input.repos.threads.get(threadId),
      this.input.repos.messages.latestChatMessage(threadId),
    ]);
    if (!thread || thread.user_id !== userId || thread.archived) return;
    if (message?.id === messageId) return savedBrowserHandoff(message);
  }

  async thumbnail(userId: number, threadId: string, messageId: number) {
    return (await this.pendingHandoff(userId, threadId, messageId))?.thumbnail;
  }

  // Check the durable request inside the same lock as model actions. Reading
  // history, background refreshes and stale input must never start a browser.
  async openView(request: BrowserOpen, stream: BrowserStream, signal: AbortSignal) {
    const { userId, threadId, messageId } = request;
    const closed = () => new BrowserUseRuntimeError("closed", "This request is no longer active.");
    return this.withUser(userId, signal, async state => {
      const handoff = await this.pendingHandoff(userId, threadId, messageId);
      if (!handoff) throw closed();
      const previous = state.session;
      const session = await this.ensureSessionLocked(state, undefined, signal);
      const tab = session.tabs.get(handoff.tabId);
      if (tab && tab.ownerThreadId !== threadId) throw closed();
      const last = session.lastViewed;
      const existing = last?.messageId === messageId && !last.page.isClosed() ? last.page : tab?.page;
      let created: Page | undefined;
      const view = new BrowserView(request, session.context, stream, selected => {
        if (state.session.phase !== "open") return;
        const current = state.session.value;
        const known = [...current.tabs.values()].find(tab => tab.page === selected);
        if (known) known.refs.clear();
        else this.registerTab(current, selected, threadId);
        if (current.view === view) current.lastViewed = { messageId, page: selected };
      }, () => {
        signal.removeEventListener("abort", view.dispose);
        if (state.session.phase === "open" && state.session.value.view === view) delete state.session.value.view;
      });
      const checkPending = async () => {
        if (view.closed || !await this.input.repos.messages.isLatestChatMessage(userId, threadId, messageId)) {
          view.dispose();
          throw closed();
        }
      };
      try {
        let page = existing;
        if (!page || page.isClosed()) {
          created = await this.availablePage(session, { width: request.width, height: request.height });
          page = created;
          this.registerTab(session, page, threadId, handoff.tabId);
          await this.goto(page, handoff.url, signal, false);
        }
        await checkPending();
        throwIfAborted(signal);
        signal.addEventListener("abort", view.dispose, { once: true });
        await view.start(page);
        if (view.closed || !view.activePage) throw closed();
        session.view?.replacedBy(view);
        session.view = view;
        session.lastViewed = { messageId, page: view.activePage };
      } catch (error) {
        view.dispose();
        if (previous !== state.session) await this.closeSessionLocked(state, "reopen_failed");
        else if (created) await created.close().catch(() => undefined);
        throw error;
      }
      session.timeoutAt = session.providerTimeoutAt;
      session.lastInteractionAt = Date.now();
      this.scheduleCleanup(state);

      return async (input?: BrowserInput) => {
        // Revocation must interrupt a batch even when navigation holds the user lock.
        if (!input) return checkPending();
        await this.withUser(userId, signal, async current => {
          await checkPending();
          if (current.session.phase !== "open" || current.session.value.view !== view) throw closed();
          if (await view.input(input)) {
            current.session.value.lastInteractionAt = Date.now();
            this.scheduleCleanup(current);
          }
        });
      };
    });
  }

  dispose(): Promise<void> {
    if (this.lifecycle.phase === "stopping") return this.lifecycle.done;
    if (this.lifecycle.phase === "stopped" && this.states.size === 0) return Promise.resolve();
    const done = Promise.all([...this.states.values()].map(state => state.lock.run(async () => {
      try {
        await this.closeSessionLocked(state, "shutdown");
        this.states.delete(state.userId);
      } catch (error) {
        // Keep the provider ID so a subsequent disposal can retry a failed stop.
        this.input.logger?.warn("Browser Use shutdown cleanup failed", { error: String(error) });
      }
    }))).then(() => { this.lifecycle = { phase: "stopped" }; });
    this.lifecycle = { phase: "stopping", done };
    return done;
  }

  private assertRunning(): void {
    if (this.lifecycle.phase !== "running") throw new BrowserUseRuntimeError("browser_runtime_stopped", "The browser runtime is shutting down.");
  }

  private withUser<T>(userId: number, signal: AbortSignal | undefined, operation: (state: UserState) => Promise<T>): Promise<T> {
    const state = this.state(userId);
    return state.lock.run(() => {
      this.assertRunning();
      return operation(state);
    }, signal);
  }

  private state(userId: number): UserState {
    this.assertRunning();
    let state = this.states.get(userId);
    if (!state) {
      const lock = new AsyncLock(() => {
        const current = this.states.get(userId);
        if (
          current?.lock === lock
          && current.session.phase === "closed"
          && !current.activeTurns.size
        ) {
          this.states.delete(userId);
        }
      });
      state = { userId, activeTurns: new Map(), lock, session: { phase: "closed" } };
      this.states.set(userId, state);
    }
    return state;
  }

  private async open(
    userId: number,
    threadId: string,
    url: string,
    timeoutMinutes?: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withUser(userId, signal, async (state) => {
      const session = await this.ensureSessionLocked(state, timeoutMinutes, signal);
      this.assertTime(session, true);
      const page = await this.availablePage(session);
      const tab = this.registerTab(session, page, threadId);
      try {
        await this.goto(page, url, signal);
      } catch (error) {
        session.tabs.delete(tab.id);
        await page.close().catch(() => undefined);
        throw error;
      }
      return {
        tab_id: tab.id,
        url: page.url(),
        title: await safeTitle(page),
        session_remaining_seconds: remainingSeconds(session),
        ...(timeoutMinutes !== undefined
          ? browserTimeoutRequestResult(session, timeoutMinutes)
          : {}),
      };
    });
  }

  private async listTabs(userId: number, threadId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.withUser(userId, signal, async (state) => {
      const session = state.session.phase === "open" ? state.session.value : undefined;
      if (!session || !session.browser.isConnected()) return { tabs: [], session_remaining_seconds: 0 };
      await this.syncPages(session, threadId);
      const tabs = await Promise.all([...session.tabs.values()]
        .filter((tab) => tab.ownerThreadId === threadId && !tab.page.isClosed())
        .map(async (tab) => ({ tab_id: tab.id, url: tab.page.url(), title: await safeTitle(tab.page) })));
      return { tabs, session_remaining_seconds: remainingSeconds(session) };
    });
  }

  private async navigate(
    userId: number,
    threadId: string,
    tabId: string,
    url: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      this.assertTime(session, true);
      tab.refs.clear();
      await this.goto(tab.page, url, signal);
      return pageResult(session, tab);
    });
  }

  private async snapshot(
    userId: number,
    threadId: string,
    tabId: string,
    offset: number,
    includeScreenshot: boolean,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      const { refs, output } = await inspectPage(tab.page, offset, includeScreenshot);
      tab.refs = refs;
      return { ...output, tab_id: tab.id, session_remaining_seconds: remainingSeconds(session) };
    });
  }

  private async click(
    userId: number,
    threadId: string,
    tabId: string,
    target: { ref?: string; selector?: string; doubleClick?: boolean },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      const locator = targetLocator(tab, target);
      if (target.doubleClick) await locator.dblclick({ timeout: this.input.config.BROWSER_USE_NAVIGATION_TIMEOUT_MS });
      else await locator.click({ timeout: this.input.config.BROWSER_USE_NAVIGATION_TIMEOUT_MS });
      await this.syncPages(session, threadId);
      return pageResult(session, tab);
    });
  }

  private async type(
    userId: number,
    threadId: string,
    tabId: string,
    target: { ref?: string; selector?: string; text: string; clear?: boolean; submit?: boolean },
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      const locator = targetLocator(tab, target);
      if (target.clear ?? true) await locator.fill(target.text, { timeout: this.input.config.BROWSER_USE_NAVIGATION_TIMEOUT_MS });
      else await locator.pressSequentially(target.text, { timeout: this.input.config.BROWSER_USE_NAVIGATION_TIMEOUT_MS });
      if (target.submit) await locator.press("Enter", { timeout: this.input.config.BROWSER_USE_NAVIGATION_TIMEOUT_MS });
      return pageResult(session, tab);
    });
  }

  private async press(
    userId: number,
    threadId: string,
    tabId: string,
    key: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      await tab.page.keyboard.press(key);
      return pageResult(session, tab);
    });
  }

  private async scroll(
    userId: number,
    threadId: string,
    tabId: string,
    direction: "up" | "down" | "left" | "right",
    amount: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
      const deltaY = direction === "up" ? -amount : direction === "down" ? amount : 0;
      const position = await tab.page.evaluate<{ x: number; y: number }>(
        `(() => { window.scrollBy(${deltaX}, ${deltaY}); return {x: window.scrollX, y: window.scrollY}; })()`,
      );
      return { ...await pageResult(session, tab), scroll_x: position.x, scroll_y: position.y };
    });
  }

  private async screenshot(
    userId: number,
    threadId: string,
    tabId: string,
    fullPage: boolean,
    signal?: AbortSignal,
  ): Promise<{ bytes: Buffer; mediaType: string; viewport: { width: number; height: number }; session_remaining_seconds: number }> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      this.assertTime(session, fullPage);
      return { ...await capturePage(tab.page, fullPage), session_remaining_seconds: remainingSeconds(session) };
    });
  }

  private async listDownloads(
    userId: number,
    threadId: string,
    tabId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session) => {
      const files = await this.allDownloads(session, false, signal);
      const { owned, ambiguous } = tabDownloads(session.downloadHints, tabId, files);
      // Keep earlier indexes pointing at the same files when the provider reorders its listing.
      const previous = session.downloadSelections.get(tabId) ?? [];
      const ownedPaths = new Map(owned.map((file) => [file.path, file]));
      const ordered = [
        ...previous.flatMap((selected) => ownedPaths.get(selected) ?? []),
        ...owned.filter((file) => !previous.includes(file.path)),
      ];
      session.downloadSelections.set(tabId, ordered.map((file) => file.path));
      return {
        tab_id: tabId,
        downloads: ordered.map((file, downloadIndex) => ({
          download_index: downloadIndex,
          filename: path.posix.basename(file.path),
          size: file.size,
          state: "complete",
        })),
        ...ambiguous.length ? {
          ambiguous_downloads: ambiguous.map((filename) => ({
            filename,
            reason: "Another tab in this browser session downloaded a file with the same name, so this file cannot be attributed to this tab. Download it again with a distinct name, or open its source URL in this tab and save it under a new name.",
          })),
        } : {},
        session_remaining_seconds: remainingSeconds(session),
      };
    });
  }

  private async resolveDownload(
    userId: number,
    threadId: string,
    tabId: string,
    downloadIndex: number,
    signal?: AbortSignal,
  ): Promise<{ url: string; filename: string }> {
    return this.withTab(userId, threadId, tabId, signal, async (session) => {
      this.assertTime(session, true);
      const selectedPath = session.downloadSelections.get(tabId)?.[downloadIndex];
      if (!selectedPath) throw new BrowserUseRuntimeError("stale_download", "List browser downloads again before sending this file.");
      const files = await this.allDownloads(session, true, signal);
      if (!files.some((file) => file.path === selectedPath)) {
        throw new BrowserUseRuntimeError("download_unavailable", "Browser download is no longer available. Download it again before sending.");
      }
      // Ownership is checked again: a same-named download may have started in another tab since listing.
      const file = tabDownloads(session.downloadHints, tabId, files).owned.find((candidate) => candidate.path === selectedPath);
      if (!file) {
        throw new BrowserUseRuntimeError("ambiguous_download", "This download can no longer be attributed to this tab because another tab downloaded a file with the same name. List browser downloads again.");
      }
      if (!file.url) throw new BrowserUseRuntimeError("download_unavailable", "Browser download URL is unavailable or expired.");
      return { url: file.url, filename: path.posix.basename(file.path) };
    });
  }

  private async sessionRemaining(
    userId: number,
    threadId: string,
    tabId: string,
    substantial: boolean,
    signal?: AbortSignal,
  ): Promise<number> {
    return this.withTab(userId, threadId, tabId, signal, async (session) => {
      this.assertTime(session, substantial);
      return remainingSeconds(session);
    });
  }

  private async resolveLink(
    userId: number,
    threadId: string,
    tabId: string,
    ref: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.withTab(userId, threadId, tabId, signal, async (_session, tab) => {
      const href = tab.refs.get(ref)?.href;
      if (!href) throw new BrowserUseRuntimeError("link_not_found", `Browser link ref ${ref} was not found in the latest snapshot.`);
      return href;
    });
  }

  private async closeTab(
    userId: number,
    threadId: string,
    tabId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withTab(userId, threadId, tabId, signal, async (session, tab) => {
      session.tabs.delete(tab.id);
      session.downloadSelections.delete(tab.id);
      await tab.page.close();
      return { closed: true, tab_id: tab.id, session_remaining_seconds: remainingSeconds(session) };
    });
  }

  private async extendSession(
    userId: number,
    threadId: string,
    timeoutMinutes: number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withUser(userId, signal, async (state) => {
      this.assertNoOtherActiveThread(state, threadId);
      const old = state.session.phase === "open" ? state.session.value : undefined;
      if (!old) {
        const created = await this.ensureSessionLocked(state, timeoutMinutes, signal);
        return {
          extended: true,
          timeout_minutes: timeoutMinutes,
          reopened_tabs: 0,
          session_remaining_seconds: remainingSeconds(created),
        };
      }
      const { replacement, failures, reopened } = await this.rolloverLocked(state, old, timeoutMinutes, signal);
      return {
        extended: true,
        timeout_minutes: timeoutMinutes,
        reopened_tabs: reopened,
        ...(failures.length ? { failed_tabs: failures } : {}),
        warning: "Cookies and persistent storage were preserved, but unsaved forms, sessionStorage, dialogs, and JavaScript state were not.",
        session_remaining_seconds: remainingSeconds(replacement),
      };
    });
  }

  private async rolloverLocked(
    state: UserState,
    old: SessionState,
    timeoutMinutes: number,
    signal?: AbortSignal,
    interactive?: { activeTabId?: string; viewport: { width: number; height: number } },
  ) {
    const tabs = await Promise.all([...old.tabs.values()].filter((tab) => !tab.page.isClosed()).map(async (tab) => ({
      id: tab.id,
      ownerThreadId: tab.ownerThreadId,
      url: interactive ? restartAddress(tab.page) : tab.page.url(),
      scroll: await tab.page.evaluate<{ x: number; y: number }>("({x: window.scrollX, y: window.scrollY})").catch(() => ({ x: 0, y: 0 })),
    })));
    await this.closeSessionLocked(state, "rollover");
    const replacement = await this.ensureSessionLocked(state, timeoutMinutes, signal);
    const failures: Array<{ tab_id: string; error: string }> = [];
    const prepared: Array<{ saved: (typeof tabs)[number]; page: Page }> = [];
    for (const saved of tabs) {
      try {
        const viewport = interactive && saved.id === interactive.activeTabId ? interactive.viewport : DEFAULT_VIEWPORT;
        const page = await this.availablePage(replacement, viewport);
        this.registerTab(replacement, page, saved.ownerThreadId, saved.id);
        prepared.push({ saved, page });
      } catch (error) {
        replacement.tabs.delete(saved.id);
        failures.push({ tab_id: saved.id, error: String(error) });
      }
    }
    await Promise.all(prepared.map(async ({ saved, page }) => {
      try {
        if (interactive && saved.url) await page.goto(saved.url, { waitUntil: "commit", timeout: 5000 });
        else if (/^https?:/i.test(saved.url)) await this.goto(page, saved.url, signal);
        if (saved.scroll.x || saved.scroll.y) {
          await page.evaluate(`window.scrollTo(${saved.scroll.x}, ${saved.scroll.y})`);
        }
      } catch (error) {
        replacement.tabs.delete(saved.id);
        await page.close().catch(() => undefined);
        failures.push({ tab_id: saved.id, error: String(error) });
      }
    }));
    return { replacement, failures, reopened: tabs.length - failures.length };
  }

  // The provider cannot extend a running browser. Keep the same chat socket
  // and profile across its hard limit, without replaying typed input.
  private async renewViewLocked(state: UserState, old: SessionState, view: BrowserView) {
    const { threadId, messageId } = view.request;
    try {
      const pending = await this.pendingHandoff(state.userId, threadId, messageId);
      if (!pending || view.closed) return await this.closeSessionLocked(state, "deadline");
      await this.syncPages(old, threadId);
      const current = old.lastViewed?.page;
      const selected = [...old.tabs.values()].find(tab => tab.page === current);
      const activeTabId = selected?.id ?? pending.tabId;
      delete old.view;
      view.detach();
      const { replacement } = await this.rolloverLocked(state, old, old.timeoutMinutes, undefined, {
        activeTabId,
        viewport: view.viewportSize,
      });
      replacement.timeoutAt = replacement.providerTimeoutAt;
      replacement.lastInteractionAt = old.lastInteractionAt;
      this.scheduleCleanup(state);
      if (view.closed) return;
      const page = replacement.tabs.get(activeTabId)?.page;
      if (!page) return view.close("restore");
      if (!await this.input.repos.messages.isLatestChatMessage(state.userId, threadId, messageId)) return view.dispose();
      replacement.view = view;
      await view.start(page, replacement.context);
    } catch (error) {
      view.dispose();
      throw error;
    }
  }

  private async closeSession(
    userId: number,
    threadId: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    return this.withUser(userId, signal, async (state) => {
      this.assertNoOtherActiveThread(state, threadId);
      if (state.session.phase === "closed") return { closed: false, already_closed: true, profile_preserved: true };
      const session = state.session.phase === "open" ? state.session.value : undefined;
      const tabsClosed = session ? new Set([
        ...[...session.tabs.values()].filter((tab) => !tab.page.isClosed()).map((tab) => tab.page),
        ...session.context.pages().filter((page) => !page.isClosed()),
      ]).size : 0;
      await this.closeSessionLocked(state, "agent");
      return { closed: true, tabs_closed: tabsClosed, profile_preserved: true };
    });
  }

  private async withTab<T>(
    userId: number,
    threadId: string,
    tabId: string,
    signal: AbortSignal | undefined,
    operation: (session: SessionState, tab: TabState) => Promise<T>,
  ): Promise<T> {
    return this.withUser(userId, signal, async (state) => {
      const session = state.session.phase === "open" ? state.session.value : undefined;
      if (!session || !session.browser.isConnected()) {
        throw new BrowserUseRuntimeError("browser_session_closed", "The browser session is closed. Open a new browser tab.");
      }
      const tab = session.tabs.get(tabId);
      if (!tab || tab.ownerThreadId !== threadId || tab.page.isClosed()) {
        throw new BrowserUseRuntimeError("tab_not_found", `Browser tab ${tabId} is not available in this thread.`);
      }
      return operation(session, tab);
    });
  }

  private async ensureSessionLocked(
    state: UserState,
    requestedTimeout: number | undefined,
    signal?: AbortSignal,
  ): Promise<SessionState> {
    const current = state.session;
    if (current.phase === "open" && current.value.browser.isConnected() && current.value.timeoutAt > Date.now() + DEADLINE_MARGIN_MS) {
      return current.value;
    }
    if (current.phase !== "closed") await this.closeSessionLocked(state, "expired");
    const timeoutMinutes = clampTimeout(
      requestedTimeout ?? this.input.config.BROWSER_USE_DEFAULT_TIMEOUT_MINUTES,
    );
    // Browser Use fixes the lifetime at creation. Leave room for the user
    // to take control later without reloading a partially completed form.
    const providerMinutes = this.input.config.WEB_ENABLED ? MAX_BROWSER_MINUTES : timeoutMinutes;
    const profileId = await this.ensureProfile(state, signal);
    const remote = await this.api.createBrowser({
      profileId,
      proxyCountryCode: null,
      timeout: providerMinutes,
      browserScreenWidth: SCREEN.width,
      browserScreenHeight: SCREEN.height,
      allowResizing: true,
      enableRecording: false,
    }, signal);
    this.logUnexpectedProxyUsage(remote, "create");
    const timeout = Date.parse(remote.timeoutAt);
    const providerTimeoutAt = Number.isFinite(timeout) ? timeout : Date.now() + providerMinutes * 60_000;
    const timeoutAt = Math.min(providerTimeoutAt, Date.now() + timeoutMinutes * 60_000);
    let browser: Browser | undefined;
    try {
      await this.input.repos.browserUseProfiles.setSession(this.input.config.BROWSER_USE_DEPLOYMENT_ID,
        state.userId, { id: remote.id, timeoutAt: providerTimeoutAt });
      if (!remote.cdpUrl) throw new Error("Browser Use Cloud did not return a CDP URL.");
      browser = await this.connect(remote.cdpUrl, this.input.config.BROWSER_USE_API_TIMEOUT_MS);
      const context = browser.contexts()[0];
      if (!context) throw new Error("Browser Use Cloud did not provide a profile browser context.");
      const session: SessionState = {
        id: remote.id,
        profileId,
        storageSignature: await browserStorageSignature(context),
        providerTimeoutAt,
        timeoutAt,
        timeoutMinutes,
        browser,
        context,
        tabs: new Map(),
        downloadHints: [],
        downloadSelections: new Map(),
      };
      state.session = { phase: "open", value: session };
      this.scheduleCleanup(state);
      this.input.logger?.info("Browser Use session ready", { userId: state.userId, timeoutMinutes });
      return session;
    } catch (error) {
      // Even a browser that never connected remains billable until the provider acknowledges stop.
      state.session = { phase: "stop_pending", id: remote.id, timeoutAt: providerTimeoutAt };
      await browser?.close().catch(() => undefined);
      await this.closeSessionLocked(state, "setup_failed").catch(() => undefined);
      throw error;
    }
  }

  private async ensureProfile(state: UserState, signal?: AbortSignal): Promise<string> {
    const pending = state.profilePromise ??= (async () => {
      const row = await this.input.repos.browserUseProfiles.ensure(
        this.input.config.BROWSER_USE_DEPLOYMENT_ID,
        state.userId,
      );
      if (row.profile_id) {
        try {
          await this.api.getProfile(row.profile_id, signal);
          return row.profile_id;
        } catch (error) {
          if (!(error instanceof BrowserUseHttpError) || error.status !== 404) throw error;
        }
      }
      const matches = await this.api.listProfiles(row.provider_user_key, signal);
      const exact = matches.find((profile) => profile.userId === row.provider_user_key);
      const profile = exact ?? await this.api.createProfile({
        userId: row.provider_user_key,
        name: `${this.input.config.BROWSER_USE_DEPLOYMENT_ID}-${row.provider_user_key.slice(0, 12)}`.slice(0, 100),
      }, signal);
      await this.input.repos.browserUseProfiles.setProfileId(
        this.input.config.BROWSER_USE_DEPLOYMENT_ID,
        state.userId,
        profile.id,
      );
      return profile.id;
    })();
    try {
      return await pending;
    } finally {
      if (state.profilePromise === pending) state.profilePromise = undefined;
    }
  }

  private async availablePage(session: SessionState, viewport: { width: number; height: number } = DEFAULT_VIEWPORT): Promise<Page> {
    const owned = new Set([...session.tabs.values()].map((tab) => tab.page));
    const spare = session.context.pages().find((page) => !owned.has(page) && page !== session.lastViewed?.page && page.url() === "about:blank");
    const page = spare ?? await session.context.newPage();
    await page.setViewportSize(viewport);
    return page;
  }

  private registerTab(session: SessionState, page: Page, ownerThreadId: string, id: string = randomUUID()): TabState {
    const tab: TabState = { id, ownerThreadId, page, refs: new Map() };
    session.tabs.set(id, tab);
    page.on("download", (download) => {
      session.downloadHints.push({ tabId: id, filename: download.suggestedFilename(), startedAt: Date.now() });
    });
    page.once("close", () => {
      if (session.tabs.get(id)?.page === page) session.tabs.delete(id);
    });
    return tab;
  }

  private async syncPages(session: SessionState, defaultThreadId: string): Promise<void> {
    const pageOwners = new Map([...session.tabs.values()].map((tab) => [tab.page, tab.ownerThreadId]));
    const unknown = session.context.pages().filter((page) => !pageOwners.has(page) && !page.isClosed() && page.url() !== "about:blank");
    if (!unknown.length) return;
    const openers = await Promise.all(unknown.map((page) => page.opener().catch(() => null)));
    for (let index = 0; index < unknown.length; index += 1) {
      const page = unknown[index]!;
      const opener = openers[index];
      if ([...session.tabs.values()].some(tab => tab.page === page)) continue;
      const owner = (opener ? pageOwners.get(opener) : undefined) ?? session.view?.request.threadId ?? defaultThreadId;
      this.registerTab(session, page, owner);
      pageOwners.set(page, owner);
    }
  }

  private async goto(page: Page, url: string, signal?: AbortSignal, waitForNetworkIdle = true): Promise<void> {
    throwIfAborted(signal);
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: this.input.config.BROWSER_USE_NAVIGATION_TIMEOUT_MS,
    });
    if (waitForNetworkIdle) {
      await page.waitForLoadState("networkidle", { timeout: 2_000 }).catch(() => undefined);
    }
  }

  private assertTime(session: SessionState, substantial: boolean): void {
    if (substantial && session.timeoutAt - Date.now() < EXTENSION_REQUIRED_MS) {
      throw new BrowserUseRuntimeError(
        "extension_required",
        "Less than 60 seconds remain in this browser session. Extend it before continuing.",
      );
    }
  }

  private assertNoOtherActiveThread(state: UserState, threadId: string): void {
    if ([...state.activeTurns.keys()].some((activeThreadId) => activeThreadId !== threadId)
      || state.session.phase === "open" && state.session.value.view && state.session.value.view.request.threadId !== threadId) {
      throw new BrowserUseRuntimeError(
        "session_busy",
        "Another thread is actively using this user's browser session.",
      );
    }
  }

  private resumeTask(session: SessionState) {
    delete session.lastInteractionAt;
    session.timeoutAt = Math.min(session.providerTimeoutAt, Date.now() + session.timeoutMinutes * 60_000);
  }

  private idleRemaining(session: SessionState): number {
    const elapsed = session.lastInteractionAt === undefined ? 0 : Date.now() - session.lastInteractionAt;
    return Math.max(0, this.input.config.BROWSER_USE_IDLE_TIMEOUT_MS - elapsed);
  }

  private scheduleCleanup(state: UserState): void {
    const session = state.session;
    if (this.lifecycle.phase !== "running" || session.phase === "closed") return;
    if (session.phase === "stop_pending") {
      const remaining = session.timeoutAt - Date.now();
      if (remaining > 0 && !state.deadlineTimer) {
        state.deadlineTimer = setTimeout(() => void this.autoClose(state, session, "retry"), Math.min(STOP_RETRY_DELAY_MS, remaining));
        state.deadlineTimer.unref?.();
      }
      return;
    }
    clearTimer(state, "idleTimer");
    clearTimer(state, "deadlineTimer");
    const deadlineDelay = Math.max(0, session.value.timeoutAt - Date.now() - DEADLINE_MARGIN_MS);
    state.deadlineTimer = setTimeout(() => void this.autoClose(state, session, "deadline"), deadlineDelay);
    state.deadlineTimer.unref?.();
    if (!state.activeTurns.size || session.value.lastInteractionAt !== undefined) {
      const idleDelay = this.idleRemaining(session.value);
      state.idleTimer = setTimeout(() => void this.autoClose(state, session, "idle"), idleDelay);
      state.idleTimer.unref?.();
    }
  }

  private async autoClose(state: UserState, expected: BrowserSession, reason: "idle" | "deadline" | "retry"): Promise<void> {
    await state.lock.run(async () => {
      if (this.lifecycle.phase !== "running" || state.session !== expected) return;
      if (expected.phase === "open") {
        const session = expected.value;
        // A timer may already be queued behind an input or a handoff
        // holding the user lock. Recheck the current deadline under it.
        if (reason === "idle") {
          if (session.lastInteractionAt !== undefined && this.idleRemaining(session) > 0) return this.scheduleCleanup(state);
          if (state.activeTurns.size) {
            session.view?.dispose();
            if (session.lastInteractionAt !== undefined) this.resumeTask(session);
            return this.scheduleCleanup(state);
          }
        }
        if (reason === "deadline") {
          if (session.timeoutAt > Date.now() + DEADLINE_MARGIN_MS) return this.scheduleCleanup(state);
          if (session.view && this.idleRemaining(session) > 0) {
            return this.renewViewLocked(state, session, session.view);
          }
        }
      }
      await this.closeSessionLocked(state, reason);
    }).catch((error) => {
      this.input.logger?.warn("Browser Use automatic cleanup failed", {
        userId: state.userId,
        reason,
        error: String(error),
      });
    });
  }

  private async closeSessionLocked(state: UserState, reason: string): Promise<void> {
    clearTimer(state, "idleTimer");
    clearTimer(state, "deadlineTimer");
    if (state.session.phase === "closed") return;
    const session = state.session.phase === "open" ? state.session.value : undefined;
    if (state.session.phase === "open") {
      state.session = await this.prepareStop(state.session.value);
    }
    const pending = state.session;
    try {
      await this.stopRemote(pending.id);
      await this.input.repos.browserUseProfiles.setSession(this.input.config.BROWSER_USE_DEPLOYMENT_ID, state.userId);
      if (pending.profileSave?.before?.updatedAt) {
        const saved = await this.waitForProfileSave(pending.profileSave.id, pending.profileSave.before);
        if (!saved) this.input.logger?.warn("Browser Use profile save was not confirmed before disconnect", {
          userId: state.userId,
          reason,
        });
      } else if (pending.profileSave) {
        // The provider saves asynchronously. Keep CDP connected when profile metadata cannot be polled.
        await delay(PROFILE_SAVE_TIMEOUT_MS);
      }
      state.session = { phase: "closed" };
    } catch (error) {
      this.scheduleCleanup(state);
      throw error;
    } finally {
      // Keep CDP through a retry when the provider still owes a profile save.
      if (state.session !== pending || !pending.profileSave || reason === "shutdown" || Date.now() >= pending.timeoutAt) {
        const browser = pending.profileSave?.browser ?? session?.browser;
        if (pending.profileSave) delete pending.profileSave.browser;
        await browser?.close().catch(() => undefined);
      }
    }
    this.input.logger?.info("Browser Use session stopped", { userId: state.userId, reason });
  }

  private async prepareStop(session: SessionState): Promise<Extract<BrowserSession, { phase: "stop_pending" }>> {
    session.view?.dispose();
    const finalStorageSignature = await browserStorageSignature(session.context);
    // An unavailable initial or final snapshot means the storage state is unknown,
    // not unchanged. Wait for the provider's profile-save signal in that case so
    // cookies acquired during the session are not discarded on disconnect.
    const storageChanged = session.storageSignature === null
      || finalStorageSignature === null
      || finalStorageSignature !== session.storageSignature;
    const pages = new Set([...session.tabs.values()].map((tab) => tab.page));
    for (const page of session.context.pages()) pages.add(page);
    for (const tab of session.tabs.values()) tab.refs.clear();
    await Promise.all([...pages].map((page) => page.close().catch(() => undefined)));
    session.tabs.clear();
    session.downloadHints.length = 0;
    session.downloadSelections.clear();
    const profileBefore = storageChanged
      ? await this.api.getProfile(session.profileId).catch(() => undefined)
      : undefined;
    return {
      phase: "stop_pending", id: session.id, timeoutAt: session.providerTimeoutAt,
      ...(storageChanged ? { profileSave: { id: session.profileId, before: profileBefore, browser: session.browser } } : {}),
    };
  }

  private async waitForProfileSave(profileId: string, before: BrowserUseProfile): Promise<boolean> {
    const beforeSignature = profileSaveSignature(before);
    const deadline = Date.now() + PROFILE_SAVE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const current = await this.api.getProfile(profileId).catch(() => undefined);
      if (current && profileSaveSignature(current) !== beforeSignature) return true;
      await delay(PROFILE_SAVE_POLL_MS);
    }
    return false;
  }

  private async stopRemote(sessionId: string): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= STOP_RETRIES; attempt += 1) {
      try {
        const stopped = await this.api.stopBrowser(sessionId, AbortSignal.timeout(5_000));
        this.logUnexpectedProxyUsage(stopped, "stop");
        return;
      } catch (error) {
        if (error instanceof BrowserUseHttpError && error.status === 404) return;
        lastError = error;
        if (error instanceof BrowserUseHttpError && error.status < 500 && error.status !== 429) break;
      }
    }
    throw redactBrowserUseError(this.input.config, lastError);
  }

  private logUnexpectedProxyUsage(session: BrowserUseSession, phase: "create" | "stop"): void {
    const usedMb = Number(session.proxyUsedMb ?? 0);
    const cost = Number(session.proxyCost ?? 0);
    if (Number.isFinite(usedMb) && usedMb <= 0 && Number.isFinite(cost) && cost <= 0) return;
    this.input.logger?.warn("Browser Use reported proxy usage for a no-proxy session", {
      phase,
      proxyUsedMb: Number.isFinite(usedMb) ? usedMb : "reported",
      proxyCost: Number.isFinite(cost) ? cost : "reported",
    });
  }

  private async allDownloads(session: SessionState, includeUrls: boolean, signal?: AbortSignal): Promise<BrowserUseDownload[]> {
    const files: BrowserUseDownload[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
      const response = await this.api.listDownloads(session.id, { includeUrls, cursor, limit: 100 }, signal);
      files.push(...response.files);
      if (!response.hasMore || !response.nextCursor) break;
      cursor = response.nextCursor;
    }
    return files;
  }
}

/**
 * Browser Use lists downloads only by path, and Playwright over CDP exposes no
 * identity that maps a download event to that path. A file is attributed to a
 * tab only when every download event with its name in this session came from
 * that tab and there are no more files with the name than such events.
 * Anything else is reported as ambiguous instead of guessed.
 */
function tabDownloads(hints: DownloadHint[], tabId: string, files: BrowserUseDownload[]): { owned: BrowserUseDownload[]; ambiguous: string[] } {
  const owned: BrowserUseDownload[] = [];
  const ambiguous: string[] = [];
  const names = [...new Set(hints.filter((hint) => hint.tabId === tabId).map((hint) => hint.filename))];
  for (const filename of names) {
    const named = hints.filter((hint) => hint.filename === filename);
    const earliest = Math.min(...named.map((hint) => hint.startedAt));
    const candidates = files.filter((file) => {
      if (path.posix.basename(file.path) !== filename) return false;
      const modified = Date.parse(file.lastModified);
      return !Number.isFinite(modified) || modified >= earliest - 10_000;
    });
    if (!candidates.length) continue;
    if (named.some((hint) => hint.tabId !== tabId) || candidates.length > named.length) ambiguous.push(filename);
    else owned.push(...candidates);
  }
  return { owned, ambiguous };
}

function targetLocator(tab: TabState, target: { ref?: string; selector?: string }) {
  if (target.ref) {
    if (!tab.refs.has(target.ref)) {
      throw new BrowserUseRuntimeError("stale_ref", `Browser ref ${target.ref} is stale. Take a new snapshot.`);
    }
    return tab.page.locator(`[data-ai-tg-browser-ref="${target.ref}"]`).first();
  }
  return tab.page.locator(target.selector!).first();
}

async function pageResult(session: SessionState, tab: TabState): Promise<Record<string, unknown>> {
  return {
    tab_id: tab.id,
    url: tab.page.url(),
    title: await safeTitle(tab.page),
    session_remaining_seconds: remainingSeconds(session),
  };
}

async function safeTitle(page: Page): Promise<string> {
  return page.title().catch(() => "");
}

function remainingSeconds(session: SessionState): number {
  return Math.max(0, Math.floor((session.timeoutAt - Date.now()) / 1000));
}

function clampTimeout(value: number): number {
  return Math.max(5, Math.min(MAX_BROWSER_MINUTES, Math.trunc(value)));
}

function clearTimer(state: UserState, key: "idleTimer" | "deadlineTimer"): void {
  const timer = state[key];
  if (timer) clearTimeout(timer);
  state[key] = undefined;
}

function profileSaveSignature(profile: BrowserUseProfile): string {
  return JSON.stringify({
    updatedAt: profile.updatedAt ?? null,
    lastUsedAt: profile.lastUsedAt ?? null,
    cookieDomains: profile.cookieDomains ?? null,
  });
}

function browserTimeoutRequestResult(
  session: SessionState,
  requestedTimeoutMinutes: number,
): Record<string, unknown> {
  const requested = clampTimeout(requestedTimeoutMinutes);
  const applied = session.timeoutAt >= Date.now() + requested * 60_000 - DEADLINE_MARGIN_MS;
  return {
    requested_timeout_minutes: requested,
    timeout_request_applied: applied,
    effective_session_timeout_minutes: session.timeoutMinutes,
    ...(!applied
      ? {
          extension_required: true,
          extension_hint: "Call browser_extend_session to roll the existing session over to the requested duration.",
        }
      : {}),
  };
}

async function browserStorageSignature(context: BrowserContext): Promise<string | null> {
  if (typeof context.storageState !== "function") return null;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), STORAGE_STATE_TIMEOUT_MS);
    timer.unref?.();
  });
  const state = await Promise.race([
    context.storageState({ indexedDB: true }).catch(() => undefined),
    timeout,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  return state ? sha256Hex(JSON.stringify(state)) : null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

class AsyncLock {
  private tail: Promise<void> = Promise.resolve();

  private pending = 0;

  constructor(private readonly onIdle?: () => void) {}

  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.pending += 1;
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.tail;
    this.tail = previous.then(() => current, () => current);
    await previous;
    try {
      throwIfAborted(signal);
      return await operation();
    } finally {
      release();
      this.pending -= 1;
      if (this.pending === 0) this.onIdle?.();
    }
  }
}

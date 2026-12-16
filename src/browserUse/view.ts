import type { BrowserContext, CDPSession, Frame, Page } from "playwright-core";
import { z } from "zod";
import { DEFAULT_VIEWPORT, markPersonalInput } from "./pageOperations.js";

const size = { width: z.int().min(320).max(1920), height: z.int().min(240).max(1080) };
const point = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };
const delta = z.int().min(-4000).max(4000);
const action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("click"), ...point }),
  z.object({ type: z.literal("scroll"), ...point, dx: delta, dy: delta }),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(4096) }),
  z.object({ type: z.literal("key"), key: z.enum([
    "Backspace", "Delete", "Enter", "Tab", "Shift+Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft",
    "ArrowRight", "Home", "End", "PageUp", "PageDown", "Control+a", "Control+z",
  ]) }),
  z.object({ type: z.literal("back") }),
  z.object({ type: z.literal("forward") }),
  z.object({ type: z.literal("reload") }),
  z.object({ type: z.literal("new") }),
  z.object({ type: z.literal("select"), id: z.uuid() }),
  z.object({ type: z.literal("close"), id: z.uuid() }),
  z.object({ type: z.literal("navigate"), url: z.httpUrl().max(8192).refine(raw => {
    const url = new URL(raw);
    return !url.username && !url.password;
  }) }),
  z.object({ type: z.literal("resize"), ...size }),
]);
export const browserOpen = z.object({
  type: z.literal("open"), userId: z.int().positive(), threadId: z.uuid(), messageId: z.int().positive(), ...size,
}).strict();
export const browserInput = z.object({
  type: z.literal("input"), target: z.uuid(), actions: z.array(action).min(1).max(32),
}).strict();
export type BrowserAction = z.infer<typeof action>;
export type BrowserOpen = z.infer<typeof browserOpen>;
export type BrowserInput = z.infer<typeof browserInput>;
export interface BrowserState {
  target: string;
  active: string;
  url: string;
  tabs: Array<{ id: string; label: string }>;
}
export interface BrowserStream {
  state(state: BrowserState): void;
  frame(bytes: Buffer): void;
  reconnecting?(): void;
  navigationFailed?(): void;
  close(reason?: "restore"): void;
}

function address(page: Page) {
  const url = URL.parse(page.url());
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url : null;
}

const SCREENCAST_QUALITY = 72;
const FIRST_FRAME_FALLBACK_MS = 120;
// CDP uses Windows virtual key codes even on Linux. Printable keys, Enter
// and modifier combinations keep Playwright's text and modifier handling.
const navigationKeys: Record<string, number> = {
  Backspace: 8, Tab: 9, PageUp: 33, PageDown: 34, End: 35, Home: 36,
  ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
};

// Only the signed-in owner gets a session-wide tab strip. Model tools continue
// to use the separate thread-owned tab registry in the runtime.
export class BrowserView {
  private readonly tabs = new Map<Page, string>();
  private readonly tabsById = new Map<string, Page>();
  private readonly visited = new Set<Page>();
  private readonly sessions = new Map<Page, CDPSession>();
  private current?: Page;
  private target = crypto.randomUUID();
  private cdp?: CDPSession;
  private frameReceived = false;
  private stopped = false;
  private firstFrame?: ReturnType<typeof setTimeout>;
  private selecting?: { page: Page; done: Promise<void> };
  private lastState?: string;
  private viewport: { width: number; height: number };

  constructor(
    readonly request: BrowserOpen,
    private context: BrowserContext,
    private readonly stream: BrowserStream,
    private readonly onSelect: (page: Page) => void,
    private readonly onClose: () => void,
  ) {
    this.viewport = { width: request.width, height: request.height };
  }

  get closed() { return this.stopped; }
  get activePage() { return this.current; }

  replacedBy(view: BrowserView) {
    if (view.current) this.visited.delete(view.current);
    this.dispose();
  }

  get viewportSize() { return { ...this.viewport }; }

  async start(page: Page, context = this.context) {
    if (this.stopped) return;
    this.context = context;
    this.context.on("page", this.add).on("close", this.dispose);
    for (const tab of this.context.pages()) this.watch(tab);
    this.watch(page);
    await this.select(page);
  }

  private watch(page: Page) {
    if (this.tabs.has(page) || page.isClosed()) return;
    const id = crypto.randomUUID();
    this.tabs.set(page, id);
    this.tabsById.set(id, page);
    page.on("framenavigated", this.navigate).on("close", this.remove);
  }

  private add = (page: Page) => {
    this.watch(page);
    this.publish();
  };

  private popup = (page: Page) => { void this.select(page).catch(this.dispose); };

  private remove = (page: Page) => {
    page.off("framenavigated", this.navigate).off("close", this.remove);
    const id = this.tabs.get(page);
    if (id) this.tabsById.delete(id);
    this.tabs.delete(page);
    this.visited.delete(page);
    const session = this.sessions.get(page);
    if (session) this.dropSession(page, session);
    if (this.current !== page) return this.publish();
    const next = [...this.visited].at(-1) ?? [...this.tabs.keys()].at(-1);
    if (next) void this.select(next).catch(this.dispose);
    else this.dispose();
  };

  private navigate = (frame: Frame) => {
    if (frame !== frame.page().mainFrame()) return;
    if (frame.page() === this.current) {
      this.target = crypto.randomUUID();
      if (this.cdp) this.expectFrame(this.cdp);
    }
    this.publish();
  };

  private publish() {
    if (!this.current || this.stopped) return;
    const url = address(this.current);
    const state: BrowserState = {
      active: this.tabs.get(this.current)!, target: this.target,
      url: url ? url.origin + (url.pathname === "/" ? "" : url.pathname) : "",
      tabs: [...this.tabs].map(([page, id]) => ({ id, label: address(page)?.host ?? "" })),
    };
    const serialized = JSON.stringify(state);
    if (serialized === this.lastState) return;
    this.lastState = serialized;
    this.stream.state(state);
  }

  private needsResize(page: Page, size = this.viewport) {
    // Playwright keeps this value locally, so checking it needs no CDP call.
    const applied = page.viewportSize();
    return applied?.width !== size.width || applied.height !== size.height;
  }

  private deliverFrame(cdp: CDPSession, data: string) {
    if (this.stopped || this.cdp !== cdp) return;
    this.frameReceived = true;
    if (this.firstFrame) {
      clearTimeout(this.firstFrame);
      this.firstFrame = undefined;
    }
    this.stream.frame(Buffer.from(data, "base64"));
  }

  private dropSession(page: Page, session: CDPSession) {
    if (this.sessions.get(page) === session) this.sessions.delete(page);
    if (this.cdp === session) {
      clearTimeout(this.firstFrame);
      this.firstFrame = undefined;
      this.cdp = undefined;
      this.frameReceived = false;
    }
    void session.detach().catch(() => {});
  }

  private async ensureSession(page: Page): Promise<CDPSession | null> {
    const existing = this.sessions.get(page);
    if (existing) return existing;
    const cdp = await this.context.newCDPSession(page).catch(() => null);
    if (!cdp) return null;
    if (this.stopped || !this.tabs.has(page) || page.isClosed()) {
      void cdp.detach().catch(() => {});
      return null;
    }
    const raced = this.sessions.get(page);
    if (raced) {
      void cdp.detach().catch(() => {});
      return raced;
    }
    cdp.on("Page.screencastFrame", ({ sessionId, data }) => {
      void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      this.deliverFrame(cdp, data);
    });
    this.sessions.set(page, cdp);
    return cdp;
  }

  private async startScreencast(page: Page, cdp: CDPSession, allowRetry: boolean): Promise<void> {
    try {
      // Browser Use can run at a high device scale. Stream at the size
      // displayed in chat instead of transmitting unused device pixels.
      await cdp.send("Page.startScreencast", {
        format: "jpeg", quality: SCREENCAST_QUALITY, everyNthFrame: 1,
        maxWidth: this.viewport.width, maxHeight: this.viewport.height,
      });
    } catch (error) {
      if (this.stopped || this.cdp !== cdp || page.isClosed()) return;
      if (!allowRetry) throw error;
      this.dropSession(page, cdp);
      const fresh = await this.ensureSession(page);
      if (this.stopped || page !== this.current || page.isClosed()) return;
      if (!fresh) throw new Error("Browser stream unavailable.");
      this.cdp = fresh;
      return this.startScreencast(page, fresh, false);
    }
    if (this.cdp === cdp && !this.frameReceived && !this.firstFrame) this.expectFrame(cdp);
  }

  // An idle page may not repaint after a tab or document change.
  private expectFrame(cdp: CDPSession) {
    clearTimeout(this.firstFrame);
    this.frameReceived = false;
    const target = this.target;
    this.firstFrame = setTimeout(async () => {
      this.firstFrame = undefined;
      const shot = await cdp.send("Page.captureScreenshot", {
        format: "jpeg", quality: SCREENCAST_QUALITY, optimizeForSpeed: true,
      }).catch(() => null);
      if (shot && target === this.target && !this.frameReceived) this.deliverFrame(cdp, shot.data);
    }, FIRST_FRAME_FALLBACK_MS);
  }

  private select(page: Page): Promise<void> {
    if (this.stopped || page.isClosed()) return Promise.resolve();
    if (this.current === page) {
      return this.selecting?.page === page ? this.selecting.done : Promise.resolve();
    }
    const done = this.selectNow(page).finally(() => {
      if (this.selecting?.done === done) this.selecting = undefined;
    });
    this.selecting = { page, done };
    return done;
  }

  private async selectNow(page: Page) {
    this.stopFrames();
    this.current = page;
    page.on("popup", this.popup);
    this.onSelect(page);
    this.target = crypto.randomUUID();
    this.publish();
    this.visited.delete(page);
    this.visited.add(page);
    const cached = this.sessions.get(page);
    const resize = this.needsResize(page);
    if (cached && !resize) {
      this.cdp = cached;
      await Promise.all([page.bringToFront().catch(() => {}), this.startScreencast(page, cached, true)]);
      return;
    }
    const [cdp] = await Promise.all([
      this.ensureSession(page),
      page.bringToFront().catch(() => {}),
      resize && page.setViewportSize(this.viewport).catch(() => {}),
    ]);
    if (this.stopped || page !== this.current || page.isClosed()) return;
    if (!cdp) throw new Error("Browser stream unavailable.");
    this.cdp = cdp;
    await this.startScreencast(page, cdp, Boolean(cached));
  }

  private stopFrames() {
    this.current?.off("popup", this.popup);
    clearTimeout(this.firstFrame);
    this.firstFrame = undefined;
    const old = this.cdp;
    this.cdp = undefined;
    this.frameReceived = false;
    if (old) void old.send("Page.stopScreencast").catch(() => {});
  }

  // A provider rollover changes the CDP connection while the authenticated
  // chat socket stays open. The replacement page gets a fresh input target.
  detach() {
    this.stopFrames();
    this.context.off("page", this.add).off("close", this.dispose);
    for (const tab of this.tabs.keys()) tab.off("framenavigated", this.navigate).off("close", this.remove);
    for (const session of this.sessions.values()) void session.detach().catch(() => {});
    for (const page of this.visited) {
      if (this.needsResize(page, DEFAULT_VIEWPORT)) {
        void page.setViewportSize(DEFAULT_VIEWPORT).catch(() => {});
      }
    }
    this.sessions.clear();
    this.tabs.clear();
    this.tabsById.clear();
    this.visited.clear();
    this.current = undefined;
    this.selecting = undefined;
    this.lastState = undefined;
    if (!this.stopped) this.stream.reconnecting?.();
  }

  dispose = () => this.close();

  close(reason?: "restore") {
    if (this.stopped) return;
    this.stopped = true;
    this.detach();
    this.onClose();
    this.stream.close(reason);
  }

  async input(request: BrowserInput) {
    const page = this.current;
    if (!page) return false;
    if (this.selecting?.page === page) await this.selecting.done.catch(() => {});
    let interacted = false;
    const navigation = { waitUntil: "commit", timeout: 5000 } as const;
    for (let index = 0; index < request.actions.length; index++) {
      const event = request.actions[index]!;
      // A click can navigate or open a popup. Never redirect queued typing.
      if (this.stopped || request.target !== this.target || page.isClosed()) break;
      if (event.type === "select" || event.type === "close") {
        const tab = this.tabsById.get(event.id);
        if (!tab) continue;
        if (event.type === "select") await this.select(tab);
        else if (this.tabs.size > 1) await tab.close();
      } else if (event.type === "new") {
        const created = await this.context.newPage();
        this.watch(created);
        await this.select(created);
      } else if (event.type === "resize") {
        if (request.actions[index + 1]?.type === "resize") continue;
        if (event.width === this.viewport.width && event.height === this.viewport.height) continue;
        this.viewport = { width: event.width, height: event.height };
        await page.setViewportSize(this.viewport);
        if (this.cdp && !this.stopped && this.current === page && !page.isClosed()) {
          await this.startScreencast(page, this.cdp, true);
        }
        continue;
      } else if (event.type === "navigate" || event.type === "back" || event.type === "forward" || event.type === "reload") {
        try {
          if (event.type === "navigate") await page.goto(event.url, navigation);
          else if (event.type === "back") await page.goBack(navigation);
          else if (event.type === "forward") await page.goForward(navigation);
          else await page.reload(navigation);
        } catch {
          if (!this.stopped && page === this.current) this.stream.navigationFailed?.();
          return true;
        }
      } else if (!address(page)) continue;
      else if (event.type === "key") {
        const key = event.key;
        const windowsVirtualKeyCode = navigationKeys[key];
        if (this.cdp && windowsVirtualKeyCode) {
          // Send the pair in order on the same connection. Still wait before
          // the next action so a navigation can invalidate the input target.
          const params = { key, code: key, windowsVirtualKeyCode };
          await Promise.all([
            this.cdp.send("Input.dispatchKeyEvent", { ...params, type: "rawKeyDown" }),
            this.cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" }),
          ]);
        } else await page.keyboard.press(key);
      } else if (event.type === "text") {
        markPersonalInput(page);
        await page.keyboard.insertText(event.text);
      } else {
        const { width, height } = this.viewport;
        const x = Math.min(width - 1, width * event.x), y = Math.min(height - 1, height * event.y);
        if (event.type === "click") {
          await page.mouse.click(x, y);
        } else {
          await this.cdp?.send("Input.dispatchMouseEvent", {
            type: "mouseWheel", x, y, deltaX: event.dx, deltaY: event.dy,
          });
        }
      }
      interacted = true;
    }
    return interacted;
  }
}

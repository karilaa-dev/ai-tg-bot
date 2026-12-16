import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright-core";
import { BrowserView, type BrowserOpen, type BrowserState } from "../../src/browserUse/view.js";
import { DEFAULT_VIEWPORT, hasPersonalInput } from "../../src/browserUse/pageOperations.js";

class MockCDPSession extends EventEmitter {
  readonly calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  detached = false;
  failNextStartScreencast = false;
  inFlight = 0;
  maxInFlight = 0;
  delayMs = 0;

  async send(method: string, params?: Record<string, unknown>) {
    this.calls.push({ method, params });
    if (method === "Page.startScreencast" && this.failNextStartScreencast) {
      this.failNextStartScreencast = false;
      throw new Error("Target closed");
    }
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      if (method === "Page.captureScreenshot") return { data: Buffer.from("shot").toString("base64") };
      return {};
    } finally {
      this.inFlight -= 1;
    }
  }

  async detach() {
    this.detached = true;
  }
}

class MockPage extends EventEmitter {
  readonly mouse = { click: vi.fn(async () => {}) };
  readonly keyboard = {
    press: vi.fn(async () => {}),
    insertText: vi.fn(async () => {}),
  };
  readonly setViewportCalls: Array<{ width: number; height: number }> = [];
  readonly bringToFrontCalls: number[] = [];
  private currentViewport: { width: number; height: number } | null = null;
  closed = false;
  private readonly frame = { page: () => this };

  constructor(public currentUrl: string) {
    super();
  }

  url() { return this.currentUrl; }
  isClosed() { return this.closed; }
  mainFrame() { return this.frame; }
  viewportSize() { return this.currentViewport; }

  async setViewportSize(size: { width: number; height: number }) {
    this.setViewportCalls.push({ ...size });
    this.currentViewport = { ...size };
  }

  async bringToFront() {
    this.bringToFrontCalls.push(Date.now());
  }

  async goto(url: string) {
    this.currentUrl = url;
    this.emit("framenavigated", this.frame);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", this);
  }
}

class MockContext extends EventEmitter {
  readonly sessionsByPage = new Map<MockPage, MockCDPSession[]>();
  newCDPSessionCount = 0;
  sessionDelayMs = 0;

  constructor(readonly pageList: MockPage[]) {
    super();
  }

  pages() { return this.pageList as unknown as Page[]; }

  async newPage() {
    const page = new MockPage("about:blank");
    this.pageList.push(page);
    this.emit("page", page);
    return page as unknown as Page;
  }

  async newCDPSession(page: Page) {
    this.newCDPSessionCount += 1;
    const mockPage = page as unknown as MockPage;
    const session = new MockCDPSession();
    session.delayMs = this.sessionDelayMs;
    const existing = this.sessionsByPage.get(mockPage) ?? [];
    existing.push(session);
    this.sessionsByPage.set(mockPage, existing);
    return session;
  }
}

const REQUEST: BrowserOpen = {
  type: "open",
  userId: 7,
  threadId: "123e4567-e89b-42d3-a456-426614174010",
  messageId: 42,
  width: 1000,
  height: 700,
};

describe("BrowserView", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("reuses CDP sessions and applied viewports across tab switches and drops background frames", async () => {
    const pageA = new MockPage("https://login.example/sign-in");
    const pageB = new MockPage("https://mail.example/inbox");
    const context = new MockContext([pageA, pageB]);
    const states: BrowserState[] = [];
    const frames: Buffer[] = [];
    const stream = {
      state: vi.fn((state: BrowserState) => states.push(state)),
      frame: vi.fn((bytes: Buffer) => frames.push(bytes)),
      close: vi.fn(),
    };
    const view = new BrowserView(REQUEST, context as unknown as BrowserContext, stream, () => {}, () => {});
    await view.start(pageA as unknown as Page);

    const firstState = states.at(-1)!;
    const idA = firstState.tabs[0]!.id;
    const idB = firstState.tabs[1]!.id;

    // Switch A -> B -> A -> B -> A
    for (const id of [idB, idA, idB, idA]) {
      await view.input({ type: "input", target: states.at(-1)!.target, actions: [{ type: "select", id }] });
    }

    // Only one CDP session and one viewport resize per tab across 5 total selections.
    expect(context.newCDPSessionCount).toBe(2);
    expect(pageA.setViewportCalls).toEqual([{ width: 1000, height: 700 }]);
    expect(pageB.setViewportCalls).toEqual([{ width: 1000, height: 700 }]);

    const cdpA = context.sessionsByPage.get(pageA)![0]!;
    const cdpB = context.sessionsByPage.get(pageB)![0]!;
    expect(cdpA.detached).toBe(false);
    expect(cdpB.detached).toBe(false);
    expect(cdpA.calls.filter((call) => call.method === "Page.stopScreencast")).toHaveLength(2);
    expect(cdpB.calls.filter((call) => call.method === "Page.stopScreencast")).toHaveLength(2);

    // Background tab frame is acked to keep Chromium healthy, but never forwarded to the viewer.
    cdpB.emit("Page.screencastFrame", { sessionId: 99, data: Buffer.from("bg-frame").toString("base64") });
    expect(cdpB.calls.at(-1)).toEqual({ method: "Page.screencastFrameAck", params: { sessionId: 99 } });
    expect(frames).toHaveLength(0);

    // Active tab frame is delivered and acked.
    cdpA.emit("Page.screencastFrame", { sessionId: 100, data: Buffer.from("fg-frame").toString("base64") });
    expect(frames.map((frame) => frame.toString())).toEqual(["fg-frame"]);

    // Background sub-path navigation with unchanged host emits no duplicate state message.
    const stateCountBeforeBgNav = states.length;
    await pageB.goto("https://mail.example/message/123");
    expect(states).toHaveLength(stateCountBeforeBgNav);

    // Background navigation to a different host updates the tab label.
    await pageB.goto("https://accounts.example/verify");
    expect(states).toHaveLength(stateCountBeforeBgNav + 1);
    expect(states.at(-1)!.tabs.map((tab) => tab.label)).toEqual(["login.example", "accounts.example"]);

    view.dispose();
    expect(cdpA.detached).toBe(true);
    expect(cdpB.detached).toBe(true);
    expect(pageA.setViewportCalls.at(-1)).toEqual(DEFAULT_VIEWPORT);
    expect(pageB.setViewportCalls.at(-1)).toEqual(DEFAULT_VIEWPORT);
  });

  it("recovers automatically when a cached CDP session fails on startScreencast", async () => {
    const pageA = new MockPage("https://login.example/");
    const pageB = new MockPage("https://mail.example/");
    const context = new MockContext([pageA, pageB]);
    const states: BrowserState[] = [];
    const view = new BrowserView(
      REQUEST,
      context as unknown as BrowserContext,
      { state: (state) => states.push(state), frame: () => {}, close: () => {} },
      () => {},
      () => {},
    );
    await view.start(pageA as unknown as Page);
    const idA = states[0]!.tabs[0]!.id;
    const idB = states[0]!.tabs[1]!.id;
    await view.input({ type: "input", target: states.at(-1)!.target, actions: [{ type: "select", id: idB }] });

    const staleSession = context.sessionsByPage.get(pageA)![0]!;
    staleSession.failNextStartScreencast = true;

    await view.input({ type: "input", target: states.at(-1)!.target, actions: [{ type: "select", id: idA }] });
    expect(staleSession.detached).toBe(true);
    expect(context.sessionsByPage.get(pageA)).toHaveLength(2);
    expect(context.sessionsByPage.get(pageA)![1]!.calls.some((call) => call.method === "Page.startScreencast")).toBe(true);
    view.dispose();
  });

  it("discards a connection that finishes attaching after a provider rollover", async () => {
    const page = new MockPage("https://login.example/");
    const context = new MockContext([page]);
    const stream = { state: vi.fn(), frame: vi.fn(), close: vi.fn() };
    const view = new BrowserView(REQUEST, context as unknown as BrowserContext, stream, () => {}, () => {});
    const starting = view.start(page as unknown as Page);
    view.detach();
    await starting;
    const session = context.sessionsByPage.get(page)![0]!;
    expect(session.detached).toBe(true);
    expect(session.calls).toEqual([]);
    view.dispose();
  });

  it("propagates an initial connection failure to the socket handler", async () => {
    const page = new MockPage("https://login.example/");
    const context = new MockContext([page]);
    vi.spyOn(context, "newCDPSession").mockRejectedValueOnce(new Error("Connection closed"));
    const stream = { state: vi.fn(), frame: vi.fn(), close: vi.fn() };
    const view = new BrowserView(REQUEST, context as unknown as BrowserContext, stream, () => {}, () => {});
    await expect(view.start(page as unknown as Page)).rejects.toThrow("Browser stream unavailable");
    view.dispose();
  });

  it("sends navigation key pairs together and preserves ordered clicks, shortcuts and private text", async () => {
    const page = new MockPage("https://login.example/");
    const context = new MockContext([page]);
    context.sessionDelayMs = 5;
    const states: BrowserState[] = [];
    const view = new BrowserView(
      REQUEST,
      context as unknown as BrowserContext,
      { state: (state) => states.push(state), frame: () => {}, close: () => {} },
      () => {},
      () => {},
    );
    await view.start(page as unknown as Page);
    const cdp = context.sessionsByPage.get(page)![0]!;
    cdp.calls.length = 0;
    cdp.maxInFlight = 0;

    const interacted = await view.input({
      type: "input",
      target: states[0]!.target,
      actions: [
        { type: "click", x: 0.5, y: 0.25 },
        { type: "key", key: "ArrowRight" },
        { type: "key", key: "Shift+Tab" },
        { type: "text", text: "secret-otp" },
      ],
    });
    expect(interacted).toBe(true);
    expect(cdp.maxInFlight).toBe(2);
    expect(cdp.calls.map((call) => [call.method, call.params?.type, call.params?.key])).toEqual([
      ["Input.dispatchKeyEvent", "rawKeyDown", "ArrowRight"],
      ["Input.dispatchKeyEvent", "keyUp", "ArrowRight"],
    ]);
    expect(page.mouse.click).toHaveBeenCalledWith(500, 175);
    expect(page.keyboard.press).toHaveBeenCalledExactlyOnceWith("Shift+Tab");
    expect(page.keyboard.insertText).toHaveBeenCalledWith("secret-otp");
    expect(hasPersonalInput(page as unknown as Page)).toBe(true);
    view.dispose();
  });

  it("coalesces consecutive resize events, updates screencast bounds, and keeps resize non-interactive", async () => {
    const pageA = new MockPage("https://login.example/");
    const pageB = new MockPage("https://mail.example/");
    const context = new MockContext([pageA, pageB]);
    const states: BrowserState[] = [];
    const view = new BrowserView(
      REQUEST,
      context as unknown as BrowserContext,
      { state: (state) => states.push(state), frame: () => {}, close: () => {} },
      () => {},
      () => {},
    );
    await view.start(pageA as unknown as Page);
    const idA = states[0]!.tabs[0]!.id;
    const idB = states[0]!.tabs[1]!.id;
    await view.input({ type: "input", target: states.at(-1)!.target, actions: [{ type: "select", id: idB }] });
    await view.input({ type: "input", target: states.at(-1)!.target, actions: [{ type: "select", id: idA }] });

    const cdpA = context.sessionsByPage.get(pageA)![0]!;
    cdpA.calls.length = 0;
    pageA.setViewportCalls.length = 0;
    pageB.setViewportCalls.length = 0;

    const interacted = await view.input({
      type: "input",
      target: states.at(-1)!.target,
      actions: [
        { type: "resize", width: 800, height: 600 },
        { type: "resize", width: 640, height: 480 },
        { type: "resize", width: 1200, height: 800 },
      ],
    });
    expect(interacted).toBe(false);
    expect(pageA.setViewportCalls).toEqual([{ width: 1200, height: 800 }]);
    expect(cdpA.calls.filter((call) => call.method === "Page.startScreencast")).toEqual([
      {
        method: "Page.startScreencast",
        params: { format: "jpeg", quality: 72, everyNthFrame: 1, maxWidth: 1200, maxHeight: 800 },
      },
    ]);

    // Switching back to tab B resizes it to the updated dimensions.
    await view.input({ type: "input", target: states.at(-1)!.target, actions: [{ type: "select", id: idB }] });
    expect(pageB.setViewportCalls).toEqual([{ width: 1200, height: 800 }]);
    view.dispose();
  });

  it("captures an optimized fallback frame after 120ms on idle pages and cancels it on live frames", async () => {
    vi.useFakeTimers();
    const pageA = new MockPage("https://idle.example/");
    const pageB = new MockPage("https://live.example/");
    const context = new MockContext([pageA, pageB]);
    const states: BrowserState[] = [];
    const frames: Buffer[] = [];
    const view = new BrowserView(
      REQUEST,
      context as unknown as BrowserContext,
      { state: (state) => states.push(state), frame: (bytes) => frames.push(bytes), close: () => {} },
      () => {},
      () => {},
    );
    await view.start(pageA as unknown as Page);
    const cdpA = context.sessionsByPage.get(pageA)![0]!;

    await vi.advanceTimersByTimeAsync(119);
    expect(frames).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames.map((frame) => frame.toString())).toEqual(["shot"]);
    expect(cdpA.calls.find((call) => call.method === "Page.captureScreenshot")?.params).toMatchObject({
      format: "jpeg",
      quality: 72,
      optimizeForSpeed: true,
    });

    // Switch to pageB and immediately deliver a screencast frame before 120ms.
    await view.input({ type: "input", target: states.at(-1)!.target, actions: [{ type: "select", id: states[0]!.tabs[1]!.id }] });
    const cdpB = context.sessionsByPage.get(pageB)![0]!;
    cdpB.emit("Page.screencastFrame", { sessionId: 1, data: Buffer.from("live-frame").toString("base64") });
    await vi.advanceTimersByTimeAsync(500);
    expect(cdpB.calls.some((call) => call.method === "Page.captureScreenshot")).toBe(false);
    expect(frames.map((frame) => frame.toString())).toEqual(["shot", "live-frame"]);
    view.dispose();
  });

  it("deterministically selects and streams newly created tabs before resolving", async () => {
    const pageA = new MockPage("https://login.example/");
    const context = new MockContext([pageA]);
    const states: BrowserState[] = [];
    const view = new BrowserView(
      REQUEST,
      context as unknown as BrowserContext,
      { state: (state) => states.push(state), frame: () => {}, close: () => {} },
      () => {},
      () => {},
    );
    await view.start(pageA as unknown as Page);
    const target = states[0]!.target;

    await view.input({
      type: "input",
      target,
      actions: [
        { type: "new" },
        // Stale target check: queued text after "new" must NOT execute on the new tab.
        { type: "text", text: "should-not-redirect" },
      ],
    });
    expect(context.pageList).toHaveLength(2);
    const created = context.pageList[1]!;
    expect(states.at(-1)!.tabs).toHaveLength(2);
    expect(states.at(-1)!.active).toBe(states.at(-1)!.tabs[1]!.id);
    expect(context.sessionsByPage.get(created)?.[0]?.calls.some((call) => call.method === "Page.startScreencast")).toBe(true);
    expect(created.keyboard.insertText).not.toHaveBeenCalled();
    view.dispose();
  });
});

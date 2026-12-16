import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { BrowserState } from "../../src/browserUse/view.js";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { BrowserUseRuntimeManager } from "../../src/browserUse/runtime.js";
import { savedBrowserHandoff } from "../../src/browserUse/handoff.js";
import { BrowserUseRuntimeError } from "../../src/browserUse/pageOperations.js";
import { BrowserUseHttpError } from "../../src/browserUse/client.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { deferred } from "../helpers/async.js";

const THREAD_ID = "123e4567-e89b-42d3-a456-426614174010";
const OTHER_THREAD_ID = "123e4567-e89b-42d3-a456-426614174020";

describe("BrowserUseRuntimeManager", () => {
  let database: AppDatabase | undefined;
  const managers: BrowserUseRuntimeManager[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
    await database?.destroy();
    database = undefined;
  });

  it("does not infer a browser handoff from a signed-out reply and tool history", () => {
    const page = { tab_id: crypto.randomUUID(), url: "https://example.com/" };
    const calls = ["browser_open", "browser_snapshot"].map(name => ({
      id: name, name, status: "succeeded", args: null, durationMs: 20,
      result: { text: JSON.stringify({ ...page, snapshot: '- link "Sign in"' }), format: "json", truncated: false },
    }));
    const message = { role: "assistant", kind: "text", text_plain: "I’m not signed in.",
      content_json: JSON.stringify({ toolActivity: { version: 1, calls } }) } as const;
    expect(savedBrowserHandoff(message)).toBeUndefined();
  });

  it("restarts a timed-out tab only on an owner click and retires the handoff on reply", async () => {
    vi.useFakeTimers();
    const { manager, api, repos } = await runtimeFixture();
    const thread = await repos.threads.create({ userId: 7, topicId: null, title: "Sign in" });
    const browser = manager.forThread(7, thread.id);
    const { tab_id } = await browser.open("https://example.com/login?state=secret");
    await expect(manager.forThread(7, OTHER_THREAD_ID).handoff(String(tab_id))).rejects.toMatchObject({ code: "tab_not_found" });
    const handoff = await browser.handoff(String(tab_id));
    const message = await repos.messages.insert({ threadId: thread.id, role: "assistant",
      textPlain: "Please sign in.", content: { browserHandoff: handoff } });
    const open = { type: "open", userId: 7, threadId: thread.id, messageId: message.id, width: 1000, height: 700 } as const;
    const stream = { state: vi.fn<(state: BrowserState) => void>(), frame: vi.fn(), close: vi.fn() };
    const { signal } = new AbortController();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await expect(manager.openView({ ...open, userId: 8 }, stream, signal)).rejects.toMatchObject({ code: "closed" });
    expect(api.createBrowser).toHaveBeenCalledTimes(1);
    await repos.messages.insert({ threadId: thread.id, role: "system", textPlain: "Compaction", content: {} });
    const control = await manager.openView(open, stream, signal);
    const state = stream.state.mock.calls[0][0];
    expect(state.url).toBe("https://example.com/login");
    expect(api.createBrowser).toHaveBeenCalledTimes(2);
    await expect(browser.listTabs()).resolves.toMatchObject({ tabs: [{ tab_id, url: "https://example.com/login" }] });
    await expect(manager.forThread(7, OTHER_THREAD_ID).closeSession()).rejects.toMatchObject({ code: "session_busy" });
    await repos.messages.insert({ threadId: thread.id, role: "user", textPlain: "Done", content: {} });
    await expect(manager.openView(open, stream, signal)).rejects.toMatchObject({ code: "closed" });
    await expect(control({ type: "input", target: state.target, actions: [{ type: "text", text: "late" }] }))
      .rejects.toMatchObject({ code: "closed" });
    expect(stream.close).toHaveBeenCalledOnce();
  });

  it("streams the owner's tabs across chats and drops old input on a tab switch", async () => {
    const { manager, repos } = await runtimeFixture();
    const thread = await repos.threads.create({ userId: 7, topicId: null, title: "Login" });
    const browser = manager.forThread(7, thread.id);
    const main = await browser.open("https://login.example/");
    await manager.forThread(7, OTHER_THREAD_ID).open("https://other.example/");
    const browserHandoff = await browser.handoff(String(main.tab_id));
    const message = await repos.messages.insert({ threadId: thread.id, role: "assistant",
      textPlain: "Sign in.", content: { browserHandoff } });
    const open = { type: "open", userId: 7, threadId: thread.id, messageId: message.id, width: 800, height: 600 } as const;
    const stream = { state: vi.fn<(state: BrowserState) => void>(), frame: vi.fn(), close: vi.fn() };
    const controller = new AbortController();
    const input = await manager.openView(open, stream, controller.signal);
    const first = stream.state.mock.calls[0][0];
    expect(first.tabs.map(tab => tab.label)).toEqual(["login.example", "other.example"]);
    await input({ type: "input", target: first.target, actions: [{ type: "select", id: first.tabs[1].id }] });
    expect(stream.state.mock.calls.at(-1)![0].url).toBe("https://other.example");
    await input({ type: "input", target: first.target, actions: [{ type: "navigate", url: "https://stale.example" }] });
    await expect(browser.listTabs()).resolves.toMatchObject({ tabs: [{ tab_id: main.tab_id }] });
    await expect(manager.forThread(7, OTHER_THREAD_ID).listTabs()).resolves.toMatchObject({ tabs: [{ url: "https://other.example/" }] });
    controller.abort();
    expect(stream.close).toHaveBeenCalledOnce();
    const reopened = await manager.openView(open, stream, new AbortController().signal);
    expect(stream.state.mock.calls.at(-1)![0].url).toBe("https://other.example");
    await manager.beginTurn(7, thread.id);
    await expect(reopened()).rejects.toMatchObject({ code: "closed" });
    expect(stream.close).toHaveBeenCalledTimes(2);
  });

  it("persists one profile across explicit close and a later session", async () => {
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);

    const opened = await browser.open("https://example.com");
    expect(opened).toMatchObject({ url: "https://example.com", session_remaining_seconds: expect.any(Number) });
    await expect(browser.closeSession()).resolves.toMatchObject({
      closed: true,
      tabs_closed: 1,
      profile_preserved: true,
    });
    await expect(browser.closeSession()).resolves.toEqual({
      closed: false,
      already_closed: true,
      profile_preserved: true,
    });

    await browser.open("https://example.org");
    expect(fixture.api.createProfile).toHaveBeenCalledTimes(1);
    expect(fixture.api.createBrowser).toHaveBeenCalledTimes(2);
    expect(fixture.api.createBrowser.mock.calls[0]![0].profileId)
      .toBe(fixture.api.createBrowser.mock.calls[1]![0].profileId);
    expect(fixture.api.createBrowser.mock.calls[0]![0]).toMatchObject({
      proxyCountryCode: null,
      enableRecording: false,
    });
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(1);
    expect(await fixture.repos.browserUseProfiles.get("test-browser", 7))
      .toMatchObject({ profile_id: PROFILE_ID, provider_user_key: expect.any(String) });
    const mapping = await fixture.repos.browserUseProfiles.get("test-browser", 7);
    expect(fixture.api.createProfile).toHaveBeenCalledWith({
      userId: mapping!.provider_user_key,
      name: expect.stringContaining(mapping!.provider_user_key.slice(0, 12)),
    }, undefined);
    expect(Object.keys(fixture.api.createProfile.mock.calls[0]![0])).toEqual(["userId", "name"]);
  });

  it("reclaims a billed session after a restart without touching another deployment", async () => {
    const { repos, manager, api } = await runtimeFixture();
    for (const id of ["test-browser", "other"]) {
      await repos.browserUseProfiles.ensure(id, 7);
      await repos.browserUseProfiles.setSession(id, 7, { id, timeoutAt: Date.now() + 60_000 });
    }
    await manager.recoverSessions();
    expect(api.stopBrowser).toHaveBeenCalledExactlyOnceWith("test-browser", expect.anything());
    expect(await repos.browserUseProfiles.sessions("test-browser")).toEqual([]);
  });

  it("waits for profile persistence when the initial storage snapshot is unavailable", async () => {
    const fixture = await runtimeFixture({}, true);
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com/login");

    await browser.closeSession();

    expect(fixture.api.getProfile.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps CDP connected until profile persistence is checked after a failed stop", async () => {
    const fixture = await runtimeFixture({}, true);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com/login");
    const connection = fixture.browsers[0]!;
    fixture.api.stopBrowser.mockRejectedValueOnce(new BrowserUseHttpError(403, "stop denied"));
    await expect(browser.closeSession()).rejects.toThrow();
    expect(connection.isConnected()).toBe(true);
    const readProfile = fixture.api.getProfile.getMockImplementation()!;
    const connectedAtCheck: boolean[] = [];
    fixture.api.getProfile.mockImplementationOnce(async () => {
      connectedAtCheck.push(connection.isConnected());
      return readProfile();
    });
    await browser.closeSession();
    expect(connectedAtCheck).toEqual([true]);
    expect(connection.isConnected()).toBe(false);
  });

  it("keeps CDP connected for the shutdown retry queued behind a failed stop", async () => {
    const fixture = await runtimeFixture({}, true);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com/login");
    const connection = fixture.browsers[0]!;
    const started = deferred<void>();
    const release = deferred<void>();
    const stop = fixture.api.stopBrowser.getMockImplementation()!;
    const connectedAtRetry: boolean[] = [];
    fixture.api.stopBrowser.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      throw new BrowserUseHttpError(403, "stop denied");
    }).mockImplementationOnce(async id => {
      connectedAtRetry.push(connection.isConnected());
      return stop(id);
    });
    const closing = expect(browser.closeSession()).rejects.toThrow();
    await started.promise;
    const shutdown = fixture.manager.dispose();
    release.resolve();
    await Promise.all([closing, shutdown]);
    expect(connectedAtRetry).toEqual([true]);
    expect(connection.isConnected()).toBe(false);
  });

  it("ignores a deadline from the previous session queued during rollover", async () => {
    vi.useFakeTimers();
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    const { tab_id } = await browser.open("https://example.com", 5);
    const gate = { started: deferred<void>(), release: deferred<void>() };
    fixture.browsers[0]!.context.pageList[0]!.nextGotoGate = gate;
    const navigating = browser.navigate(String(tab_id), "https://example.org");
    await gate.started.promise;
    const extending = browser.extendSession(20);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    gate.release.resolve();
    await Promise.all([navigating, extending]);

    expect(await browser.listTabs()).toMatchObject({ tabs: [{ tab_id, url: "https://example.org" }] });
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(1);
  });

  it("reports when an existing session cannot apply a longer open timeout", async () => {
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com/short", 5);

    await expect(browser.open("https://example.com/long", 20)).resolves.toMatchObject({
      requested_timeout_minutes: 20,
      timeout_request_applied: false,
      effective_session_timeout_minutes: 5,
      extension_required: true,
      extension_hint: expect.stringContaining("browser_extend_session"),
    });
    expect(fixture.api.createBrowser).toHaveBeenCalledTimes(1);
  });

  it("shares the user session while keeping tabs private to their threads", async () => {
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    await fixture.manager.forThread(7, THREAD_ID).open("https://example.com/a");
    await fixture.manager.beginTurn(7, OTHER_THREAD_ID);
    const other = fixture.manager.forThread(7, OTHER_THREAD_ID);
    await other.open("https://example.com/b");

    await expect(other.listTabs()).resolves.toMatchObject({
      tabs: [expect.objectContaining({ url: "https://example.com/b" })],
    });
    await expect(other.closeSession()).rejects.toSatisfy((error: BrowserUseRuntimeError) => {
      expect(error.code).toBe("session_busy");
      return true;
    });

    await fixture.manager.endTurn(7, THREAD_ID);
    const closed = await other.closeSession();
    expect(closed).toMatchObject({ closed: true, tabs_closed: 2 });
    expect(closed).not.toHaveProperty("urls");
    await expect(fixture.manager.forThread(7, THREAD_ID).listTabs()).resolves.toMatchObject({ tabs: [] });
  });

  it("rolls a session over with the same profile and stable tab id", async () => {
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    const opened = await browser.open("https://example.com/long");

    await expect(browser.extendSession(20)).resolves.toMatchObject({
      extended: true,
      timeout_minutes: 20,
      reopened_tabs: 1,
      warning: expect.stringContaining("unsaved forms"),
    });
    const listed = await browser.listTabs();
    expect(listed.tabs).toEqual([
      expect.objectContaining({ tab_id: opened.tab_id, url: "https://example.com/long" }),
    ]);
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(1);
    expect(fixture.api.createBrowser.mock.calls[1]![0]).toMatchObject({ timeout: 20, profileId: PROFILE_ID });
  });

  it("retries transient stop failures twice and redacts cleanup credentials", async () => {
    const fixture = await runtimeFixture();
    fixture.api.stopBrowser
      .mockRejectedValueOnce(new BrowserUseHttpError(503, "temporary"))
      .mockRejectedValueOnce(new BrowserUseHttpError(503, "temporary"));
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com");

    await expect(browser.closeSession()).resolves.toMatchObject({ closed: true });
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(3);

    await browser.open("https://example.org");
    fixture.api.stopBrowser.mockRejectedValue(
      new Error("test-key https://private.cdp.browser-use.test?token=visible"),
    );
    const error = await browser.closeSession().catch((failure: unknown) => failure);
    expect(String(error)).not.toContain("test-key");
    expect(String(error)).not.toContain("private.cdp");
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(6);
    // A failed provider stop must retain the session so it can be retried,
    // rather than quietly creating another billable browser.
    await expect(browser.open("https://example.net")).rejects.toThrow();
    expect(fixture.api.createBrowser).toHaveBeenCalledTimes(2);
    fixture.api.stopBrowser.mockImplementation(async (id) => stoppedBrowser(id));
    await expect(browser.closeSession()).resolves.toMatchObject({ closed: true });
  });

  it("requires provider stop acknowledgement before replacing a browser that failed during setup", async () => {
    const fixture = await runtimeFixture();
    fixture.api.createBrowser.mockResolvedValueOnce(activeBrowser("unconnected", 5, ""));
    fixture.api.stopBrowser.mockRejectedValue(new BrowserUseHttpError(403, "stop denied"));
    const browser = fixture.manager.forThread(7, THREAD_ID);

    await expect(browser.open("https://example.com")).rejects.toThrow("CDP URL");
    await expect(browser.open("https://example.org")).rejects.toThrow();
    expect(fixture.api.createBrowser).toHaveBeenCalledTimes(1);

    fixture.api.stopBrowser.mockImplementation(async (id) => stoppedBrowser(id));
    await expect(browser.open("https://example.org")).resolves.toMatchObject({ url: "https://example.org" });
    expect(fixture.api.stopBrowser).toHaveBeenLastCalledWith("unconnected", expect.any(AbortSignal));
    expect(fixture.api.createBrowser).toHaveBeenCalledTimes(2);
  });

  it("does not poison later no-proxy sessions when the provider reports proxy usage", async () => {
    const fixture = await runtimeFixture();
    fixture.api.stopBrowser.mockResolvedValueOnce({
      id: "123e4567-e89b-12d3-a456-426614174999",
      status: "stopped",
      timeoutAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      cdpUrl: null,
      proxyUsedMb: "0.01",
      proxyCost: "0.001",
    });
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com");

    await expect(browser.closeSession()).resolves.toMatchObject({ closed: true });
    await expect(browser.open("https://example.org")).resolves.toMatchObject({ url: "https://example.org" });
    expect(fixture.api.createBrowser).toHaveBeenCalledTimes(2);
  });

  it("retries an unacknowledged idle stop without a new browser request", async () => {
    vi.useFakeTimers();
    const fixture = await runtimeFixture({ BROWSER_USE_IDLE_TIMEOUT_MS: 300_000 });
    const stop = fixture.api.stopBrowser;
    for (let i = 0; i < 3; i++) stop.mockRejectedValueOnce(new BrowserUseHttpError(503, "try again"));
    await fixture.manager.beginTurn(7, THREAD_ID);
    await fixture.manager.forThread(7, THREAD_ID).open("https://example.com", 10);
    await fixture.manager.endTurn(7, THREAD_ID);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(stop).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stop).toHaveBeenCalledTimes(4);
    expect(stop.mock.calls[3]![0]).toBe(stop.mock.calls[0]![0]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(stop).toHaveBeenCalledTimes(4);
  });

  it("automatically stops an idle session after the configured five-minute fallback", async () => {
    vi.useFakeTimers();
    const fixture = await runtimeFixture({ BROWSER_USE_IDLE_TIMEOUT_MS: 300_000 });
    await fixture.manager.beginTurn(7, THREAD_ID);
    await fixture.manager.forThread(7, THREAD_ID).open("https://example.com", 10);
    await fixture.manager.endTurn(7, THREAD_ID);

    await vi.advanceTimersByTimeAsync(299_999);
    expect(fixture.api.stopBrowser).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(1);
  });

  async function interactiveBrowser(providerMinutes = 240) {
    vi.useFakeTimers();
    const fixture = await runtimeFixture({ WEB_ENABLED: true });
    const { api, manager, repos } = fixture;
    const thread = await repos.threads.create({ userId: 7, topicId: null, title: "Login" });
    const browser = manager.forThread(7, thread.id);
    api.createBrowser.mockResolvedValueOnce(activeBrowser(crypto.randomUUID(), providerMinutes));
    await manager.beginTurn(7, thread.id);
    const tabId = String((await browser.open("https://login.example/sign-in", 5)).tab_id);
    const browserHandoff = await browser.handoff(tabId);
    const message = await repos.messages.insert({ threadId: thread.id, role: "assistant",
      textPlain: "Sign in.", content: { browserHandoff } });
    await manager.endTurn(7, thread.id);
    const stream = { state: vi.fn<(state: BrowserState) => void>(), frame: vi.fn(), navigationFailed: vi.fn(), reconnecting: vi.fn(), close: vi.fn() };
    const input = await manager.openView({ type: "open", userId: 7, threadId: thread.id, messageId: message.id,
      width: 800, height: 600 }, stream, new AbortController().signal);
    const target = stream.state.mock.calls[0][0].target;
    return { ...fixture, stream, input, target, browser, tabId, thread, message };
  }

  it("stops a restarted browser if a reply arrived while the page was loading", async () => {
    const { manager, thread, message, repos, api } = await interactiveBrowser();
    await vi.advanceTimersByTimeAsync(300_000);
    vi.spyOn(FakePage.prototype, "goto").mockImplementationOnce(async () => {
      await repos.messages.insert({ threadId: thread.id, role: "user", textPlain: "Done", content: {} });
    });
    const stream = { state: vi.fn(), frame: vi.fn(), close: vi.fn() };
    await expect(manager.openView({ type: "open", userId: 7, threadId: thread.id, messageId: message.id,
      width: 800, height: 600 }, stream, new AbortController().signal)).rejects.toMatchObject({ code: "closed" });
    expect(stream.state).not.toHaveBeenCalled();
    expect(api.stopBrowser).toHaveBeenCalledTimes(2);
  });

  it("drops queued typing on tab creation and hides private fields when the assistant resumes", async () => {
    const { input, target, browsers, manager, thread, browser, tabId } = await interactiveBrowser();
    await input({ type: "input", target, actions: [
      { type: "text", text: "private" }, { type: "new" }, { type: "text", text: "stale" },
    ] });
    const [login, other] = browsers[0].context.pageList;
    expect(login.keyboard.insertText).toHaveBeenCalledExactlyOnceWith("private");
    expect(other.keyboard.insertText).not.toHaveBeenCalled();
    await manager.beginTurn(7, thread.id);
    expect((await browser.snapshot(tabId, 0, true)).snapshot).toBe("Visible prose");
    expect(login.lastScreenshotMask?.[0].selector).toMatch(/input:not.*textarea.*contenteditable/);
    expect((await browser.handoff(tabId)).thumbnail).toBeUndefined();
  });

  it("keeps login focused during another chat and reserves new user tabs for the handoff", async () => {
    const { manager, browser, stream, input, target, api } = await interactiveBrowser();
    const other = manager.forThread(7, OTHER_THREAD_ID);
    await manager.beginTurn(7, OTHER_THREAD_ID);
    await other.open("https://other.example/");
    expect(stream.state.mock.calls.at(-1)![0]).toMatchObject({ target, tabs: [{ label: "login.example" }, { label: "other.example" }] });
    await input({ type: "input", target, actions: [{ type: "new" }] });
    await input({ type: "input", target: stream.state.mock.calls.at(-1)![0].target,
      actions: [{ type: "navigate", url: "https://private.example/" }] });
    expect((await other.listTabs()).tabs).toHaveLength(1);
    expect((await browser.listTabs()).tabs).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(stream.close).toHaveBeenCalledOnce();
    expect(api.stopBrowser).not.toHaveBeenCalled();
    expect((await other.listTabs()).session_remaining_seconds).toBe(300);
  });

  it("reports failed navigation and rejects old typing after same-tab navigation", async () => {
    const { input, target, browsers, stream } = await interactiveBrowser();
    const page = browsers[0].context.pageList[0];
    vi.spyOn(page, "goto").mockRejectedValueOnce(new Error("failed"));
    const actions = [{ type: "navigate" as const, url: "https://another.example/" }];
    await input({ type: "input", target, actions });
    expect(stream.navigationFailed).toHaveBeenCalledOnce();
    expect(stream.close).not.toHaveBeenCalled();
    await input({ type: "input", target, actions: [...actions, { type: "text", text: "private" }] });
    expect(stream.state.mock.calls.at(-1)![0].target).not.toBe(target);
    expect(page.keyboard.insertText).not.toHaveBeenCalled();
  });

  it("streams only the active tab and reconnects a broken stream on return", async () => {
    const { input, target, stream, browsers } = await interactiveBrowser();
    const pages = browsers[0].context.pageList;
    const original = pages[0].cdp;
    await input({ type: "input", target, actions: [{ type: "new" }] });
    const current = stream.state.mock.calls.at(-1)![0];
    original.emit("Page.screencastFrame", { sessionId: 1, data: btoa("background") });
    pages[1].cdp.emit("Page.screencastFrame", { sessionId: 2, data: btoa("active") });
    expect(stream.frame).toHaveBeenCalledExactlyOnceWith(Buffer.from("active"));
    original.send.mockRejectedValueOnce(new Error("Connection closed"));
    await input({ type: "input", target: current.target, actions: [{ type: "select", id: current.tabs[0].id }] });
    expect(pages[0].cdp).not.toBe(original);
    pages[0].cdp.emit("Page.screencastFrame", { sessionId: 3, data: btoa("restored") });
    expect(stream.frame).toHaveBeenLastCalledWith(Buffer.from("restored"));
  });

  it("revokes control during a blocked navigation without waiting for the remaining batch", async () => {
    const { input, repos, thread, stream, browsers, target } = await interactiveBrowser();
    const page = browsers[0].context.pageList[0];
    const gate = page.nextGotoGate = { started: deferred<void>(), release: deferred<void>() };
    const navigate = vi.spyOn(page, "goto");
    const action = { type: "navigate" as const, url: "https://example.org/" };
    const batch = input({ type: "input", target, actions: [action, action] });
    await gate.started.promise;
    await repos.threads.archive(thread.id);
    await expect(input()).rejects.toMatchObject({ code: "closed" });
    expect(stream.close).toHaveBeenCalledOnce();
    gate.release.resolve();
    await batch;
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("keeps the same active login past the AI timeout and stops five minutes after the last real interaction", async () => {
    const { api, input, target, stream } = await interactiveBrowser();
    expect(api.createBrowser.mock.calls[0][0].timeout).toBe(240);
    for (let count = 0; count < 3; count++) {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await input({ type: "input", target, actions: [{ type: "click", x: 0.5, y: 0.5 }] });
    }
    await vi.advanceTimersByTimeAsync(290_000);
    await input();
    await input({ type: "input", target, actions: [{ type: "resize", width: 900, height: 700 }] });
    await input({ type: "input", target: crypto.randomUUID(), actions: [{ type: "click", x: 0, y: 0 }] });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(api.createBrowser).toHaveBeenCalledOnce();
    expect(api.stopBrowser).not.toHaveBeenCalled();
    expect(stream.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stream.close).toHaveBeenCalledOnce();
    expect(api.stopBrowser).toHaveBeenCalledOnce();
  });

  it("returns to the AI task duration when the owner resumes the chat", async () => {
    const { manager, api, thread, stream, browser } = await interactiveBrowser();
    await vi.advanceTimersByTimeAsync(200_000);
    await manager.beginTurn(7, thread.id);
    expect(stream.close).toHaveBeenCalledOnce();
    expect((await browser.listTabs()).session_remaining_seconds).toBe(300);
    await vi.advanceTimersByTimeAsync(285_000);
    expect(api.stopBrowser).toHaveBeenCalledOnce();
  });

  it("ignores an idle timer queued while a user action is in progress", async () => {
    const { input, target, browsers, stream } = await interactiveBrowser();
    const gate = { started: deferred<void>(), release: deferred<void>() };
    browsers[0].context.pageList[0].nextGotoGate = gate;
    await vi.advanceTimersByTimeAsync(299_000);
    const request = input({ type: "input", target, actions: [{ type: "navigate", url: "https://login.example/next" }] });
    await gate.started.promise;
    await vi.advanceTimersByTimeAsync(2_000);
    gate.release.resolve();
    await request;
    await input();
    await vi.advanceTimersByTimeAsync(299_999);
    expect(stream.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stream.close).toHaveBeenCalledOnce();
  });

  it("offers a retry if provider rollover cannot load the active site", async () => {
    const { stream, browser } = await interactiveBrowser(5);
    vi.spyOn(FakePage.prototype, "goto").mockRejectedValueOnce(new Error("failed"));
    await vi.advanceTimersByTimeAsync(285_000);
    expect(stream.close).toHaveBeenCalledWith("restore");
    expect((await browser.listTabs()).tabs).toEqual([]);
  });

  it("renews a provider-limited browser on the same stream without renewing its idle clock or replaying input", async () => {
    const { api, input, target, stream, browser, tabId } = await interactiveBrowser(7);
    await vi.advanceTimersByTimeAsync(240_000);
    await input({ type: "input", target, actions: [{ type: "navigate", url: "https://login.example/next?token=unused#secret" }] });
    await vi.advanceTimersByTimeAsync(165_000);
    await input();
    expect(stream.reconnecting).toHaveBeenCalledOnce();
    expect(stream.close).not.toHaveBeenCalled();
    expect(api.createBrowser).toHaveBeenCalledTimes(2);
    expect(api.createBrowser.mock.calls[1][0]).toMatchObject({ profileId: PROFILE_ID, timeout: 240 });
    const renewed = stream.state.mock.calls.at(-1)![0];
    expect(renewed.target).not.toBe(target);
    expect(renewed.url).toBe("https://login.example/next");
    await input({ type: "input", target, actions: [{ type: "navigate", url: "https://stale.example/" }] });
    await expect(browser.listTabs()).resolves.toMatchObject({ tabs: [{ tab_id: tabId, url: "https://login.example/next" }] });
    await vi.advanceTimersByTimeAsync(134_999);
    expect(stream.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stream.close).toHaveBeenCalledOnce();
    expect(api.stopBrowser).toHaveBeenCalledTimes(2);
  });

  it("returns the semantic snapshot when its optional PNG is too large", async () => {
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    const opened = await browser.open("https://example.com/graphics");
    fixture.browsers[0]!.context.pageList[0]!.screenshotBytes = Buffer.alloc(20 * 1024 * 1024 + 1);

    const snapshot = await browser.snapshot(String(opened.tab_id), 0, true);

    expect(snapshot).toMatchObject({ snapshot: "Page content", url: "https://example.com/graphics" });
    expect(snapshot).not.toHaveProperty("screenshot_base64");
    expect(snapshot).not.toHaveProperty("screenshot_media_type");
    expect(snapshot).not.toHaveProperty("screenshot_size");
  });

  it("releases a queued browser lock when the queued action is cancelled", async () => {
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    const opened = await browser.open("https://example.com/start");
    const page = fixture.browsers[0]!.context.pageList[0]!;
    const started = deferred<void>();
    const release = deferred<void>();
    page.nextGotoGate = { started, release };
    const active = browser.navigate(String(opened.tab_id), "https://example.com/blocked");
    await started.promise;

    const controller = new AbortController();
    const cancelled = browser.snapshot(String(opened.tab_id), 0, false, controller.signal);
    controller.abort(new Error("stopped"));
    const later = browser.listTabs();
    release.resolve();

    await expect(active).resolves.toMatchObject({ url: "https://example.com/blocked" });
    await expect(cancelled).rejects.toThrow("stopped");
    await expect(later).resolves.toMatchObject({ tabs: [expect.any(Object)] });
  });

  it("drains active work and rejects queued and new browser operations during shutdown", async () => {
    const fixture = await runtimeFixture();
    const browser = fixture.manager.forThread(7, THREAD_ID);
    const opened = await browser.open("https://example.com");
    const gate = { started: deferred<void>(), release: deferred<void>() };
    fixture.browsers[0]!.context.pageList[0]!.nextGotoGate = gate;
    const active = browser.navigate(String(opened.tab_id), "https://example.org");
    await gate.started.promise;
    const queued = expect(browser.open("https://example.net")).rejects.toMatchObject({ code: "browser_runtime_stopped" });
    const stopping = fixture.manager.dispose();
    expect(fixture.manager.dispose()).toBe(stopping);
    await expect(browser.listTabs()).rejects.toMatchObject({ code: "browser_runtime_stopped" });
    await expect(fixture.manager.beginTurn(8, THREAD_ID)).rejects.toMatchObject({ code: "browser_runtime_stopped" });
    expect(fixture.api.stopBrowser).not.toHaveBeenCalled();
    gate.release.resolve();
    await Promise.all([active, queued, stopping]);
    await expect(browser.open("https://example.net")).rejects.toMatchObject({ code: "browser_runtime_stopped" });
    expect(fixture.api.createBrowser).toHaveBeenCalledTimes(1);
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(1);
  });

  it("retries an unacknowledged provider stop on a later disposal", async () => {
    const fixture = await runtimeFixture();
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com");
    fixture.api.stopBrowser.mockRejectedValueOnce(new BrowserUseHttpError(403, "stop denied"));
    await fixture.manager.dispose();
    await fixture.manager.dispose();
    await fixture.manager.dispose();
    expect(fixture.api.stopBrowser).toHaveBeenCalledTimes(2);
    expect(fixture.api.stopBrowser.mock.calls[0]![0]).toBe(fixture.api.stopBrowser.mock.calls[1]![0]);
  });

  it("retains user state while a browser operation is queued behind endTurn", async () => {
    const fixture = await runtimeFixture();
    await fixture.manager.beginTurn(7, THREAD_ID);
    const browser = fixture.manager.forThread(7, THREAD_ID);
    await browser.open("https://example.com/first");
    const stopStarted = deferred<void>();
    const releaseStop = deferred<void>();
    fixture.api.stopBrowser.mockImplementationOnce(async (id: string) => {
      stopStarted.resolve();
      await releaseStop.promise;
      return stoppedBrowser(id);
    });
    const createStarted = deferred<void>();
    const releaseCreate = deferred<void>();
    fixture.api.createBrowser.mockImplementationOnce(async (input: { timeout: number }) => {
      createStarted.resolve();
      await releaseCreate.promise;
      return activeBrowser("123e4567-e89b-12d3-a456-426614174777", input.timeout);
    });

    const closing = browser.closeSession();
    await stopStarted.promise;
    const ending = fixture.manager.endTurn(7, THREAD_ID);
    const reopening = browser.open("https://example.com/second");
    releaseStop.resolve();
    await createStarted.promise;
    await ending;
    releaseCreate.resolve();

    await expect(closing).resolves.toMatchObject({ closed: true });
    await expect(reopening).resolves.toMatchObject({ url: "https://example.com/second" });
    await expect(fixture.manager.forThread(7, THREAD_ID).listTabs()).resolves.toMatchObject({
      tabs: [expect.objectContaining({ url: "https://example.com/second" })],
    });
  });

  describe("download ownership", () => {
    type File = { path: string; size: number; lastModified: string; url?: string };
    async function twoTabs() {
      const fixture = await runtimeFixture();
      await fixture.manager.beginTurn(7, THREAD_ID);
      await fixture.manager.beginTurn(7, OTHER_THREAD_ID);
      const first = fixture.manager.forThread(7, THREAD_ID);
      const second = fixture.manager.forThread(7, OTHER_THREAD_ID);
      const a = await first.open("https://example.com/a") as { tab_id: string };
      const b = await second.open("https://example.com/b") as { tab_id: string };
      const pages = fixture.browsers[0]!.context.pageList as unknown as FakePage[];
      const page = (url: string) => pages.find(item => item.currentUrl === url)!;
      let files: File[] = [];
      fixture.api.listDownloads.mockImplementation(async (_id: string, input?: { includeUrls?: boolean; cursor?: string }) => {
        const pageSize = 2, start = Number(input?.cursor ?? 0);
        const slice = files.slice(start, start + pageSize).map(file => input?.includeUrls ? { ...file, url: `https://files.example/${file.path}?sig=${file.size}` } : { ...file, url: undefined });
        const more = start + pageSize < files.length;
        return { files: slice, hasMore: more, nextCursor: more ? String(start + pageSize) : null };
      });
      const now = new Date().toISOString();
      const setFiles = (next: Array<[string, number]>) => { files = next.map(([path, size]) => ({ path, size, lastModified: now })); };
      return { fixture, first, second, a: a.tab_id, b: b.tab_id, pageA: page("https://example.com/a"), pageB: page("https://example.com/b"), setFiles };
    }

    it("refuses a filename that two threads' tabs downloaded instead of guessing", async () => {
      const { first, second, a, b, pageA, pageB, setFiles } = await twoTabs();
      pageA.emitDownload("report.pdf");
      pageB.emitDownload("report.pdf");
      setFiles([["report.pdf", 10], ["unrelated.txt", 20]]);
      for (const [browser, tab] of [[first, a], [second, b]] as const) {
        const listed = await browser.listDownloads(tab);
        expect(listed.downloads).toEqual([]);
        expect(listed.ambiguous_downloads).toEqual([expect.objectContaining({ filename: "report.pdf" })]);
        await expect(browser.resolveDownload(tab, 0)).rejects.toSatisfy((error: BrowserUseRuntimeError) => error.code === "stale_download");
      }
    });

    it("lists one tab's own downloads, including a repeated name, with indexes stable across relisting and pages", async () => {
      const { first, second, a, b, pageA, pageB, setFiles } = await twoTabs();
      pageA.emitDownload("data.csv");
      pageA.emitDownload("data.csv");
      pageA.emitDownload("chart.png");
      pageB.emitDownload("other.zip");
      // Two listing pages; the provider keeps one object per path.
      setFiles([["other.zip", 5], ["data.csv", 1], ["chart.png", 2]]);
      const listed = await first.listDownloads(a);
      expect(listed.downloads).toEqual([
        expect.objectContaining({ download_index: 0, filename: "data.csv", size: 1 }),
        expect.objectContaining({ download_index: 1, filename: "chart.png", size: 2 }),
      ]);
      expect(listed.ambiguous_downloads).toBeUndefined();
      await expect(second.listDownloads(b)).resolves.toMatchObject({ downloads: [expect.objectContaining({ filename: "other.zip", size: 5 })] });
      // Provider order changes between listings; selected indexes keep their files.
      setFiles([["chart.png", 2], ["other.zip", 5], ["data.csv", 1]]);
      await expect(first.resolveDownload(a, 1)).resolves.toEqual({ url: "https://files.example/chart.png?sig=2", filename: "chart.png" });
      await expect(first.listDownloads(a)).resolves.toMatchObject({ downloads: [
        expect.objectContaining({ download_index: 0, filename: "data.csv" }),
        expect.objectContaining({ download_index: 1, filename: "chart.png" }),
      ] });
      await expect(second.resolveDownload(b, 0)).resolves.toEqual({ url: "https://files.example/other.zip?sig=5", filename: "other.zip" });
    });

    it("refuses a selected download that becomes ambiguous after a late completion or a closed tab", async () => {
      const { fixture, first, second, a, b, pageA, pageB, setFiles } = await twoTabs();
      pageA.emitDownload("invoice.pdf");
      setFiles([["invoice.pdf", 7]]);
      await expect(first.listDownloads(a)).resolves.toMatchObject({ downloads: [expect.objectContaining({ filename: "invoice.pdf" })] });
      // Another thread's tab starts a download with the same name before this one is sent.
      pageB.emitDownload("invoice.pdf");
      await expect(first.resolveDownload(a, 0)).rejects.toSatisfy((error: BrowserUseRuntimeError) => error.code === "ambiguous_download");
      setFiles([["invoice.pdf", 7], ["invoice.pdf", 8]]);
      await expect(second.listDownloads(b)).resolves.toMatchObject({ downloads: [] });
      // Closing the other tab does not make its earlier download ours.
      await second.closeTab(b);
      await expect(first.listDownloads(a)).resolves.toMatchObject({ downloads: [], ambiguous_downloads: [expect.objectContaining({ filename: "invoice.pdf" })] });
      expect(fixture.api.listDownloads).toHaveBeenCalled();
    });

    it("reports a selected download removed from the provider listing as unavailable", async () => {
      const { first, a, pageA, setFiles } = await twoTabs();
      pageA.emitDownload("photo.png");
      setFiles([["photo.png", 3]]);
      await first.listDownloads(a);
      setFiles([]);
      await expect(first.resolveDownload(a, 0)).rejects.toSatisfy((error: BrowserUseRuntimeError) => error.code === "download_unavailable");
    });

    it("reports an expired URL for an owned download", async () => {
      const { fixture, first, a, pageA, setFiles } = await twoTabs();
      pageA.emitDownload("photo.png");
      setFiles([["photo.png", 3]]);
      await first.listDownloads(a);
      fixture.api.listDownloads.mockResolvedValueOnce({ files: [{ path: "photo.png", size: 3, lastModified: new Date().toISOString() }], hasMore: false });
      await expect(first.resolveDownload(a, 0)).rejects.toSatisfy((error: BrowserUseRuntimeError) => error.code === "download_unavailable");
    });
  });

  async function runtimeFixture(
    overrides: Parameters<typeof loadTestConfig>[0] = {},
    storageStateUnavailable = false,
  ) {
    database = createDatabase(loadTestConfig({ DB_URL: "sqlite::memory:" }));
    await database.initialize();
    const repos = createRepos(database.db, database.search);
    await repos.users.ensure({ tgId: 7, firstName: "Browser", lang: "en" });
    const api = fakeApi();
    const browsers: FakeBrowser[] = [];
    const manager = new BrowserUseRuntimeManager({
      config: loadTestConfig({
        BROWSER_USE_API_KEY: "test-key",
        BROWSER_USE_DEPLOYMENT_ID: "test-browser",
        ...overrides,
      }),
      repos,
      api,
      connect: async () => {
        const browser = new FakeBrowser();
        browser.context.storageStateUnavailable = storageStateUnavailable;
        browsers.push(browser);
        return browser as unknown as Browser;
      },
    });
    managers.push(manager);
    return { manager, api, repos, browsers };
  }
});

const PROFILE_ID = "123e4567-e89b-12d3-a456-426614174001";

function fakeApi() {
  let session = 0;
  let profileRevision = 0;
  return {
    listProfiles: vi.fn(async () => []),
    createProfile: vi.fn(async ({ name, userId }: { name: string; userId: string }) => ({
      id: PROFILE_ID,
      name,
      userId,
    })),
    getProfile: vi.fn(async () => ({ id: PROFILE_ID, updatedAt: `2026-08-02T00:00:0${profileRevision}.000Z` })),
    createBrowser: vi.fn(async (input: { timeout: number; profileId: string }) => {
      session += 1;
      return activeBrowser(
        `123e4567-e89b-12d3-a456-${String(session).padStart(12, "0")}`,
        input.timeout,
        `https://session-${session}.cdp.browser-use.test`,
      );
    }),
    stopBrowser: vi.fn(async (id: string) => {
      profileRevision += 1;
      return stoppedBrowser(id);
    }),
    listDownloads: vi.fn(async (_sessionId: string, _input?: { includeUrls?: boolean; cursor?: string; limit?: number }): Promise<{
      files: Array<{ path: string; size: number; lastModified: string; url?: string }>; hasMore: boolean; nextCursor?: string | null;
    }> => ({ files: [], hasMore: false })),
  };
}

function activeBrowser(id: string, timeout: number, cdpUrl = "https://session.cdp.browser-use.test") {
  return {
    id,
    status: "active" as const,
    timeoutAt: new Date(Date.now() + timeout * 60_000).toISOString(),
    startedAt: new Date().toISOString(),
    cdpUrl,
  };
}

function stoppedBrowser(id: string) {
  return {
    id,
    status: "stopped" as const,
    timeoutAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    cdpUrl: null,
    proxyUsedMb: "0",
    proxyCost: "0",
  };
}

class FakeBrowser {
  connected = true;
  readonly context = new FakeContext();
  readonly allContexts = [this.context];
  nextOfficeEvaluateGate?: {
    started: ReturnType<typeof deferred<void>>;
    release: ReturnType<typeof deferred<void>>;
  };

  contexts(): BrowserContext[] {
    return this.allContexts as unknown as BrowserContext[];
  }

  isConnected(): boolean {
    return this.connected;
  }

  async close(): Promise<void> {
    this.connected = false;
    await Promise.all(this.allContexts.map((context) => context.close()));
  }

  async newContext(): Promise<BrowserContext> {
    const context = new FakeContext();
    context.nextNewPageEvaluateGate = this.nextOfficeEvaluateGate;
    this.nextOfficeEvaluateGate = undefined;
    this.allContexts.push(context);
    return context as unknown as BrowserContext;
  }
}

class FakeContext extends EventEmitter {
  async newCDPSession(page: FakePage) {
    page.cdp = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({ data: "dGVzdA==" })), detach: async () => {} });
    return page.cdp;
  }

  readonly pageList = [new FakePage()];
  closed = false;
  storageStateUnavailable = false;
  nextNewPageEvaluateGate?: {
    started: ReturnType<typeof deferred<void>>;
    release: ReturnType<typeof deferred<void>>;
  };

  pages(): Page[] {
    return this.pageList as unknown as Page[];
  }

  async newPage(): Promise<Page> {
    const page = new FakePage();
    page.nextEvaluateGate = this.nextNewPageEvaluateGate;
    this.nextNewPageEvaluateGate = undefined;
    this.pageList.push(page);
    this.emit("page", page);
    return page as unknown as Page;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.pageList.map((page) => page.close()));
  }

  async storageState(): Promise<{ cookies: []; origins: [] }> {
    if (this.storageStateUnavailable) throw new Error("storage state unavailable");
    return { cookies: [], origins: [] };
  }
}

class FakePage extends EventEmitter {
  cdp!: EventEmitter & { send: ReturnType<typeof vi.fn> };
  readonly mouse = { click: vi.fn(async () => {}) };
  readonly keyboard = { insertText: vi.fn(async () => {}) };
  currentUrl = "about:blank";
  closed = false;
  scroll = { x: 0, y: 0 };
  screenshotBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  lastInjectedHtml?: string;
  lastLocatorSelector?: string;
  locatorScreenshotCount = 0;
  nextGotoGate?: {
    started: ReturnType<typeof deferred<void>>;
    release: ReturnType<typeof deferred<void>>;
  };
  nextEvaluateGate?: {
    started: ReturnType<typeof deferred<void>>;
    release: ReturnType<typeof deferred<void>>;
  };

  currentViewport: { width: number; height: number } | null = null;

  async setViewportSize(size: { width: number; height: number }): Promise<void> {
    this.currentViewport = { ...size };
  }
  async bringToFront(): Promise<void> {}
  viewportSize() { return this.currentViewport; }
  mainFrame() { return this; }
  page() { return this; }

  url(): string {
    return this.currentUrl;
  }

  async goto(url: string): Promise<void> {
    const gate = this.nextGotoGate;
    this.nextGotoGate = undefined;
    gate?.started.resolve();
    await gate?.release.promise;
    this.currentUrl = url;
    this.emit("framenavigated", this);
  }

  async waitForLoadState(): Promise<void> {}

  async setContent(): Promise<void> {}

  async waitForTimeout(): Promise<void> {}

  lastScreenshotMask?: Array<{ selector: string }>;

  async screenshot(options?: { mask?: Array<{ selector: string }> }): Promise<Buffer> {
    this.lastScreenshotMask = options?.mask;
    return this.screenshotBytes;
  }

  frames() { return [this]; }

  locator(selector: string) {
    this.lastLocatorSelector = selector;
    const locator = {
      selector,
      first: () => locator,
      count: async () => (selector.includes("password") ? 0 : 1),
      screenshot: async () => {
        this.locatorScreenshotCount += 1;
        return this.screenshotBytes;
      },
      ariaSnapshot: async () => "Page content",
    };
    return locator;
  }

  async title(): Promise<string> {
    return `Title ${this.currentUrl}`;
  }

  emitDownload(filename: string): void {
    this.emit("download", { suggestedFilename: () => filename });
  }

  isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.emit("close");
  }

  async evaluate<T, Arg = unknown>(expression: string | ((arg: Arg) => T), arg?: Arg): Promise<T> {
    if (typeof expression === "function") {
      const gate = this.nextEvaluateGate;
      this.nextEvaluateGate = undefined;
      gate?.started.resolve();
      await gate?.release.promise;
      if (typeof arg === "string") this.lastInjectedHtml = arg;
      return undefined as T;
    }
    if (expression.includes("createTreeWalker")) return "Visible prose" as T;
    if (expression.includes("window.scrollX")) return this.scroll as T;
    if (expression.includes("data-ai-tg-browser-ref")) return [] as T;
    const match = expression.match(/window\.scrollTo\(([-\d]+), ([-\d]+)\)/);
    if (match) this.scroll = { x: Number(match[1]), y: Number(match[2]) };
    return [] as T;
  }

  async opener(): Promise<Page | null> {
    return null;
  }
}

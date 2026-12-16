import { fixtureUuid } from "./uuid.js";
import { testOutgoingFiles } from "../helpers/outgoingFiles.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserUseRuntimeError } from "../../src/browserUse/pageOperations.js";
import { loadTestConfig } from "../../src/config.js";
import { testTools } from "../helpers/codexTools.js";

const browserDownload = vi.hoisted(() => ({ download: vi.fn() }));

vi.mock("../../src/browserUse/download.js", () => ({
  downloadPublicBrowserFile: browserDownload.download,
}));

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);

const BROWSER_TOOLS = [
  "browser_open",
  "browser_list_tabs",
  "browser_navigate",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_press",
  "browser_scroll",
  "browser_screenshot",
  "browser_list_downloads",
  "browser_send_file",
  "browser_close_tab",
  "browser_extend_session",
  "browser_close_session",
] as const;

describe("Browser Use Codex tools", () => {
  afterEach(() => browserDownload.download.mockReset());

  it("registers only when configured and makes every browser tool sequential", () => {
    const disabled = testTools(bridge(loadTestConfig()));
    expect(disabled.some((tool) => tool.name.startsWith("browser_"))).toBe(false);
    expect(disabled.some((tool) => tool.name === "render_office_preview")).toBe(true);
    expect(disabled.find((tool) => tool.name === "inspect_workspace_images")).toBeUndefined();

    const enabled = testTools(bridge(browserConfig(), fakeBrowserRuntime()));
    expect(BROWSER_TOOLS.every((name) => enabled.find((tool) => tool.name === name)?.namespace === "browser_use"))
      .toBe(true);
    expect(enabled.find((tool) => tool.name === "render_office_preview")?.namespace).toBe("office");
  });

  it("requires the website, rejects CAPTCHA requests and keeps handoff metadata private", async () => {
    const runtime = fakeBrowserRuntime();
    const draft = { text: "" };
    const name = "browser_request_user_action";
    expect(testTools(bridge(browserConfig(), runtime)).some(tool => tool.name === name)).toBe(false);
    const config = { ...browserConfig(), WEB_ENABLED: true, WEB_PUBLIC_URL: "https://chat.example" };
    const tools = testTools(bridge(config, runtime, { responseDraft: draft }));
    const action = tools.find(tool => tool.name === name)!;
    const tab_id = fixtureUuid(7);
    const message = "Sign in here, then reply when done.";
    expect((await action.execute("blocked", { tab_id, message: "Solve this CAPTCHA." })).isError).toBe(true);
    expect(runtime.handoff).not.toHaveBeenCalled();
    const handoff = { tabId: tab_id, url: "https://login.example/private", thumbnail: "sensitive" };
    runtime.handoff.mockResolvedValue(handoff);
    const submitted = await action.execute("handoff", { tab_id, message });
    expect(submitted.details).toMatchObject({ awaiting_user: true });
    expect(JSON.stringify(submitted)).not.toMatch(/sensitive|login.example/);
    expect(draft).toEqual({ text: message, browserHandoff: handoff });
    const close = tools.find(tool => tool.name === "browser_close_session")!;
    expect((await close.execute("close", {})).isError).toBe(true);
    expect(runtime.closeSession).not.toHaveBeenCalled();

    const legacy = { text: "" };
    const prepare = testTools(bridge(config, runtime, { responseDraft: legacy })).find(tool => tool.name === "prepare_response")!;
    expect((await prepare.execute("legacy", { text: `[[browser:${tab_id}]] ${message}` })).isError).toBe(false);
    expect(legacy).toEqual(draft);
  });

  it("reminds the model about a visible Log In control and stages the sign-in preview", async () => {
    const runtime = fakeBrowserRuntime();
    const draft = { text: "" };
    const config = { ...browserConfig(), WEB_ENABLED: true, WEB_PUBLIC_URL: "https://chat.example" };
    const tools = testTools(bridge(config, runtime, { responseDraft: draft }));
    const tab_id = fixtureUuid(7);
    const site = "https://makerworld.com/en";
    const snapshot = { url: site, tab_id, snapshot: '- navigation:\n  - button "Log In"' };
    runtime.snapshot.mockResolvedValue(snapshot);
    const read = tools.find(tool => tool.name === "browser_snapshot")!;
    const result = await read.execute("read", { tab_id });
    expect(JSON.stringify(result.content)).toContain("browser_request_user_action");
    expect(result.details).toEqual(snapshot);
    const offline = testTools(bridge(browserConfig(), runtime)).find(tool => tool.name === "browser_snapshot")!;
    expect(JSON.stringify((await offline.execute("read", { tab_id })).content)).not.toContain("browser_request_user_action");
    const message = "Sign in to MakerWorld here, then tap Done to retrieve your favorites.";
    runtime.handoff.mockResolvedValue({ tabId: tab_id, url: site });
    const handoff = tools.find(tool => tool.name === "browser_request_user_action")!;
    await handoff.execute("user", { tab_id, message, purpose: "sign_in" });
    expect(draft).toEqual({ text: message, browserHandoff: { url: site, tabId: tab_id, signIn: true } });
  });

  it("closes the whole session through the model-facing tool", async () => {
    const browserRuntime = fakeBrowserRuntime();
    const close = testTools(bridge(browserConfig(), browserRuntime))
      .find((tool) => tool.name === "browser_close_session")!;

    const result = await close.execute("close", {}, undefined);

    expect(browserRuntime.closeSession).toHaveBeenCalledTimes(1);
    expect(result.details).toEqual({ closed: true, tabs_closed: 3, profile_preserved: true });
  });

  it("returns session_busy without retrying when another thread is active", async () => {
    const browserRuntime = fakeBrowserRuntime();
    browserRuntime.closeSession.mockRejectedValueOnce(
      new BrowserUseRuntimeError("session_busy", "Another thread is actively using this user's browser session."),
    );
    const close = testTools(bridge(browserConfig(), browserRuntime))
      .find((tool) => tool.name === "browser_close_session")!;

    const result = await close.execute("close", {}, undefined);

    expect(result.details).toEqual({
      error: "session_busy",
      message: "Another thread is actively using this user's browser session.",
    });
    expect(browserRuntime.closeSession).toHaveBeenCalledTimes(1);
  });

  it("redacts provider credentials and browser connection URLs from cleanup errors", async () => {
    const browserRuntime = fakeBrowserRuntime();
    browserRuntime.closeSession.mockRejectedValueOnce(
      new Error("secret https://private.cdp.browser-use.test?token=visible"),
    );
    const close = testTools(bridge(browserConfig(), browserRuntime))
      .find((tool) => tool.name === "browser_close_session")!;

    const result = await close.execute("close", {}, undefined);
    const serialized = JSON.stringify(result.details);

    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("private.cdp");
    expect(serialized).toContain("redacted");
  });

  it("propagates cancellation instead of returning a browser tool error", async () => {
    const browserRuntime = fakeBrowserRuntime();
    const reason = new DOMException("cancelled by user", "AbortError");
    browserRuntime.closeSession.mockImplementationOnce(async (signal?: AbortSignal) => {
      await new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      return { closed: true, tabs_closed: 0, profile_preserved: true };
    });
    const close = testTools(bridge(browserConfig(), browserRuntime))
      .find((tool) => tool.name === "browser_close_session")!;
    const controller = new AbortController();
    const pending = close.execute("close", {}, controller.signal);

    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it("attaches browser screenshots directly without a Modal runtime", async () => {
    const browserRuntime = fakeBrowserRuntime();
    browserRuntime.screenshot.mockResolvedValue({
      bytes: PNG,
      mediaType: "image/png",
      viewport: { width: 1920, height: 1080 },
      session_remaining_seconds: 245,
    });
    const createdFiles: unknown[] = [];
    const stored = {
      id: fixtureUuid(71),
      type: "image",
      name: "browser-screenshot.png",
      mime_type: "image/png",
      size: PNG.length,
      is_inline: 1,
    };
    const tools = testTools(bridge(browserConfig(), browserRuntime, {
      createdFiles,
      repos: {
        files: {
          insertFile: vi.fn(async (value: Record<string, unknown>) => ({ ...stored, ...value, id: stored.id })),
          get: vi.fn(async () => stored),
          rememberSource: vi.fn(async () => undefined),
          updateContentHash: vi.fn(async () => undefined),
          deleteFileIfUnattached: vi.fn(async () => true),
          deleteFile: vi.fn(async () => []),
        },
      },
    }));
    const screenshot = tools.find((tool) => tool.name === "browser_screenshot")!;

    const result = await screenshot.execute(
      "screenshot",
      { tab_id: "tab-1", full_page: false, delivery: "photo", caption: "Page" },
      undefined);

    expect(result.details).toMatchObject({
      attached: true,
      file_id: fixtureUuid(71),
      full_page: false,
      delivery: "photo",
      viewport: { width: 1920, height: 1080 },
      session_remaining_seconds: 245,
    });
    expect(result.details).not.toHaveProperty("screenshot_base64");
    expect(createdFiles[0]).toMatchObject({ data: PNG, delivery: "photo", caption: "Page" });
  });

  it("attaches Browser Use downloads directly and reports session time", async () => {
    const browserRuntime = fakeBrowserRuntime();
    browserRuntime.sessionRemaining.mockResolvedValue(230);
    browserRuntime.resolveDownload.mockResolvedValue({
      url: "https://93.184.216.34/report.zip",
      filename: "report.zip",
    });
    browserDownload.download.mockResolvedValue({
      bytes: Buffer.from("zip-data"),
      mimeType: "application/zip",
      finalUrl: "https://93.184.216.34/report.zip",
    });
    const createdFiles: unknown[] = [];
    const tools = testTools(bridge(browserConfig(), browserRuntime, {
      createdFiles,
      repos: {
        files: {
          insertFile: vi.fn(async (value: Record<string, unknown>) => ({
            ...value,
            id: fixtureUuid(72),
            mime_type: value.mimeType,
            is_inline: 0,
          })),
          get: vi.fn(async () => ({ id: fixtureUuid(72), type: "other", name: "report.zip", mime_type: "application/zip",
            size: 8, content_sha256: null, is_inline: 0, summary: null, outline_json: null, extraction_status: "source_only" })),
          rememberSource: vi.fn(async () => undefined),
          updateContentHash: vi.fn(async () => undefined),
          deleteFileIfUnattached: vi.fn(async () => true),
          deleteFile: vi.fn(async () => []),
        },
      },
    }));
    const sendFile = tools.find((tool) => tool.name === "browser_send_file")!;

    const result = await sendFile.execute(
      "download",
      { tab_id: "tab-1", download_index: 0, delivery: "auto" },
      undefined);

    expect(result.details).toMatchObject({
      attached: true,
      file_id: fixtureUuid(72),
      name: "report.zip",
      session_remaining_seconds: 230,
    });
    expect(createdFiles[0]).toMatchObject({ data: Buffer.from("zip-data"), delivery: "document" });
    expect(browserRuntime.sessionRemaining).toHaveBeenCalledWith("tab-1", true, expect.any(AbortSignal));
    expect(browserDownload.download).toHaveBeenCalledWith(
      "https://93.184.216.34/report.zip",
      30_000,
      expect.any(AbortSignal),
    );
  });

  it("tells the model when a download cannot be attributed to its tab and sends nothing", async () => {
    const browserRuntime = fakeBrowserRuntime();
    browserRuntime.sessionRemaining.mockResolvedValue(200);
    browserRuntime.resolveDownload.mockRejectedValue(new BrowserUseRuntimeError("ambiguous_download", "This download can no longer be attributed to this tab."));
    const createdFiles: unknown[] = [];
    const tools = testTools(bridge(browserConfig(), browserRuntime, { createdFiles }));
    const sendFile = tools.find((tool) => tool.name === "browser_send_file")!;
    const result = await sendFile.execute("download", { tab_id: "tab-1", download_index: 0, delivery: "auto" }, undefined);
    expect(result.details).toMatchObject({ error: "ambiguous_download" });
    expect(createdFiles).toEqual([]);
    expect(browserDownload.download).not.toHaveBeenCalled();
  });
});

function browserConfig() {
  return loadTestConfig({ BROWSER_USE_API_KEY: "secret" });
}

function bridge(
  config: ReturnType<typeof loadTestConfig>,
  browserRuntime?: ReturnType<typeof fakeBrowserRuntime>,
  extra: Record<string, unknown> = {},
) {
  return {
    buildInput: () => {
      const input = { config, repos: {}, user: { tg_id: 9910 }, thread: { id: fixtureUuid(44) }, browserRuntime, ...extra };
      return { ...input, outgoingFiles: testOutgoingFiles(input as never, extra.createdFiles as unknown[] | undefined) } as never;
    },
  };
}

function fakeBrowserRuntime() {
  return {
    handoff: vi.fn(),
    open: vi.fn(),
    listTabs: vi.fn(),
    navigate: vi.fn(),
    snapshot: vi.fn(),
    click: vi.fn(),
    type: vi.fn(),
    press: vi.fn(),
    scroll: vi.fn(),
    screenshot: vi.fn(),
    listDownloads: vi.fn(),
    sessionRemaining: vi.fn(),
    resolveDownload: vi.fn(),
    resolveLink: vi.fn(),
    closeTab: vi.fn(),
    extendSession: vi.fn(),
    closeSession: vi.fn(async (_signal?: AbortSignal) => ({ closed: true, tabs_closed: 3, profile_preserved: true })),
    renderOfficeHtml: vi.fn(),
  };
}

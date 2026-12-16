// Opt-in live test. Both the chat client and the controlled browser run on
// Browser Use. Only the test app, synthetic website and fake identity are local.
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright-core";
import { AccessControl } from "../../src/access/control.js";
import { BrowserUseClient } from "../../src/browserUse/client.js";
import { BrowserUseRuntimeManager } from "../../src/browserUse/runtime.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import { ConversationRepository, WebNotFound } from "../../src/web/repository.js";
import { startWebServer } from "../../src/web/server.js";
import { ChatSocket, fakeTelegramLogin, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";

if (!process.env.BROWSER_USE_API_KEY) throw new Error("The live browser check needs BROWSER_USE_API_KEY.");
const config = loadTestConfig({ ...telegramLoginConfig, WEB_ENABLED: true, BROWSER_USE_DEPLOYMENT_ID: "live-" + crypto.randomUUID(),
  WEB_HOST: "127.0.0.1", WEB_PORT: 0, BROWSER_USE_API_KEY: process.env.BROWSER_USE_API_KEY });
const db = createDatabase(config);
await db.initialize();
const repos = createRepos(db.db, db.search);
const userId = 1001;
await repos.users.ensure({ tgId: userId, firstName: "Alice", lang: "en" });
const thread = await repos.threads.create({ userId, topicId: null, title: "Login" });
const access = new AccessControl(db.db);
await access.initialize();
await access.allow(userId);
const provider = new BrowserUseClient(config);
let sessions = 0;
let remote: Browser;
const manager = new BrowserUseRuntimeManager({
  config, repos,
  async connect(url) {
    remote = await chromium.connectOverCDP(url);
    sessions++;
    const context = remote.contexts()[0];
    context.setDefaultTimeout(15000);
    await context.route("**/*", route => route.fulfill({ contentType: "text/html", body: `<!doctype html>
      <title>Sign in</title><style>body{margin:0}input{width:90%;height:60px;display:block;font-size:20px}</style>
      <form onsubmit="event.preventDefault();document.title='Signed in'">
        <input aria-label="Username"><input type="password" aria-label="Password"><button>Continue</button>
      </form>` }));
    return remote;
  },
});
const repository = new ConversationRepository(db.db, repos, 999);
const telegram = await fakeTelegramLogin();
const chat = signInOnlyChat();
chat.service.avatar = async () => null;
chat.service.settings = async () => ({ language: "en", timeZone: "UTC", timezoneOffsetMinutes: 0, streaming: true, memoryEnabled: true });
chat.service.threads = async () => ({ items: [], nextOffset: null });
chat.service.schedules = async () => ({ items: [] });
chat.service.markRead = async (_, __, messageId) => ({ readMessageId: messageId, unread: false });
chat.service.requireThread = async (id, threadId) => { if (id !== userId || threadId !== thread.id) throw new WebNotFound(); };
chat.service.history = async (_, threadId, before, after) => ({
  ...await repository.history(threadId, before, after), autoLoadMaxBytes: 0, maxFileBytes: config.WEB_FILE_MAX_BYTES,
});
chat.service.send = async (_, threadId, input) => {
  const reply = await repos.messages.insert({ threadId, role: "user", textPlain: input.text, content: {} });
  return { messageId: reply.id, turnId: 1, queued: false };
};
const web = (await startWebServer({ db: db.db, config, access, chat, repository, browserRuntime: manager,
  assetsDirectory: process.env.TEST_WEB_ASSETS,
  fileResolver: new FileResolver(repos.files), logger: createLogger(config), telegramAuth: telegram.dependencies }))!;
const testId = crypto.randomUUID();
const profile = await provider.createProfile({ name: testId, userId: testId });
let clientId: string | undefined;
let client: Browser | undefined;
try {
  const cloud = await provider.createBrowser({ profileId: profile.id, timeout: 5, browserScreenWidth: 1280, browserScreenHeight: 800,
    proxyCountryCode: null, allowResizing: true, enableRecording: false });
  clientId = cloud.id;
  client = await chromium.connectOverCDP(cloud.cdpUrl!);
  const cookie = await telegram.signIn(web.url, userId);
  const tools = manager.forThread(userId, thread.id);
  const tabId = String((await tools.open("https://login.example/account?state=private#token")).tab_id);
  const browserHandoff = { ...await tools.handoff(tabId), signIn: true };
  assert.equal(browserHandoff.url, "https://login.example/account");
  assert.ok(browserHandoff.thumbnail);
  const message = await repos.messages.insert({ threadId: thread.id, role: "assistant", content: { browserHandoff }, textPlain: "Sign in and let me know when you’re done." });
  const page = await client.newPage({ viewport: { width: 1280, height: 800 }, hasTouch: true });
  page.setDefaultTimeout(15000);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  // Forward just the test origin to the real server. No public test tunnel,
  // Telegram account or production cookies are needed.
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== config.WEB_PUBLIC_URL) {
      errors.push(url.origin);
      return route.abort();
    }
    const local = new URL(url.pathname + url.search, web.url);
    const response = await route.fetch({ url: local.href, headers: { ...route.request().headers(), cookie } });
    await route.fulfill({ response });
  });
  await page.routeWebSocket("**/*", route => {
    assert.equal(route.url(), "wss://chat.example/api/chat/browser/live");
    const socket = new ChatSocket(new URL("/api/chat/browser/live", web.url).href.replace("http:", "ws:"), {
      headers: { Origin: config.WEB_PUBLIC_URL!, Cookie: cookie },
    });
    socket.binaryType = "arraybuffer";
    const opened = new Promise<void>(resolve => { socket.onopen = () => resolve(); });
    route.onMessage(async data => { await opened; socket.send(String(data)); });
    socket.onmessage = ({ data }) => {
      route.send(typeof data === "string" ? data : Buffer.from(data));
    };
    socket.onclose = () => void route.close();
    route.onClose(() => socket.close());
  });
  const url = `${config.WEB_PUBLIC_URL}/?thread=${thread.id}`;
  await page.goto(url + `&browser=${message.id}`);
  const canvas = page.locator(".browser-screen canvas");
  await canvas.waitFor();
  assert.equal(page.url(), url);
  assert.ok((await canvas.boundingBox())!.width > 1100);
  const initial = remote!.contexts()[0].pages().find(page => page.url().startsWith("https://login.example/"))!;
  // Time actual remote paints reaching the client, including image decode.
  const delays: number[] = [];
  for (const color of ["red", "blue", "red", "blue", "red"]) {
    const painted = await initial.evaluate(async color => {
      await new Promise(requestAnimationFrame);
      document.documentElement.style.background = color;
      document.body.style.background = color;
      document.body.style.minHeight = "100vh";
      return Date.now();
    }, color);
    const visible = await canvas.evaluate(async (element: HTMLCanvasElement, color) => {
      const ctx = element.getContext("2d")!;
      const start = Date.now();
      while (Date.now() - start < 2500) {
        const [r, , b] = ctx.getImageData(element.width / 2, element.height * 0.8, 1, 1).data;
        if (color === "red" ? r - b > 150 : b - r > 150) return Date.now();
        await new Promise(requestAnimationFrame);
      }
      throw new Error("Remote paint did not arrive");
    }, color);
    delays.push(visible - painted);
  }
  console.log("Remote paint to preview (ms)", delays);
  await initial.evaluate(() => { document.body.style.minHeight = "300vh"; });
  await canvas.hover();
  await page.mouse.wheel(0, 375);
  await initial.waitForFunction(() => window.scrollY > 0);
  await initial.evaluate(() => { document.body.style.minHeight = "100vh"; window.scrollTo(0, 0); });
  await canvas.click({ position: { x: 60, y: 24 } });
  await page.keyboard.type("reader");
  await initial.waitForFunction(() => document.querySelector("input")!.value === "reader");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("E");
  await initial.waitForFunction(() => document.querySelector("input")!.value === "readEr");
  // Resize an active stream, then verify the replacement frames use its new bounds.
  await page.setViewportSize({ width: 860, height: 680 });
  await initial.waitForFunction(() => innerWidth <= 860);
  await page.waitForFunction(() => {
    const canvas = document.querySelector<HTMLCanvasElement>(".browser-screen canvas");
    return canvas && canvas.width > 500 && canvas.width <= 860;
  });
  const popup = initial.waitForEvent("popup");
  await initial.evaluate(() => { window.open("https://identity.example/"); });
  const child = await popup;
  const address = page.getByRole("textbox", { name: "Website address" });
  const waitForAddress = (value: string) => page.waitForFunction(value =>
    document.querySelector<HTMLInputElement>(".browser-navigation input")?.value === value, value);
  await waitForAddress("https://identity.example");
  await page.getByRole("button", { name: "login.example", exact: true }).click();
  await waitForAddress(browserHandoff.url);
  await page.getByRole("button", { name: "identity.example", exact: true }).click();
  await waitForAddress("https://identity.example");
  await child.close();
  await waitForAddress(browserHandoff.url);
  await page.getByRole("button", { name: "New tab" }).click();
  await waitForAddress("");
  await address.fill("second.example");
  await address.press("Enter");
  await waitForAddress("https://second.example");
  await address.fill("https://third.example/signin");
  await address.press("Enter");
  await waitForAddress("https://third.example/signin");
  await page.locator(".browser-navigation").getByRole("button", { name: "Back" }).click();
  await waitForAddress("https://second.example");
  await page.getByRole("button", { name: "Forward", exact: true }).click();
  await waitForAddress("https://third.example/signin");
  await page.locator(".browser-tab").filter({ hasText: "third.example" }).getByRole("button", { name: "Close tab" }).click();
  await waitForAddress(browserHandoff.url);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await canvas.waitFor({ state: "hidden" });
  // Stopping before the next click simulates provider timeout. Loading the
  // chat must not incur a new session even though a thumbnail is displayed.
  const card = page.locator(".browser-preview");
  await card.locator("img").waitFor();
  assert.ok(await card.getByText("Open browser and sign in").isVisible());
  assert.equal(await card.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth), 480);
  await tools.closeSession();
  await page.reload();
  await card.locator("img").waitFor();
  assert.equal(sessions, 1);
  const mapping = () => repos.browserUseProfiles.get(config.BROWSER_USE_DEPLOYMENT_ID, userId);
  const profileId = (await mapping())!.profile_id;
  assert.ok(profileId);
  await page.setViewportSize({ width: 390, height: 780 });
  await card.tap();
  await canvas.waitFor();
  assert.equal(sessions, 2);
  assert.equal((await mapping())?.profile_id, profileId);
  const box = (await canvas.boundingBox())!;
  assert.ok(box.width > 360 && box.height > 550 && box.x >= 0 && box.x + box.width <= 390);
  const login = remote!.contexts()[0].pages()[0];
  await canvas.tap({ position: { x: 60, y: 24 } });
  await page.getByRole("button", { name: "Show keyboard" }).click();
  await page.keyboard.type("alice");
  await page.keyboard.press("Tab");
  await page.keyboard.type("test-only-secret");
  await login.waitForFunction(() => document.querySelectorAll("input")[1].value === "test-only-secret");
  assert.equal(await login.locator("input").first().inputValue(), "alice");
  await page.keyboard.press("Enter");
  await login.waitForFunction(() => document.title === "Signed in");
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await page.locator('[data-role="user"]').getByText("Done").first().waitFor();
  await manager.beginTurn(userId, thread.id);
  const tabs = await tools.listTabs();
  assert.deepEqual(tabs.tabs, [{ tab_id: tabId, url: browserHandoff.url, title: "Signed in" }]);
  const snapshot = await tools.snapshot(tabId, 0, true);
  assert.ok(!JSON.stringify(snapshot).includes("test-only-secret"));
  assert.ok(!JSON.stringify(snapshot).includes("alice"));
  assert.ok(!JSON.stringify(await repos.messages.listThread(thread.id)).includes("test-only-secret"));
  assert.equal(await manager.thumbnail(userId, thread.id, message.id), undefined);
  await manager.endTurn(userId, thread.id);
  await tools.closeSession();

  // A pre-handoff chat can still offer sign-in after the model closed the tab.
  const visited = { tab_id: crypto.randomUUID(), url: "https://makerworld.com/en?state=private" };
  const call = (name: string, result: object) => ({ id: name, status: "succeeded", name, args: null, durationMs: 10,
    result: { format: "json", text: JSON.stringify(result), truncated: false } });
  const calls = [call("browser_open", visited), call("browser_snapshot", { ...visited, snapshot: '- button "Log In"' }),
    call("browser_close_session", { closed: true })];
  await repos.messages.insert({ threadId: thread.id, role: "assistant",
    textPlain: "I’m not signed into your account. Send me a public favorites link.",
    content: { toolActivity: { version: 1, calls } } });
  await page.reload();
  await card.getByText("Open browser and sign in").waitFor();
  assert.equal(await card.locator("bdi").textContent(), "https://makerworld.com");
  assert.equal(sessions, 2);
  await card.tap();
  await canvas.waitFor();
  assert.equal(remote!.contexts()[0].pages()[0].url(), "https://makerworld.com/");
  assert.equal(sessions, 3);
  assert.equal((await mapping())?.profile_id, profileId);
  await page.getByRole("button", { name: "Close", exact: true }).click();
  assert.deepEqual(errors, []);
  console.log("Browser Use passed live streaming, tabs, navigation, mobile input, profile reuse and return to the agent.");
} finally {
  await client?.close().catch(() => {});
  if (clientId) await provider.stopBrowser(clientId).catch(() => {});
  await web.stop();
  await manager.dispose();
  const saved = await repos.browserUseProfiles.get(config.BROWSER_USE_DEPLOYMENT_ID, userId);
  if (saved?.profile_id) await provider.deleteProfile(saved.profile_id);
  await provider.deleteProfile(profile.id);
  await db.destroy();
}

import assert from "node:assert/strict";
import { serve } from "bun";
import { chromium, type Route } from "playwright-core";
import { AccessControl } from "../../src/access/control.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { startWebServer } from "../../src/web/server.js";
import { fakeTelegramLogin, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";
import { audioFixture } from "../helpers/audio.js";
import { deferred } from "../helpers/async.js";
import { fixtureUuid } from "./uuid-fixtures.js";

const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const model = serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const { messages } = await request.json() as { messages: { content: string }[] };
  if (messages.at(-1)?.content === "busy") return Response.json({ error: { message: "busy" } }, { status: 429 });
  return Response.json({ choices: [{ message: { role: "assistant", content: messages.length === 1 ? "Мяу!" : "Мурр!" } }] });
} });
const config = loadTestConfig({ ...telegramLoginConfig, WEB_PUBLIC_URL: "http://127.0.0.1", WEB_ENABLED: true,
  OPENROUTER_API_KEY: undefined, WEB_PORT: 0, WEB_HOST: "127.0.0.1", KASHKA_API_KEY: "fixture", KASHKA_BASE_URL: new URL("/v1", model.url).href });
const db = createDatabase(config);
await db.initialize();
const repos = createRepos(db.db, db.search);
const access = new AccessControl(db.db);
await access.initialize();
await access.allow(42);
await repos.users.ensure({ tgId: 42, firstName: "Alice" });
const login = await fakeTelegramLogin();
const chat = signInOnlyChat();
let language: "en" | "ru" = "en";
chat.service.settings = async () => ({ language, timeZone: "UTC", timezoneOffsetMinutes: 0, streaming: true, memoryEnabled: true });
chat.service.avatar = async () => null;
chat.service.schedules = async () => ({ items: [] });
chat.service.threads = async () => ({ items: [{ id: fixtureUuid(1), userId: 42, title: "Regular chat", origin: "web",
  topicId: null, parentThreadId: null, forkPointMessageId: null, archived: false, lastActivity: Date.now(), activity: null,
  unread: false, lastMessageId: null }], nextOffset: null });
const web = await startWebServer({ config, db: db.db, access, telegramAuth: login.dependencies, chat,
  repository: new ConversationRepository(db.db, repos, 999), logger: createLogger(config), fileResolver: new FileResolver(repos.files) });
assert(web);
config.WEB_PUBLIC_URL = web.url.origin;

try {
  const errors: string[] = [];
  for (const mobile of [false, true]) {
    language = mobile ? "ru" : "en";
    const page = await browser.newPage({ viewport: mobile ? { width: 360, height: 760 } : { width: 1180, height: 780 }, isMobile: mobile, hasTouch: mobile });
    page.setDefaultTimeout(6_000);
    page.on("pageerror", error => errors.push(error.message));
    let requests = 0;
    let speech = deferred<Route>();
    await page.route("**/api/chat/toybox/kashka/threads/*/speech", route => {
      requests++;
      speech.resolve(route);
    });
    await page.route("**/api/chat/transcribe", route => route.fulfill({ json: { text: "Привет!" } }));
    // Observe the actual decoded MP3 starting, including the first turn's switch from new to saved.
    await page.addInitScript(() => {
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        start.apply(this, args);
        const last = Array.from(document.querySelectorAll(".kashka-answer")).at(-1);
        document.documentElement.dataset.played = last?.textContent ?? "no visible answer";
      };
    });
    const [name, value] = (await login.signIn(web.url, 42)).split("=");
    await page.context().addCookies([{ name, value, url: web.url.href }]);
    await page.goto(new URL("/chat/", web.url).href);
    const input = page.locator(".chat-composer-input");
    const sidebar = page.locator(".chat-sidebar");
    await input.fill("Regular draft");
    if (mobile) await page.locator(".chat-nav-button").click();
    await sidebar.getByText("Regular chat", { exact: true }).waitFor();
    await sidebar.getByRole("button", { name: mobile ? "Приколюхи" : "Toybox" }).click();
    const invitation = mobile ? "Поболтайте с Кашкой" : "Chat with Kashka";
    await page.getByRole("dialog").getByText(invitation, { exact: true }).click();
    await page.locator(".kashka-welcome").getByText(invitation, { exact: true }).waitFor();
    await page.getByRole("heading", { name: mobile ? "Кашка" : "Kashka", exact: true }).waitFor();
    const avatar = page.locator(".kashka-view header .kashka-icon");
    await avatar.waitFor();
    await avatar.evaluate(image => (image as HTMLImageElement).decode());
    assert.equal(await input.inputValue(), "");
    assert.equal(await page.locator('input[type="file"], .chat-toybox').count(), 0);
    const toggle = page.getByRole("button", { name: mobile ? "Озвучивание ответов" : "Spoken replies" });
    const dictate = page.getByRole("button", { name: mobile ? "Продиктовать сообщение" : "Dictate message" });
    await dictate.waitFor();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    if (mobile) await page.locator(".chat-nav-button").click();
    const back = sidebar.getByRole("button", { name: mobile ? "К обычным чатам" : "Back to regular chats" });
    await back.waitFor();
    assert.equal(await sidebar.getByText("Regular chat", { exact: true }).count(), 0);
    if (!mobile) {
      await sidebar.getByText("Your chats with Kashka will appear here.").waitFor();
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      await page.keyboard.press("Control+k");
      assert.equal(await page.getByRole("dialog").count(), 0);
      await input.fill("busy");
      await input.press("Enter");
      await page.getByText(/Kashka is busy/).waitFor();
      assert.equal(await input.inputValue(), "busy");
      await input.fill("");
      await dictate.click();
      await page.getByRole("button", { name: "Cancel dictation" }).click();
      await dictate.click();
      await page.locator(".chat-recording-time").filter({ hasNotText: "0:00" }).waitFor();
      await page.getByRole("button", { name: "Stop and transcribe" }).click();
      await page.waitForFunction(() => document.querySelector("textarea")?.value === "Привет!");
      await input.press("Enter");
      await page.getByText("Preparing audio…").waitFor();
      const first = await speech.promise;
      assert.deepEqual(first.request().postDataJSON(), { revision: 1 });
      assert.equal(await page.getByText("Мяу!", { exact: true }).count(), 0);
      assert.equal(await page.locator(".chat-thread").count(), 0);
      await first.fulfill({ body: audioFixture("mp3"), contentType: "audio/mpeg" });
      await page.locator(".kashka-answer").filter({ hasText: "Мяу!" }).waitFor();
      assert.equal(await page.locator("html").getAttribute("data-played"), "Мяу!");
      await toggle.click();
      assert.equal(await toggle.getAttribute("aria-pressed"), "false");
      await input.fill("Как дела?");
      await input.press("Enter");
      await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
      assert.equal(requests, 1);
      await page.reload();
      await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
      assert.equal(await toggle.getAttribute("aria-pressed"), "false");
      assert.equal(await page.locator("html").getAttribute("data-played"), null);
      await sidebar.locator(".chat-new").click();
      await page.locator(".kashka-welcome").waitFor();
      assert.equal(await page.locator(".chat-message").count(), 0);
      await toggle.click();
      speech = deferred<Route>();
      // New chat must reset an unsaved turn even though its URL hasn't changed.
      const starts = "**/api/chat/toybox/kashka/threads";
      const pendingStart = deferred<Route>();
      await page.route(starts, route => pendingStart.resolve(route), { times: 1 });
      await input.fill("Cancel before save");
      await input.press("Enter");
      const pending = await pendingStart.promise;
      await sidebar.locator(".chat-new").click();
      await page.locator(".kashka-welcome").waitFor();
      await pending.abort();
      assert.equal(await input.inputValue(), "");
      assert.equal(await input.isEnabled(), true);

      await input.fill("Cancel before playback");
      await input.press("Enter");
      await page.getByText("Preparing audio…").waitFor();
      const pendingAudio = await speech.promise;
      await sidebar.locator(".chat-new").click();
      await page.locator(".kashka-welcome").waitFor();
      await pendingAudio.abort();
      assert.equal(await input.inputValue(), "");
      assert.equal(await page.locator("html").getAttribute("data-played"), null);
      await sidebar.locator(".chat-thread").filter({ hasText: "Cancel before playback" }).waitFor();
      assert.equal(new URL(page.url()).searchParams.has("thread"), false);

      // Lose the response after commit. A retry after reload should recover that exact thread.
      await toggle.click();
      const committed = deferred<string>();
      await page.route(starts, async route => {
        const response = await route.fetch();
        committed.resolve((await response.json()).id);
        await route.abort();
      }, { times: 1 });
      await input.fill("Lost response");
      await input.press("Enter");
      await page.getByText(/Kashka is unavailable/).waitFor();
      const savedId = await committed.promise;
      assert(savedId);
      await page.reload();
      await page.locator(".kashka-welcome").waitFor();
      assert.equal(await input.inputValue(), "Lost response");
      await input.press("Enter");
      await page.locator(".kashka-answer").waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), savedId);
      await sidebar.locator(".chat-new").click();
      await toggle.click();
      speech = deferred<Route>();
      await input.fill("No audio");
      await input.press("Enter");
      await page.getByText("Preparing audio…").waitFor();
      await (await speech.promise).fulfill({ status: 502 });
      await page.getByText("Audio unavailable for this reply.").waitFor();
      await page.locator(".kashka-answer").filter({ hasText: "Мяу!" }).waitFor();
      speech = deferred<Route>();
      await input.fill("Mute during synthesis");
      await input.press("Enter");
      await page.getByText("Preparing audio…").waitFor();
      const delayed = await speech.promise;
      await toggle.click();
      await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
      await delayed.abort();
      assert.equal(await page.locator("html").getAttribute("data-played"), null);

      await toggle.click();
      speech = deferred<Route>();
      await input.fill("Switch while waiting");
      await input.press("Enter");
      await page.getByText("Preparing audio…").waitFor();
      const abandoned = await speech.promise;
      await sidebar.locator(".chat-new").click();
      await page.locator(".kashka-welcome").waitFor();
      await abandoned.abort();
      await sidebar.locator(".chat-thread").filter({ hasText: "No audio" }).click();
      await page.locator(".chat-bubble").filter({ hasText: "Switch while waiting" }).waitFor();
      assert.equal(await input.inputValue(), "");
      assert.equal(await page.locator("html").getAttribute("data-played"), null);
    }
    await sidebar.locator(".chat-thread").filter({ hasText: "Привет!" }).click();
    await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
    assert.equal(await page.locator(".chat-message").count(), 4);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (mobile) {
      await input.fill("Ещё раз!");
      await page.locator(".chat-composer-send").click();
      await page.getByText("Готовим озвучку…").waitFor();
      assert.equal(await page.locator(".kashka-answer").count(), 2);
      await (await speech.promise).fulfill({ body: audioFixture("mp3"), contentType: "audio/mpeg" });
      await page.locator(".kashka-answer").nth(2).waitFor();
      assert.equal(await page.locator("html").getAttribute("data-played"), "Мурр!");
      await page.locator(".kashka-view .chat-return").click();
    } else await back.click();
    await page.locator(".chat-home").waitFor();
    assert.equal(await input.inputValue(), "Regular draft");
    await page.locator(".chat-recents").getByText("Regular chat").waitFor();
    assert.equal(await page.getByText("Привет!").count(), 0);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log("PASS: Kashka dictation, synchronized playback, mute, fallback, history and draft isolation on desktop and mobile");
} finally {
  await browser.close();
  await web.stop();
  await model.stop(true);
  await db.destroy();
}

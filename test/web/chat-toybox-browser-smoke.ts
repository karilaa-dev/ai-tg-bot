import assert from "node:assert/strict";
import { serve } from "bun";
import { sql } from "drizzle-orm";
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
chat.service.settings = async () => ({ language, timeZone: "UTC", timezoneOffsetMinutes: 0, streaming: true, cloudActivity: false, memoryEnabled: true });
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
      const connect = AudioBufferSourceNode.prototype.connect;
      AudioBufferSourceNode.prototype.connect = function (this: AudioBufferSourceNode, target: AudioNode, ...args: number[]) {
        if (target instanceof GainNode) {
          Object.defineProperty(window, "speechGain", { value: target.gain, configurable: true });
        }
        return Reflect.apply(connect, this, [target, ...args]);
      } as typeof connect;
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
    assert.equal(await page.locator('input[type="file"]').count(), 0);
    assert.equal(await page.locator(".chat-toybox").count(), 1);
    const toggle = page.getByRole("button", { name: mobile ? "Озвучивание ответов" : "Spoken replies" });
    const slider = page.getByRole("slider", { name: mobile ? "Громкость" : "Volume" });
    const toggleMute = async () => {
      await toggle.click();
      await page.locator(".chat-volume button").click();
    };
    await toggle.click();
    await slider.fill("42");
    await page.getByText("42%", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await slider.waitFor({ state: "hidden" });
    const dictate = page.getByRole("button", { name: mobile ? "Продиктовать сообщение" : "Dictate message" });
    await dictate.waitFor();
    assert.equal(await toggle.getAttribute("data-enabled"), "true");
    if (mobile) await page.locator(".chat-nav-button").click();
    const back = sidebar.getByRole("button", { name: mobile ? "К обычным чатам" : "Back to regular chats" });
    await back.waitFor();
    assert.equal(await sidebar.getByText("Regular chat", { exact: true }).count(), 0);
    if (!mobile) {
      await sidebar.getByText("Your Toybox chats will appear here.").waitFor();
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
      await page.locator(".kashka-answer").filter({ hasText: "Мяу!" }).waitFor();
      assert.equal(await page.locator("html").getAttribute("data-played"), null);
      await sidebar.locator('.chat-thread[aria-current="page"]').waitFor();
      const holdPlayback = () => page.evaluate(() => {
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
          AudioBufferSourceNode.prototype.start = start;
          this.loop = true;
          window.addEventListener("finish-playback", () => { this.loop = false; }, { once: true });
          start.apply(this, args);
        };
      });
      const enter = async (text: string) => { await input.fill(text); await input.press("Enter"); };
      const queued = page.locator('[data-pending="queued"]');
      await holdPlayback();
      await first.fulfill({ body: audioFixture("mp3"), contentType: "audio/mpeg" });
      await page.locator(".kashka-answer").filter({ hasText: "Мяу!" }).waitFor();
      await page.locator('html[data-played="Мяу!"]').waitFor();
      await toggle.click();
      assert.equal(await slider.inputValue(), "42");
      const checkGain = (target: number) => page.waitForFunction(value =>
        Math.abs((window as Window & { speechGain?: AudioParam }).speechGain!.value - value) < 0.01, target);
      await checkGain(0.42);
      await slider.fill("67");
      await checkGain(0.67);
      await page.keyboard.press("Escape");
      // The initial unsaved route must never inherit the saved queue on Back.
      const firstUrl = page.url();
      const active = sidebar.locator('.chat-thread[aria-current="page"]');
      await active.getByRole("img", { name: "Kashka" }).waitFor();
      await active.locator("img").evaluate(image => (image as HTMLImageElement).decode());
      // Simulate a toy added after this browser's cached version.
      await db.db.execute(sql`insert into toybox_threads(id, user_id, toy, title, preview, updated_at, revision, messages)
        values (${fixtureUuid(200)}, 42, 'another', 'Newer toy', 'Preview', 1, 1, '[]')`);
      await enter("Как дела?");
      await queued.filter({ hasText: "Как дела?" }).waitFor();
      await page.goBack();
      await page.locator(".kashka-welcome").waitFor();
      assert.equal(new URL(page.url()).search, "?view=kashka");
      assert.equal(await queued.count(), 0);
      await page.goForward();
      await queued.filter({ hasText: "Как дела?" }).waitFor();
      assert.equal(page.url(), firstUrl);
      await toggleMute();
      assert.equal(await toggle.getAttribute("data-enabled"), "false");
      const retry = page.getByRole("button", { name: "Retry", exact: true });
      await retry.click();
      await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
      assert.equal(requests, 1);
      await page.reload();
      await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
      assert.equal(await toggle.getAttribute("data-enabled"), "false");
      assert.equal(await page.locator("html").getAttribute("data-played"), null);
      await sidebar.locator(".chat-new").click();
      await page.locator(".kashka-welcome").waitFor();
      assert.equal(await page.locator(".chat-message").count(), 0);
      await toggleMute();
      await toggle.click();
      assert.equal(await slider.inputValue(), "67");
      await page.keyboard.press("Escape");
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
      await toggleMute();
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
      // Save a draft and queued message in the committed destination before
      // retrying the unsaved start, then add another follow-up during recovery.
      await sidebar.locator(".chat-thread").filter({ hasText: "Lost response" }).click();
      await page.locator(".kashka-answer").waitFor();
      const blocked = deferred<Route>();
      await page.route(starts, route => blocked.resolve(route), { times: 1 });
      await enter("Destination pending");
      const blockedRequest = await blocked.promise;
      await input.fill("Destination draft");
      await blockedRequest.fulfill({ status: 429 });
      await page.getByText(/Kashka is busy/).waitFor();
      await page.goBack();
      await page.locator(".kashka-welcome").waitFor();
      assert.equal(await input.inputValue(), "Lost response");
      const recovery = deferred<Route>();
      await page.route(starts, route => recovery.resolve(route), { times: 1 });
      await input.press("Enter");
      const recoverRequest = await recovery.promise;
      await enter("Source pending");
      await input.fill("Source draft");
      await recoverRequest.continue();
      await page.locator(".kashka-answer").waitFor();
      assert.equal(new URL(page.url()).searchParams.get("thread"), savedId);
      assert.equal(await input.inputValue(), "Destination draft");
      assert.deepEqual(await queued.locator(".chat-bubble").allTextContents(), ["Destination pending", "Source pending"]);
      await retry.click();
      await page.locator(".kashka-answer").nth(2).waitFor();
      assert.equal(await input.inputValue(), "Destination draft");

      // Simulate losing a follow-up response after the server commits. On reload
      // only the waiting tail should need a retry.
      const dropped = deferred<Route>();
      await page.route(starts, route => dropped.resolve(route), { times: 1 });
      await enter("Committed once");
      const lost = await dropped.promise;
      await enter("Waiting tail");
      await queued.filter({ hasText: "Waiting tail" }).waitFor();
      assert.equal((await lost.fetch()).status(), 200);
      await lost.abort();
      await page.getByText(/Kashka is unavailable/).waitFor();
      await page.reload();
      await queued.filter({ hasText: "Waiting tail" }).waitFor();
      assert.equal(await queued.count(), 1);
      await retry.click();
      await page.locator(".kashka-answer").nth(4).waitFor();
      assert.deepEqual(await page.locator(".chat-bubble").allTextContents(),
        ["Lost response", "Destination pending", "Source pending", "Committed once", "Waiting tail"]);
      await sidebar.locator(".chat-new").click();
      await page.locator(".kashka-welcome").waitFor();
      assert.equal(await input.inputValue(), "Source draft");
      await input.fill("");
      await toggleMute();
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
      await toggleMute();
      await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
      await delayed.abort();
      assert.equal(await page.locator("html").getAttribute("data-played"), null);

      await toggleMute();
      speech = deferred<Route>();
      await input.fill("Switch while waiting");
      await input.press("Enter");
      await page.getByText("Preparing audio…").waitFor();
      const abandoned = await speech.promise;
      await sidebar.locator(".chat-new").click();
      await page.locator(".kashka-welcome").waitFor();
      await abandoned.abort();
      // Hold the first turn at inference, synthesis, and playback. Each follow-up waits
      // for the previous audio to end, even across the transition to a saved thread.
      const turns: { text: string; revision: number; threadId?: string }[] = [];
      const initial = deferred<Route>();
      await page.route(starts, route => {
        turns.push(route.request().postDataJSON());
        if (turns.length === 1) initial.resolve(route);
        else return route.continue();
      });
      await holdPlayback();
      speech = deferred<Route>();
      await enter("First in queue");
      const initialRequest = await initial.promise;
      await enter("During inference");
      await queued.filter({ hasText: "During inference" }).waitFor();
      await initialRequest.continue();
      await page.getByText("Preparing audio…").waitFor();
      await enter("During synthesis");
      await queued.filter({ hasText: "During synthesis" }).waitFor();
      const firstSpeech = await speech.promise;
      speech = deferred<Route>();
      await firstSpeech.fulfill({ body: audioFixture("mp3"), contentType: "audio/mpeg" });
      await page.locator('html[data-played="Мяу!"]').waitFor();
      await enter("During playback");
      await enter("Remove from queue");
      await queued.filter({ hasText: "Remove from queue" }).getByRole("button", { name: "Discard message" }).click();
      await input.fill("Keep this draft");
      assert.equal(await queued.count(), 3);
      assert.equal(turns.length, 1);
      await page.evaluate(() => window.dispatchEvent(new Event("finish-playback")));
      for (const revision of [2, 3, 4]) {
        await page.getByText("Preparing audio…").waitFor();
        const audio = await speech.promise;
        assert.equal(audio.request().postDataJSON().revision, revision);
        speech = deferred<Route>();
        await audio.fulfill({ body: audioFixture("mp3"), contentType: "audio/mpeg" });
      }
      await page.locator(".kashka-answer").nth(3).waitFor();
      assert.deepEqual(turns.map(turn => turn.text), ["First in queue", "During inference", "During synthesis", "During playback"]);
      assert.deepEqual(turns.map(turn => turn.revision), [0, 1, 2, 3]);
      assert(turns.slice(1).every(turn => turn.threadId === new URL(page.url()).searchParams.get("thread")));
      assert.equal(await input.inputValue(), "Keep this draft");
      assert.equal(await queued.count(), 0);
      await page.unroute(starts);

      // A failed head must hold back later messages, including after a reload.
      await toggleMute();
      await sidebar.locator(".chat-new").click();
      const failed = deferred<Route>();
      await page.route(starts, route => failed.resolve(route), { times: 1 });
      await enter("Retry first");
      const failedRequest = await failed.promise;
      await enter("After retry");
      await queued.filter({ hasText: "After retry" }).waitFor();
      await failedRequest.fulfill({ status: 429 });
      await page.getByText(/Kashka is busy/).waitFor();
      assert.equal(await queued.count(), 2);
      await page.reload();
      await queued.filter({ hasText: "After retry" }).waitFor();
      assert.equal(await queued.count(), 2);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      await page.locator(".kashka-answer").nth(1).waitFor();
      assert.deepEqual(await page.locator(".chat-bubble").allTextContents(), ["Retry first", "After retry"]);
      await toggleMute();
      await sidebar.locator(".chat-thread").filter({ hasText: "No audio" }).click();
      await page.locator(".chat-bubble").filter({ hasText: "Switch while waiting" }).waitFor();
      assert.equal(await input.inputValue(), "");
      assert.equal(await page.locator("html").getAttribute("data-played"), null);
    }
    const otherToy = sidebar.locator(".chat-thread").filter({ hasText: "Newer toy" });
    await otherToy.getByRole("img", { name: "another" }).waitFor();
    assert(await otherToy.isDisabled());
    const firstChat = sidebar.locator(".chat-thread").filter({ hasText: "Привет!" });
    await firstChat.getByRole("img", { name: mobile ? "Кашка" : "Kashka" }).waitFor();
    await firstChat.click();
    assert.equal(new URL(page.url()).searchParams.get("view"), "kashka");
    await page.locator(".kashka-answer").filter({ hasText: "Мурр!" }).waitFor();
    assert.equal(await page.locator(".chat-message").count(), 4);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (mobile) {
      await input.fill("Ещё раз!");
      await page.locator(".chat-composer-send").click();
      await page.getByText("Готовим озвучку…").waitFor();
      assert.equal(await page.locator(".kashka-answer").count(), 3);
      await (await speech.promise).fulfill({ body: audioFixture("mp3"), contentType: "audio/mpeg" });
      await page.locator(".kashka-answer").nth(2).waitFor();
      await page.locator('html[data-played="Мурр!"]').waitFor();
      await page.locator(".kashka-view .chat-return").click();
    } else await back.click();
    await page.locator(".chat-home").waitFor();
    assert.equal(await input.inputValue(), "Regular draft");
    await page.locator(".chat-recents").getByText("Regular chat").waitFor();
    assert.equal(await page.getByText("Привет!").count(), 0);
    await page.close();
  }
  assert.deepEqual(errors, []);
  console.log("PASS: Kashka dictation, ordered queue, immediate text, delayed playback, volume, mute, fallback, history and draft isolation on desktop and mobile");
} finally {
  await browser.close();
  await web.stop();
  await model.stop(true);
  await db.destroy();
}

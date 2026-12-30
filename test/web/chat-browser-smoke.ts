import { fixtureUuid } from "./uuid-fixtures.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { chromium, type Route } from "playwright-core";
import type { ChatHistory, ChatSettings, ChatThread } from "../../src/web/chat-types.js";
import { MAX_FILE_BYTES } from "../../src/files/limits.js";
import { raceWithAbort } from "../../src/files/cancel.js";
import { deferred } from "../helpers/async.js";
import { detectAudioType } from "../../src/audio/transcription.js";
import { savedRestaurantOpenUi } from "./openui-saved-fixture.js";

// Real Bun HTTP assets; only the authenticated chat API uses controlled fixtures.
const development = !process.argv.includes("--production");
const browser = await chromium.launch({ headless: true, args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const server = spawn(process.execPath, ["test/web/http-smoke.ts", "--browser", ...(development ? ["--web-dev"] : [])], {
  stdio: ["ignore", "pipe", "inherit"], timeout: 120_000,
});
const stopped = once(server, "exit");
try {
  let preview: string | undefined;
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.startsWith("Preview: ")) { preview = line.slice("Preview: ".length); break; }
  }
  assert.ok(preview);
  const root = new URL("/", preview).href;
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors: string[] = [];
  const remoteRequests: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => { if (!request.url().startsWith(root)) remoteRequests.push(request.url()); });
  const loadedScripts = new Set<string>();
  page.on("response", response => { if (response.ok() && new URL(response.url()).pathname.endsWith(".js")) loadedScripts.add(response.url()); });

  let userId: number | null = null;
  let sessionReads = 0;
  let posts = 0;
  let maxFileBytes = MAX_FILE_BYTES;
  let historyNotModified = 0;
  let savedText = "A saved message";
  const historyTime = Date.now();
  let holdSend: ReturnType<typeof deferred<Route>> | undefined;
  let transcription: ReturnType<typeof deferred<Route>> | undefined;
  let holdCreate: ReturnType<typeof deferred<Route>> | undefined;
  let holdFork: ReturnType<typeof deferred<Route>> | undefined;
  let holdLogout: ReturnType<typeof deferred<Route>> | undefined;
  const profile = (id: number) => ({ id, name: id === 1001 ? "Alice" : "Bob", username: null });
  const settings = new Map<number, ChatSettings>();
  const reads: Array<{ userId: number; threadId: string; messageId: number }> = [];
  const thread = (index: number, owner: number): ChatThread => ({
    id: fixtureUuid(index), userId: owner, title: `Chat ${index}`, origin: "web", topicId: null, parentThreadId: null, forkPointMessageId: null,
    archived: false, lastActivity: Date.now(), activity: null,
    unread: index === 1 && !reads.some(read => read.userId === owner && read.messageId >= 284), lastMessageId: index === 1 ? 284 : null,
  });
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/api/chat/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/chat/session") {
      if (request.method() === "DELETE") {
        if (holdLogout) { holdLogout.resolve(route); return; }
        userId = null;
        return json(route, { authenticated: false, loginAvailable: true });
      }
      sessionReads++;
      return json(route, userId === null ? { authenticated: false, loginAvailable: true }
        : { authenticated: true, user: profile(userId), botUsername: "preview_bot", admin: false });
    }
    if (userId === null || request.headers()["x-chat-user"] !== String(userId)) return json(route, { error: "Account changed." }, 401);
    if (url.pathname === "/api/chat/avatar") return route.fulfill({ status: 204 });
    if (url.pathname === "/api/chat/transcribe") {
      assert.ok(transcription, "Cancelled recordings must never be uploaded");
      transcription.resolve(route);
      return;
    }
    if (url.pathname === "/api/chat/schedules") return route.fulfill({ json: { items: [] } });
    if (url.pathname === "/api/chat/settings") {
      const current = settings.get(userId) ?? { language: "en", timeZone: null, timezoneOffsetMinutes: null, streaming: true, cloudActivity: false, memoryEnabled: true };
      if (request.method() === "PATCH") {
        assert.equal(request.headers()["x-chat-request"], "1");
        settings.set(userId, { ...current, ...request.postDataJSON() });
      }
      return json(route, settings.get(userId) ?? current);
    }
    if (url.pathname === "/api/chat/threads") {
      if (request.method() === "POST") {
        assert.ok(holdCreate, "Unexpected new-chat submission");
        holdCreate.resolve(route);
        return;
      }
      return json(route, { items: [thread(1, userId)], nextOffset: null });
    }
    if (url.pathname.endsWith("/read")) {
      assert.equal(request.method(), "POST");
      assert.equal(request.headers()["x-chat-request"], "1");
      const { messageId } = request.postDataJSON() as { messageId: number };
      assert.ok(Number.isSafeInteger(messageId) && messageId > 0 && messageId <= 284, `Acknowledged an unrendered message: ${messageId}`);
      reads.push({ userId, threadId: url.pathname.split("/")[4]!, messageId });
      return json(route, { readMessageId: messageId, unread: messageId < 284 });
    }
    if (url.pathname.endsWith("/fork")) {
      assert.ok(holdFork, "Unexpected fork");
      holdFork.resolve(route);
      return;
    }
    if (url.pathname.endsWith("/messages")) {
      if (request.method() === "POST") {
        posts++;
        assert.ok(holdSend, "A revoked new-chat callback must not submit its first message");
        holdSend.resolve(route);
        return;
      }
      const history: ChatHistory = {
        user: { ...profile(userId), lastActivity: historyTime, threadCount: 1 }, thread: { ...thread(1, userId), lastActivity: historyTime }, chain: [],
        messages: [
          { id: 1, threadId: fixtureUuid(1), role: "user", text: savedText, thinking: null, attachments: [], createdAt: historyTime, telegramSyncFailed: true },
          { id: 284, threadId: fixtureUuid(1), role: "assistant", text: "Restaurant comparison fallback", thinking: null, attachments: [], createdAt: historyTime, openui: savedRestaurantOpenUi },
        ],
        olderCursor: null, newerCursor: null, autoLoadMaxBytes: 0, maxFileBytes,
        draft: { text: "**Live answer** <script>window.leaked = true</script>", thinking: "Thinking about the answer", toolActivity: { version: 1, omittedCalls: 0, reasoning: [],
          calls: [{ id: "tool-1", name: "web_search", status: "running", durationMs: null, args: { format: "json", text: JSON.stringify({ query: "<img src=x onerror=leaked=1>" }), truncated: false }, result: null }] } },
      };
      // Mirror the server's conditional history responses.
      const body = JSON.stringify(history);
      const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
      if (request.headers()["if-none-match"] === etag) {
        historyNotModified++;
        return route.fulfill({ status: 304, headers: { ETag: etag } });
      }
      return route.fulfill({ status: 200, contentType: "application/json", headers: { ETag: etag }, body });
    }
    throw new Error(`Unexpected fixture request: ${request.method()} ${url.pathname}`);
  });
  await page.goto(`${root}?thread=${fixtureUuid(1)}`);
  const account = (name: string) => page.getByRole("button", { name: `Account: ${name}`, exact: true });
  const composer = page.getByRole("textbox", { name: "Message", exact: true });
  const signOut = async (name: string) => {
    await account(name).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  };
  const recheck = async (id: number) => {
    userId = id;
    await page.evaluate(() => window.dispatchEvent(new Event("chat-session-expired")));
    await account(profile(id).name).waitFor();
  };
  const login = page.getByRole("link", { name: "Sign in with Telegram", exact: true });
  await login.waitFor();
  assert.equal(new URL((await login.getAttribute("href"))!, root).searchParams.get("return"), `/?thread=${fixtureUuid(1)}`);
  if (!development) {
    // The production build loads the workspace as a separate chunk; a failed download offers a retry.
    let failedChunks = 0;
    const chatChunk = /\/chat-app-[a-z0-9]+\.js$/;
    await page.route(chatChunk, route => { failedChunks++; return route.abort("connectionfailed"); });
    userId = 1001;
    await page.evaluate(() => window.dispatchEvent(new Event("chat-session-expired")));
    const retryChunk = page.getByRole("button", { name: "Try again", exact: true });
    await retryChunk.waitFor();
    assert.equal(failedChunks, 1);
    await page.getByRole("alert").filter({ hasText: "Could not reach the server" }).waitFor();
    await page.unroute(chatChunk);
    await retryChunk.click();
    await composer.waitFor();

    await page.route(chatChunk, route => route.fulfill({ status: 404, body: "Previous release retired" }));
    await page.reload();
    const reloadPage = page.getByRole("button", { name: "Reload page", exact: true });
    await reloadPage.waitFor();
    await page.unroute(chatChunk);
    const navigation = page.waitForEvent("domcontentloaded");
    await reloadPage.click();
    await navigation;
    await composer.waitFor();
  }
  await recheck(1001);
  await page.getByRole("heading", { name: "Chat 1", exact: true }).waitFor();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  assert.equal(await page.evaluate(() => typeof Reflect.get(globalThis, "process")), "undefined");
  assert.equal(await page.locator("[data-openui-devtools-auto-mount]").count(), 0);
  const scripts = await page.locator("script[src]").evaluateAll(nodes => nodes.map(node => node.getAttribute("src")!));
  // Route chunks loaded on demand must meet the same rules as the entry script.
  for (const script of [...scripts, ...loadedScripts]) {
    const source = await (await page.request.get(new URL(script, root).href)).text();
    assert(!source.includes('process.env["NODE_ENV"]'), "Dev bundle must not reference a Node-only global");
    assert(!source.includes("cdn.jsdelivr.net/npm/@openuidev/devtools"), "Devtools must not enter the browser bundle");
  }

  await composer.fill("Alice home draft");
  const dictate = page.getByRole("button", { name: "Dictate message" });
  const finish = page.getByRole("button", { name: "Stop and transcribe" });
  await dictate.hover();
  await page.mouse.down();
  await finish.waitFor();
  await page.mouse.up();
  await page.getByRole("button", { name: "Cancel dictation" }).click();
  assert.equal(await composer.inputValue(), "Alice home draft");
  await page.locator('input[type="file"]').setInputFiles({ name: "alice-private.txt", mimeType: "text/plain", buffer: Buffer.from("Alice private file") });
  await page.getByRole("button", { name: "Chat 1", exact: false }).click();
  await page.getByRole("article", { name: "Assistant response in progress" }).waitFor();
  await page.getByRole("note").filter({ hasText: "Could not sync this message to Telegram." }).waitFor();
  const comparison = page.getByRole("table", { name: "Downtown Bellevue, WA · Quick picks", exact: true });
  await comparison.waitFor();
  assert.equal(await comparison.locator("tbody tr").count(), 4);
  assert.equal(await comparison.locator("td").count(), 16);
  assert(await page.getByText("Restaurant comparison fallback", { exact: true }).isVisible());
  assert.equal(await page.evaluate(() => Reflect.get(window, "leaked")), undefined);
  // Unchanged polls are revalidated with 304 and keep the rendered history; a later in-place edit still appears.
  const revalidated = historyNotModified;
  for (let attempt = 0; historyNotModified === revalidated; attempt++) {
    assert.ok(attempt < 50, "History polling never revalidated with If-None-Match");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await page.waitForTimeout(100);
  }
  assert(await page.getByText("Restaurant comparison fallback", { exact: true }).isVisible());
  savedText = "A saved message, edited after it was first shown";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.getByText(savedText, { exact: true }).waitFor();
  // Live tool calls use the finished-response renderer with readable names.
  const live = page.getByRole("article", { name: "Assistant response in progress" });
  // Collapsed, the chain names the running step; expanded, it lists that call.
  await live.locator(".chain-label", { hasText: "Search the web" }).waitFor();
  await live.locator("button.chain-trigger").click();
  await live.locator(".tool-call-name", { hasText: "Search the web" }).waitFor();
  await live.getByText("Running", { exact: true }).waitFor();
  assert.equal(await live.getByText("web_search", { exact: true }).count(), 0);
  // Opening the chat in a focused tab acknowledges only the newest rendered stored message, for this account.
  await page.waitForFunction(() => !document.querySelector(".chat-thread.is-unread"));
  assert.deepEqual(reads.filter(read => read.userId === 1001), [{ userId: 1001, threadId: fixtureUuid(1), messageId: 284 }]);
  // Failed sends retain their files and retry identity when the conversation unmounts.
  holdSend = deferred<Route>();
  await composer.fill("Recover this failed message");
  await page.locator('input[type="file"]').setInputFiles({ name: "recover-me.txt", mimeType: "text/plain", buffer: Buffer.from("Recover these original bytes") });
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const failedSend = await holdSend.promise;
  const formFor = async (route: Route) => {
    const body = route.request().postDataBuffer();
    assert.ok(body);
    return new Request(route.request().url(), { method: "POST", headers: route.request().headers(), body: new Uint8Array(body) }).formData();
  };
  const original = await formFor(failedSend);
  await json(failedSend, { error: "Upload failed. Please retry." }, 500);
  await page.getByRole("alert").filter({ hasText: "Upload failed. Please retry." }).waitFor();
  await composer.fill("A newer unsent draft");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Chat 1", exact: false }).click();
  await page.locator('[data-pending="failed"]').waitFor({ timeout: 5_000 });
  assert.equal(await page.getByText("recover-me.txt", { exact: true }).count(), 1);
  assert.equal(await composer.inputValue(), "A newer unsent draft");
  holdSend = deferred<Route>();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  const retrySend = await holdSend.promise;
  const retried = await formFor(retrySend);
  assert.equal(retried.get("requestId"), original.get("requestId"));
  assert.equal(retried.get("text"), "Recover this failed message");
  const recoveredFile = retried.get("files");
  assert.ok(recoveredFile instanceof File);
  assert.equal(recoveredFile.name, "recover-me.txt");
  assert.equal(await recoveredFile.text(), "Recover these original bytes");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Chat 1", exact: false }).click();
  await page.locator('[data-pending="sending"]').waitFor();
  await json(retrySend, { error: "Retry failed after navigation." }, 500);
  holdSend = undefined;
  await page.getByRole("alert").filter({ hasText: "Retry failed after navigation." }).waitFor();
  await page.getByRole("button", { name: "Discard message", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Chat 1", exact: false }).click();
  await composer.waitFor();
  assert.equal(await page.getByText("recover-me.txt", { exact: true }).count(), 0);
  assert.equal(await page.locator('[data-pending="failed"]').count(), 0);
  assert.equal(await composer.inputValue(), "A newer unsent draft");
  // Completion in another view releases upload bytes while preserving pending display metadata.
  holdSend = deferred<Route>();
  await composer.fill("Upload completed away from chat");
  await page.locator('input[type="file"]').setInputFiles({ name: "completed.txt", mimeType: "text/plain", buffer: Buffer.from("Already uploaded bytes") });
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const completedSend = await holdSend.promise;
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await json(completedSend, { turnId: 3, messageId: 285, queued: true });
  holdSend = undefined;
  await page.getByRole("button", { name: "Chat 1", exact: false }).click();
  const confirmed = page.locator('[data-pending="sent"]');
  await confirmed.waitFor();
  assert.equal(await confirmed.getByText("completed.txt", { exact: true }).count(), 1);
  assert.equal(await confirmed.getByText("Upload completed away from chat", { exact: true }).count(), 1);
  assert.equal(await confirmed.getByRole("button").count(), 0);
  // Real MediaRecorder bytes go to transcription alone. Edits made while waiting survive.
  await composer.fill("Alice");
  await dictate.click();
  await page.locator(".chat-recording-time").filter({ hasNotText: "0:00" }).waitFor();
  transcription = deferred<Route>();
  await finish.click();
  const processing = page.locator(".chat-composer-field .chat-voice-status");
  await processing.getByText("Transcribing…", { exact: true }).waitFor();
  await processing.locator("svg").waitFor();
  const recording = await transcription.promise;
  assert.equal(recording.request().headers()["x-chat-request"], "1");
  assert.match(recording.request().headers()["content-type"]!, /^audio\/webm/);
  await detectAudioType(recording.request().postDataBuffer()!, "webm");
  await composer.fill("Прошу зробити завтра");
  await composer.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(6, 13));
  await composer.press("Enter");
  await json(recording, { text: "підготувати звіт" });
  transcription = undefined;
  await dictate.waitFor();
  assert.equal(await composer.inputValue(), "Прошу підготувати звіт завтра");
  // The next recording inserts at the new caret without replacing either side of the draft.
  await composer.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(18, 18));
  await dictate.click();
  await page.locator(".chat-recording-time").filter({ hasNotText: "0:00" }).waitFor();
  transcription = deferred<Route>();
  await finish.click();
  await processing.waitFor();
  await json(await transcription.promise, { text: "короткий" });
  transcription = undefined;
  await dictate.waitFor();
  assert.equal(await composer.inputValue(), "Прошу підготувати короткий звіт завтра");
  assert.equal(await composer.evaluate((node: HTMLTextAreaElement) => node.selectionStart), "Прошу підготувати короткий ".length);
  assert.equal(posts, 3);
  holdSend = deferred<Route>();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const pendingSend = await holdSend.promise;
  const sent = pendingSend.request().postDataJSON();
  assert.deepEqual(sent, { text: "Прошу підготувати короткий звіт завтра", requestId: sent.requestId });

  // A private 401 cannot race a successful logout back into an authenticated view.
  holdLogout = deferred<Route>();
  await signOut("Alice");
  const pendingLogout = await holdLogout.promise;
  const readsBefore = sessionReads;
  await page.evaluate(() => window.dispatchEvent(new Event("chat-session-expired")));
  assert.equal(sessionReads, readsBefore);
  userId = null;
  await json(pendingLogout, { authenticated: false, loginAvailable: true });
  holdLogout = undefined;
  await page.getByRole("link", { name: "Sign in with Telegram", exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith("chat-draft:"))), []);

  // Reauthenticate in the same document so a module-level Map cannot hide behind a reload.
  await recheck(1002);
  await json(pendingSend, { error: "Delayed Alice send failed." }, 500);
  holdSend = undefined;
  await page.getByRole("button", { name: "Chat 1", exact: false }).click();
  await composer.waitFor();
  assert.equal(await composer.inputValue(), "");
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  assert.equal(await composer.inputValue(), "");
  assert.equal(await page.getByText("alice-private.txt", { exact: true }).count(), 0);
  assert(!JSON.stringify(await page.evaluate(() => ({ ...sessionStorage }))).includes("Alice"));

  // A late new-chat response cannot queue or auto-send the previous user's draft.
  await recheck(1001);
  holdCreate = deferred<Route>();
  await composer.fill("Alice queued first message");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const pendingCreate = await holdCreate.promise;
  await signOut("Alice");
  await page.getByRole("link", { name: "Sign in with Telegram", exact: true }).waitFor();
  await recheck(1002);
  const bobUrl = page.url();
  await json(pendingCreate, thread(20, 1001), 201);
  holdCreate = undefined;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(page.url(), bobUrl);
  assert.equal(posts, 4);
  assert.equal(await composer.inputValue(), "");

  // A completed fork must not navigate the next user's workspace either.
  await recheck(1001);
  await page.getByRole("button", { name: "Chat 1", exact: false }).click();
  await page.getByRole("button", { name: "Chat actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Fork chat", exact: true }).click();
  holdFork = deferred<Route>();
  await page.getByRole("button", { name: "Fork chat", exact: true }).click();
  const pendingFork = await holdFork.promise;
  // The modal keeps the account menu inert; session expiration exercises the same revocation.
  await recheck(1002);
  const beforeFork = page.url();
  await json(pendingFork, thread(30, 1001), 201);
  holdFork = undefined;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(page.url(), beforeFork);
  assert.equal(await page.getByRole("button", { name: "Chat 30", exact: false }).count(), 0);

  // Another tab can replace the cookie while this document still belongs to Alice.
  await recheck(1001);
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  await composer.fill("Alice draft before another tab changed accounts");
  userId = 1002;
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await account("Bob").waitFor();
  assert.equal(await composer.inputValue(), "");
  assert.equal(posts, 4);

  // A Ukrainian new chat uses the same recorder and keeps silence out of the draft.
  settings.set(1002, { language: "uk", timeZone: null, timezoneOffsetMinutes: null, streaming: true, cloudActivity: false, memoryEnabled: true });
  await page.reload();
  await page.getByRole("button", { name: "Продиктувати повідомлення" }).click();
  await page.locator(".chat-recording-time").filter({ hasNotText: "0:00" }).waitFor();
  transcription = deferred<Route>();
  await page.getByRole("button", { name: "Зупинити й розшифрувати" }).click();
  await processing.getByText("Розпізнаємо мовлення…").waitFor();
  await json(await transcription.promise, { error: "No speech was recognized in the audio." }, 422);
  await page.getByRole("alert").filter({ hasText: "Не вдалося розпізнати мовлення" }).waitFor();
  assert.equal(await page.getByRole("textbox", { name: "Повідомлення", exact: true }).inputValue(), "");
  assert.equal(posts, 4);

  // Edit an interrupted multi-select response, then try to attach an oversized file.
  settings.delete(1002);
  maxFileBytes = 8;
  const reply = { text: "Red, dark, Blue", questionId: 284, questionAnswers: ["Red, dark", "Blue"], requestId: "retry_my_question" };
  const threadId = fixtureUuid(1);
  await page.evaluate(({ reply, threadId }) => {
    sessionStorage.setItem(`chat-draft:1002:pending:${threadId}`, JSON.stringify([reply]));
  }, { reply, threadId });
  await page.goto(`${root}?thread=${threadId}`);
  await page.locator('[data-pending="failed"]').getByRole("button", { name: "Edit", exact: true }).click({ timeout: 5000 });
  assert.equal(await composer.inputValue(), reply.text);
  await page.locator('input[type="file"]').setInputFiles({ name: "large.txt", mimeType: "text/plain", buffer: Buffer.alloc(9) });
  await page.locator(".chat-composer-problem").waitFor({ timeout: 3000 });
  assert.equal(await page.locator(".chat-file-chip").count(), 0);
  holdSend = deferred<Route>();
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  const answer = await raceWithAbort(holdSend.promise, AbortSignal.timeout(5000));
  assert.deepEqual(answer.request().postDataJSON(), reply);
  await json(answer, { turnId: 15, messageId: 285, queued: false }, 201);

  assert.deepEqual(errors, []);
  assert.deepEqual(remoteRequests, []);
  console.log(`Chat browser smoke passed (${development ? "development" : "production"}): real HTTP bundle, no process global/CDN, deep-link sign-in, text-only dictation, failed-send navigation/retry/files, live draft, logout race, user-scoped drafts/files, late send/create/fork callbacks, changed account assertion, 304 history revalidation${development ? "" : ", workspace chunk retry"}`);
} finally {
  server.kill("SIGTERM");
  await stopped;
  await browser.close();
}

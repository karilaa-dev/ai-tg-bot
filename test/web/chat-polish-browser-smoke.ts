import { fixtureUuid } from "./uuid-fixtures.js";
import assert from "node:assert/strict";
import path from "node:path";
import { chromium, type Route } from "playwright-core";
import type { ChatHistory, ChatSettings } from "../../src/web/chat-types.js";
import { deferred } from "../helpers/async.js";
import { raceWithAbort } from "../../src/files/cancel.js";

function interceptAnswer() {
  const first = deferred<Route>();
  let held: Route | undefined;
  let closed = false;
  return {
    hold(route: Route) {
      if (closed || held) return route.abort();
      held = route;
      first.resolve(route);
    },
    async during(click: () => Promise<void>, inspect: (route: Route) => Promise<void>) {
      try {
        await click();
        await inspect(await raceWithAbort(first.promise, AbortSignal.timeout(10_000)));
      } catch (error) {
        await held?.abort().catch(() => {});
        throw error;
      } finally {
        closed = true;
      }
    },
  };
}

process.env.TZ = "UTC";
const browser = await chromium.launch({ headless: true });
const { server, development } = await import("./chat-preview.js");
const root = server.url.href;
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "UTC" });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.clock.install();
  const errors: string[] = [];
  const remote: string[] = [];
  let loadedTranscript = false;
  const requests: { path: string; method: string; user: string | undefined; write: string | undefined }[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", request => {
    if (!request.url().startsWith(root) && !request.url().startsWith("blob:")) remote.push(request.url());
    const url = new URL(request.url());
    if (/^\/message-view-[a-z0-9]+\.js$/.test(url.pathname)) loadedTranscript = true;
    if (url.pathname.startsWith("/api/")) requests.push({ path: url.pathname + url.search, method: request.method(), user: request.headers()["x-chat-user"], write: request.headers()["x-chat-request"] });
  });
  // Put real usage data in the response, so its absence in the UI is meaningful.
  await page.route(`**/api/chat/threads/${fixtureUuid(1)}/messages*`, async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const history: ChatHistory = await response.json();
    if (!Array.isArray(history.messages)) return route.fulfill({ response, json: history });
    for (const message of history.messages) if (message.role === "assistant") message.usage = {
      inputTokens: 1200, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1600,
      estimatedCacheReadTokens: 0, estimatedCacheWriteTokens: 0,
      reasoningTokens: 0, cacheReadRatio: 0, recordedTurns: 1, missingUsageTurns: 0, unpricedTurns: 0,
      estimatedCostUsd: 12.34, fastModeCalls: 0, standardModeCalls: 1, unknownFastModeCalls: 0,
      cacheReadReportedCalls: 1, cacheWriteReportedCalls: 1, cacheReadUnreportedCalls: 0, cacheWriteUnreportedCalls: 0,
      aggregateUsageEntries: 0, models: [], modelCalls: 1,
    };
    await route.fulfill({ response, json: history });
  });
  await page.goto(new URL("/chat/", root).href);
  await page.getByRole("button", { name: "Account: Alice Morgan", exact: true }).waitFor();
  const homeInput = page.locator(".chat-composer-input");
  const inputHeight = () => homeInput.evaluate(input => input.clientHeight);
  const singleLine = await inputHeight();
  await homeInput.fill("Первая строка\n第二行\nThird line");
  assert(await inputHeight() > singleLine, "The composer grows to fit multiple lines");
  await homeInput.fill("Line\n".repeat(30));
  assert(await homeInput.evaluate(input => input.clientHeight <= 240 && input.scrollHeight > input.clientHeight && getComputedStyle(input).overflowY === "auto"));
  await homeInput.fill("入力中");
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    await homeInput.dispatchEvent("keydown", { key: "Enter", code: "Enter", ...ime });
  }
  assert.equal(await homeInput.inputValue(), "入力中");
  assert.equal(requests.some(item => item.path === "/api/chat/threads" && item.method === "POST"), false);
  await homeInput.fill("");
  assert.equal(await inputHeight(), singleLine, "The empty composer shrinks back to one line");
  const sidebar = page.locator(".chat-sidebar");
  await page.locator(".chat-recents a").nth(2).waitFor();
  assert.equal(await page.locator(".chat-recents a").count(), 3);
  assert.match(await sidebar.locator(".chat-thread-preview").first().innerText(), /route notes/);
  for (const list of [sidebar, page.locator(".chat-recents")]) {
    const preview = list.locator(".chat-thread-preview").first();
    assert.equal(await preview.locator("strong").textContent(), "14 km");
    assert.equal(await preview.locator("em").textContent(), "second day");
    assert.equal(await preview.locator("a, img, p").count(), 0);
  }
  await homeInput.fill("Keep this draft");
  // Drag an actual disk file across page elements, out of the window, then back in.
  const session = await page.context().newCDPSession(page);
  const drag = (type: "dragEnter" | "dragOver" | "dragCancel" | "drop", x: number) => session.send("Input.dispatchDragEvent", {
    type, x, y: 200, data: { items: [], files: [path.resolve("test/fixtures/video/pattern.webm")], dragOperationsMask: 1 },
  });
  await drag("dragEnter", 700);
  await drag("dragOver", 80);
  await page.locator(".chat-drop").waitFor();
  await drag("dragOver", -50);
  await page.locator(".chat-drop").waitFor({ state: "detached" });
  await drag("dragEnter", 700);
  await page.locator(".chat-drop").waitFor();
  await drag("dragCancel", 700);
  await page.mouse.move(710, 201);
  await page.locator(".chat-drop").waitFor({ state: "detached" });
  assert.equal(await page.locator(".chat-file-chip").count(), 0);
  await drag("dragEnter", 700);
  await drag("dragOver", 700);
  await drag("drop", 700);
  await session.detach();
  await sidebar.locator(".chat-thread").first().drop({ files: { name: "second.txt", mimeType: "text/plain", buffer: Buffer.from("From the desktop") } });
  assert.deepEqual(await page.locator(".chat-file-chip-name").allTextContents(), ["pattern.webm", "second.txt"]);
  assert.equal(await homeInput.inputValue(), "Keep this draft");
  assert.equal(await page.locator(".chat-drop").count(), 0);
  assert.equal(requests.some(item => item.path === "/api/chat/threads" && item.method === "POST"), false);
  await page.getByRole("button", { name: "Remove pattern.webm" }).click();
  await page.getByRole("button", { name: "Remove second.txt" }).click();
  await homeInput.fill("");
  await page.getByRole("button", { name: "Collapse chats" }).click();
  await page.getByRole("button", { name: "Open chats", exact: true }).click();
  for (const label of ["Today", "Yesterday", "Previous 7 days", "Last 30 days"]) {
    await sidebar.getByRole("list", { name: label, exact: true }).waitFor();
  }
  await sidebar.getByRole("button", { name: "Show more", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll(".chat-thread").length === 30);
  await sidebar.getByRole("button", { name: "Show more", exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll(".chat-thread").length === 36);
  assert.equal(await sidebar.getByRole("button", { name: "Show more", exact: true }).count(), 0);
  assert(await sidebar.locator(".chat-thread-group").count() > 4, "Older chats have calendar month groups");
  const rows = await sidebar.locator(".chat-thread").evaluateAll(items => items.map(row => {
    const title = row.querySelector(".chat-thread-title")!;
    const dot = row.querySelector(".chat-unread-dot");
    const time = row.querySelector("time");
    return { title: title.textContent, first: title.previousElementSibling === null,
      dot: Boolean(dot), dotBeforeTime: !dot || !time || dot.getBoundingClientRect().right <= time.getBoundingClientRect().left,
      sr: row.querySelector(".sr-only")?.textContent ?? "" };
  }));
  for (const row of rows) {
    assert(row.first, `${row.title}: no origin icon before the title`);
    assert.doesNotMatch(row.sr, /started in Telegram|started on the web/);
    assert.equal(row.dot, row.sr.includes("unread"), `${row.title}: blue dot only when unread`);
    assert(row.dotBeforeTime);
  }
  assert.deepEqual(rows.filter(row => row.dot).map(row => row.title).sort(), ["Compare two laptop options"]);

  if (!development) assert.equal(loadedTranscript, false, "Home does not load the transcript renderer");
  await sidebar.getByRole("button", { name: /Planning the autumn trip/ }).click();
  assert.equal(new URL(page.url()).pathname, "/chat/", "Opening a conversation stays inside the installed app");
  const reply = page.locator('article[data-role="assistant"]').filter({ hasText: "Here's a starting point" });
  await reply.getByRole("group", { name: "Response actions", exact: true }).waitFor();
  if (!development) assert.equal(loadedTranscript, true);
  assert.equal(await page.getByText("Assistant", { exact: true }).count(), 0);
  assert.equal(await page.getByText("Usage", { exact: true }).count(), 0);
  assert.equal(await page.locator(".message-usage").count(), 0);
  assert(!(await reply.innerText()).includes("12.34"));
  const actions = reply.getByRole("group", { name: "Response actions", exact: true });
  assert(await reply.evaluate(article => {
    const footer = article.querySelector("footer");
    return footer && [...article.querySelectorAll(".chat-prose, .chat-openui, .chat-attachments")].every(content => footer.getBoundingClientRect().top >= content.getBoundingClientRect().bottom - 1);
  }), "Copy/fork actions render below all reply content");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async () => { throw new DOMException("Clipboard blocked", "NotAllowedError"); },
    } });
  });
  await actions.getByRole("button", { name: "Copy", exact: true }).click();
  await actions.getByRole("button", { name: "Copy failed" }).waitFor();
  await page.getByRole("button", { name: "Chat actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Fork chat", exact: true }).waitFor();
  assert.deepEqual(await page.getByRole("menuitem").evaluateAll(items => items.map(item => item.getAttribute("aria-label"))), ["Fork chat", "Compact context", "Schedule…"]);
  await page.keyboard.press("Escape");
  // One chain line with the reply's duration opens reasoning and calls in the order they happened.
  const chain = reply.getByRole("button", { name: "Worked for 32s", exact: true });
  assert.equal(await chain.getAttribute("aria-expanded"), "false");
  // A collapsed chain is shrink-wrapped; its chevron must still sit inside the hover box.
  assert(await chain.evaluate(button => button.querySelector(".chain-chevron")!.getBoundingClientRect().right <= button.getBoundingClientRect().right - 4),
    "Collapsed chain chevron stays inside its button");
  await chain.click();
  await reply.locator(".tool-call-name").first().waitFor();
  assert.deepEqual(await reply.locator(".tool-call-name").allTextContents(), ["Search the web", "Run a command"]);
  assert.deepEqual(await reply.locator(".chain-step").evaluateAll(steps => steps.map(step => step.getAttribute("data-kind"))), ["reasoning", "tool", "reasoning", "tool", "reasoning"]);
  assert.equal(await reply.locator(".chain-panel").getByText("web_search", { exact: true }).count(), 0);
  const bash = reply.locator('.tool-call[data-tool="bash"]');
  await bash.locator("summary").click();
  await bash.getByRole("heading", { name: "Command", exact: true }).waitFor();
  assert.equal(await bash.getByRole("region", { name: "bash code", exact: true }).innerText(), "python3 -c 'print(7 * 2)'  ");
  await page.evaluate(() => {
    navigator.clipboard.writeText = async value => { document.body.dataset.clipboard = value; };
  });
  await bash.getByRole("button", { name: "Copy code" }).first().click();
  await bash.getByRole("button", { name: "Copied" }).waitFor();
  assert.equal(await page.locator("body").getAttribute("data-clipboard"), "python3 -c 'print(7 * 2)'  ");
  await page.evaluate(() => { Reflect.deleteProperty(navigator, "clipboard"); delete document.body.dataset.clipboard; });
  await bash.getByRole("heading", { name: "Output", exact: true }).waitFor();
  const cancelled = page.locator('article[data-role="assistant"]').filter({ has: page.getByRole("button", { name: "Stopped after 26s", exact: true }) });
  await cancelled.locator(".chain-trigger").click();
  await cancelled.getByText("Cancelled", { exact: true }).waitFor();
  assert.equal(await cancelled.locator("footer").count(), 0);
  const picture = page.getByRole("img", { name: "Map of the two-day lakeside route", exact: true });
  await picture.waitFor();
  await picture.evaluate(async image => { if (!(image instanceof HTMLImageElement)) throw new Error("Expected loaded OpenUI image"); await image.decode(); });
  assert((await picture.getAttribute("src"))?.startsWith("blob:"));
  const images = requests.filter(request => request.path.includes(`/files/${fixtureUuid(502)}`));
  assert(images.length > 0 && images.every(request => request.path === `/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(502)}?mode=auto` && request.method === "GET" && request.user === "1001"));
  console.log("PASS: groups/paging, source dots, no labels/usage, reply actions, nested tools/cancellation, scoped OpenUI image");

  // Freeze only browser time: Enter must start the search without the 250 ms debounce.
  const heldSearch = deferred<Route>();
  await page.route("**/api/chat/threads?**", route => {
    if (new URL(route.request().url()).searchParams.get("q") === "spinach") { heldSearch.resolve(route); return; }
    return route.continue();
  });
  await page.getByRole("button", { name: "Search chats", exact: true }).click();
  const palette = page.getByRole("dialog", { name: "Search chats", exact: true });
  const search = palette.getByRole("combobox");
  await search.waitFor();
  // Use the browser's own clock, with room for command delivery, so clock drift cannot make the target stale.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 60_000));
  const beforeSearch = page.url();
  await search.press("ArrowDown");
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
    await search.dispatchEvent("keydown", { key: "Enter", code: "Enter", ...ime });
    assert(await palette.isVisible(), "Confirming an IME candidate must not open a search result");
    assert.equal(page.url(), beforeSearch);
  }
  await search.fill("spinach");
  const submitted = page.waitForRequest(request => new URL(request.url()).searchParams.get("q") === "spinach");
  await search.press("Enter");
  await submitted;
  const pendingSearch = await heldSearch.promise;
  assert.equal(page.url(), beforeSearch);
  assert(await palette.isVisible());
  assert(await palette.locator(".chat-search-item").evaluateAll(items => items.length > 0 && items.every(item => item.getAttribute("aria-disabled") === "true" || item.hasAttribute("data-disabled"))), "Pending results cannot be selected");
  const pagesBefore = page.context().pages().length;
  await search.press("Control+Enter");
  assert.equal(page.context().pages().length, pagesBefore);
  assert.equal(page.url(), beforeSearch);
  await page.clock.resume();
  await pendingSearch.continue();
  const bodyMatch = palette.getByRole("option", { name: /Weekly grocery list/ });
  await bodyMatch.waitFor();
  await bodyMatch.click();
  await page.getByRole("heading", { name: "Weekly grocery list", exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("thread"), fixtureUuid(2));
  // Telegram-origin chats never display unread status or send web acknowledgements.
  await page.waitForFunction(() => [...document.querySelectorAll(".chat-thread")].some(row => row.textContent?.includes("Weekly grocery list") && !row.querySelector(".chat-unread-dot")));
  const acks = requests.filter(request => request.path === `/api/chat/threads/${fixtureUuid(2)}/read`);
  assert.equal(acks.length, 0);
  assert(acks.every(request => request.method === "POST" && request.write === "1" && request.user === "1001"));
  assert.equal(requests.filter(request => request.path === `/api/chat/threads/${fixtureUuid(1)}/read`).length, 0, "Already-read chats are not acknowledged again");
  await page.unroute("**/api/chat/threads?**");
  // A native question can be answered from either client. Hide old choices as soon as a reply is sent.
  const choices = page.locator(".chat-question-choices");
  const messagesPath = `**/api/chat/threads/${fixtureUuid(2)}/messages`;
  const dismissed = await context.newPage();
  let replies = 0;
  dismissed.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith(`/threads/${fixtureUuid(2)}/messages`)) replies++;
  });
  await dismissed.goto(page.url());
  const prompt = dismissed.locator(".chat-question-choices");
  await prompt.getByRole("button", { name: "Your own answer" }).click();
  await prompt.getByRole("textbox").fill("Unsent");
  await prompt.getByRole("button", { name: "Decline", exact: true }).click();
  await prompt.waitFor({ state: "detached" });
  await dismissed.reload();
  await dismissed.locator(".chat-transcript").getByText("The list is ready.", { exact: true }).waitFor();
  assert.equal(await dismissed.getByText(/Want me to remind you/).count(), 0);
  assert.equal(replies, 0);
  await dismissed.close();
  const heldAnswer = interceptAnswer();
  let answerPosts = 0;
  await page.route(messagesPath, route => {
    if (route.request().method() !== "POST") return route.continue();
    answerPosts++;
    return heldAnswer.hold(route);
  });
  await heldAnswer.during(() => choices.getByRole("button", { name: "No reminder", exact: true }).click(), async answer => {
    assert.match(answer.request().postData() ?? "", /No reminder/);
    await choices.waitFor({ state: "hidden" });
    await answer.continue();
  });
  await page.locator('article[data-role="user"][data-message-id]').filter({ hasText: "No reminder" }).waitFor();
  assert.equal(answerPosts, 1);
  await page.unroute(messagesPath);
  assert.equal(await choices.count(), 0);
  console.log("PASS: native question choices send a single answer and disappear before acknowledgement");
  // This query matches message bodies in all 32 older chats, requiring remote pagination.
  await page.getByRole("button", { name: "Search chats", exact: true }).click();
  await search.fill("Saved");
  await palette.getByRole("option", { name: /Trip budget spreadsheet/ }).waitFor();
  for (const count of [30, 32]) {
    await palette.locator(".chat-search-more").scrollIntoViewIfNeeded();
    await page.waitForFunction(expected => document.querySelectorAll(".chat-search-item").length === expected, count);
  }
  assert.equal(await palette.getByRole("option").count(), 32);
  await search.press("Escape");
  console.log("PASS: immediate Enter flushes debounce, pending results reject normal/modifier Enter, body matches and search paging");

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("combobox", { name: "Language", exact: true }).click();
  const savedLanguage = page.waitForResponse(response => response.url().endsWith("/api/chat/settings") && response.request().method() === "PATCH");
  await page.getByRole("option", { name: "Русский", exact: true }).click();
  assert.equal((await savedLanguage).status(), 200);
  await page.getByRole("heading", { name: "Настройки", exact: true }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "Настройки", exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), "ru");
  const persisted: ChatSettings = await (await page.request.get(new URL("/api/chat/settings", root).href)).json();
  assert.equal(persisted.language, "ru");
  const telegramLanguage = async (language: ChatSettings["language"]) => {
    const response = await page.request.post(new URL("/__preview/settings", root).href, { data: { language } });
    assert.equal(response.status(), 200);
    // Focus refresh is throttled for two seconds; virtual time avoids a real wait.
    await page.clock.fastForward(2_100);
    const refresh = page.waitForResponse(response => response.url().endsWith("/api/chat/settings") && response.request().method() === "GET");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await refresh;
    await page.waitForFunction(expected => document.documentElement.lang === expected, language);
  };
  await page.getByRole("combobox", { name: "Язык", exact: true }).click();
  const savedUkrainian = page.waitForResponse(response => response.url().endsWith("/api/chat/settings") && response.request().method() === "PATCH");
  await page.getByRole("option", { name: "Українська", exact: true }).click();
  assert.equal((await savedUkrainian).status(), 200);
  await page.reload();
  await page.getByRole("heading", { name: "Налаштування", exact: true }).waitFor();
  assert.equal(await page.locator("html").getAttribute("lang"), "uk");
  await telegramLanguage("en");
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
  console.log("PASS: Ukrainian and Russian settings persist through reload and mounted settings follow simulated Telegram language changes");

  // Without a saved time zone the chat asks once, proposing this device's named zone rather than a bare offset.
  const west = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "America/Los_Angeles" });
  west.setDefaultTimeout(10_000);
  west.on("pageerror", error => errors.push(error.message));
  await west.goto(root);
  const zonePrompt = west.getByRole("region", { name: "Set your time zone", exact: true });
  await zonePrompt.getByText(/^This device is set to America\/Los_Angeles, where it's \d{1,2}:\d{2} [AP]M \(UTC−[78]\)\./).waitFor();
  await zonePrompt.getByRole("button", { name: "Not now", exact: true }).click();
  await zonePrompt.waitFor({ state: "detached" });
  await west.reload();
  await west.getByRole("button", { name: "Account: Alice Morgan", exact: true }).waitFor();
  assert.equal(await zonePrompt.count(), 0, "Not now is remembered on this device");
  await west.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.startsWith("chat-zone-prompt-dismissed:")) localStorage.removeItem(key); });
  await west.reload();
  const savedZone = west.waitForResponse(response => response.url().endsWith("/api/chat/settings") && response.request().method() === "PATCH");
  await zonePrompt.getByRole("button", { name: "Use America/Los_Angeles", exact: true }).click();
  assert.deepEqual((await savedZone).request().postDataJSON(), { timeZone: "America/Los_Angeles" });
  await zonePrompt.getByText("Time zone set to America/Los_Angeles.", { exact: false }).first().waitFor();
  const zoned: ChatSettings = await (await west.request.get(new URL("/api/chat/settings", root).href)).json();
  assert.equal(zoned.timeZone, "America/Los_Angeles");
  assert.ok(zoned.timezoneOffsetMinutes === -420 || zoned.timezoneOffsetMinutes === -480, "The named zone carries its current offset");
  await west.close();
  console.log("PASS: a missing time zone is asked for once, Not now persists, and the device's named zone saves");

  await page.getByRole("button", { name: "Memories", exact: true }).click();
  await page.getByText("53 saved notes", { exact: true }).waitFor();
  assert.equal(await page.locator(".memory-list > li").count(), 50);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Delete note #52", exact: true }).waitFor();
  await page.getByText("Page 2 of 2", { exact: true }).waitFor();
  assert.equal(await page.locator(".memory-list > li").count(), 3);
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await page.getByRole("button", { name: "Delete note #0", exact: true }).waitFor();
  let failDelete = true;
  const heldDelete = deferred<Route>();
  await page.route("**/api/chat/memories/0", route => {
    assert.equal(route.request().method(), "DELETE");
    if (failDelete) { failDelete = false; return route.abort("failed"); }
    heldDelete.resolve(route);
  });
  await page.getByRole("button", { name: "Delete note #0", exact: true }).click();
  const removal = page.getByRole("dialog");
  await removal.getByRole("button", { name: "Delete", exact: true }).click();
  await removal.getByText("Could not delete this memory.", { exact: true }).waitFor();
  await telegramLanguage("ru");
  await removal.getByRole("heading", { name: "Удалить это воспоминание?", exact: true }).waitFor();
  await removal.getByText("Не удалось удалить воспоминание.", { exact: true }).waitFor();
  assert.equal(await removal.getByText("Could not delete this memory.", { exact: true }).count(), 0);
  await removal.getByRole("button", { name: "Удалить", exact: true }).click();
  const pendingDelete = await heldDelete.promise;
  await telegramLanguage("en");
  await pendingDelete.continue();
  await page.getByText("Memory deleted.", { exact: true }).waitFor();
  await page.getByText("52 saved notes", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Delete note #0", exact: true }).count(), 0);
  await telegramLanguage("ru");
  await page.getByText("Воспоминание удалено.", { exact: true }).waitFor();
  assert.equal(await page.getByText("Memory deleted.", { exact: true }).count(), 0);
  const refreshedMemories = page.waitForResponse(response => new URL(response.url()).pathname === "/api/chat/memories");
  await page.getByRole("button", { name: "Обновить", exact: true }).click();
  await refreshedMemories;
  await page.getByText("52 сохранённые записи", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Удалить запись №0", exact: true }).count(), 0);
  console.log("PASS: memory paging and zero-ID deletion; mounted errors, in-flight success, and existing notices follow the current locale");

  // Any file type uploads; live tool calls update in place while their sections stay expanded (Russian UI).
  await sidebar.getByRole("button", { name: /Planning the autumn trip/ }).click();
  const composer = page.getByRole("textbox", { name: "Сообщение", exact: true });
  await composer.waitFor();
  const uploads = [
    { name: "photos.zip", mimeType: "application/zip", buffer: Buffer.from("PK\u0003\u0004") },
    { name: "setup.exe", mimeType: "application/x-msdownload", buffer: Buffer.from("MZ") },
    { name: "clip.mov", mimeType: "video/quicktime", buffer: Buffer.from("moov") },
    { name: "report.doc", mimeType: "application/msword", buffer: Buffer.from("\u00d0\u00cf\u0011\u00e0") },
    { name: "notes", mimeType: "", buffer: Buffer.from("plain") },
  ];
  await page.locator('input[type="file"]').setInputFiles(uploads.slice(0, 2));
  await page.locator(".chat-viewport").drop({ files: uploads.slice(2) });
  assert.equal(await page.locator('input[type="file"]').getAttribute("accept"), null);
  for (const upload of uploads) await page.locator(".chat-file-chip").filter({ hasText: upload.name }).waitFor();
  assert.equal(await page.locator(".chat-file-chip").count(), uploads.length);
  assert.equal(await page.locator(".chat-composer-problem").count(), 0);
  await composer.fill("Проверь эти файлы");
  await page.getByRole("button", { name: "Отправить сообщение", exact: true }).click();
  const uploadMessage = page.locator('article[data-role="user"]').filter({ hasText: "Проверь эти файлы" });
  const uploadToggle = uploadMessage.getByRole("button", { name: /5 файлов/ });
  assert.equal(await uploadToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await uploadMessage.locator(".file-card").count(), 0);
  await uploadToggle.click();
  for (const upload of uploads) await uploadMessage.locator(".file-card").filter({ hasText: upload.name }).waitFor();
  await uploadToggle.click();
  assert.equal(await uploadMessage.locator(".file-card").count(), 0);
  const live = page.locator('article[data-live="true"]');
  const liveTrigger = live.locator("button.chain-trigger");
  await liveTrigger.waitFor({ timeout: 6_000 });
  assert.equal(await liveTrigger.getAttribute("aria-expanded"), "false", "Live steps start collapsed");
  await liveTrigger.click();
  const searchCall = live.locator('.tool-call[data-tool="web_search"]');
  await searchCall.locator(".tool-call-name").filter({ hasText: "Поиск в интернете" }).waitFor();
  await searchCall.locator("summary").click();
  await searchCall.getByText("Выполняется", { exact: true }).waitFor();
  await searchCall.getByRole("heading", { name: "Аргументы", exact: true }).waitFor();
  await searchCall.getByText("Выполнено", { exact: true }).waitFor({ timeout: 8_000 });
  assert(await searchCall.evaluate(node => (node as HTMLDetailsElement).open), "Expanded call stays open across live snapshots");
  await searchCall.getByRole("heading", { name: "Результат", exact: true }).waitFor();
  const commandCall = live.locator('.tool-call[data-tool="bash"]');
  await commandCall.locator(".tool-call-name").filter({ hasText: "Выполнение команды" }).waitFor();
  await commandCall.locator("summary").click();
  await commandCall.getByText("day 1", { exact: false }).waitFor();
  await commandCall.getByText("Выполнено", { exact: true }).waitFor({ timeout: 8_000 });
  assert(await commandCall.evaluate(node => (node as HTMLDetailsElement).open));
  assert.match(await commandCall.innerText(), /day 3/);
  assert.equal(await live.locator(".chain-trigger").getAttribute("aria-expanded"), "true");
  await page.locator('article[data-role="assistant"]').filter({ hasText: "Вы написали: «Проверь эти файлы»" }).waitFor({ timeout: 10_000 });
  assert.equal(await page.locator('article[data-live="true"]').count(), 0);
  console.log("PASS: arbitrary file types upload; live tool calls show friendly Russian names and update while expanded");

  // Mobile: the sidebar only shows unread dots; reading on a phone clears the dot.
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "ru-RU" });
  const mobileErrors: string[] = [];
  const mobileReads: string[] = [];
  mobile.on("pageerror", error => mobileErrors.push(error.message));
  mobile.on("request", request => { if (request.url().endsWith("/read")) mobileReads.push(new URL(request.url()).pathname); });
  await mobile.goto(root);
  const mobileSearch = mobile.getByRole("button", { name: "Поиск по чатам", exact: true });
  await mobileSearch.click();
  await mobile.getByRole("dialog", { name: "Поиск по чатам" }).waitFor();
  await mobile.keyboard.press("Escape");
  await mobile.getByRole("dialog", { name: "Поиск по чатам" }).waitFor({ state: "hidden" });
  await mobile.getByRole("button", { name: "Открыть чаты", exact: true }).first().click();
  const laptop = mobile.locator(".chat-thread").filter({ hasText: "Compare two laptop options" });
  await laptop.locator(".chat-unread-dot").waitFor();
  const grocery = mobile.locator(".chat-thread").filter({ hasText: "Weekly grocery list" });
  await grocery.locator(".chat-thread-title:first-child").waitFor();
  assert.equal(await grocery.locator(".chat-unread-dot").count(), 0, "Read state is shared with the other tab");
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await mobile.waitForTimeout(500);
  await laptop.click();
  await mobile.getByRole("heading", { name: "Compare two laptop options", exact: true }).waitFor();
  if (!mobileReads.length) await mobile.waitForRequest(request => request.url().endsWith(`/api/chat/threads/${fixtureUuid(3)}/read`), { timeout: 5_000 });
  assert.deepEqual(mobileReads, [`/api/chat/threads/${fixtureUuid(3)}/read`]);
  await mobile.getByRole("button", { name: "Открыть чаты", exact: true }).first().click();
  await laptop.waitFor();
  assert.equal(await laptop.locator(".chat-unread-dot").count(), 0);
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await mobile.waitForTimeout(500);

  await laptop.click();
  const compact = async () => {
    await mobile.getByRole("button", { name: "Действия с чатом", exact: true }).click();
    await mobile.getByRole("menuitem", { name: "Сжать контекст", exact: true }).click();
    await mobile.getByRole("dialog").getByRole("button", { name: "Сжать", exact: true }).click();
  };
  await compact();
  await mobile.locator('.chat-thread-action[data-state="running"]').waitFor();
  await mobile.waitForFunction(() => document.querySelector(".chat-thread-action-time")?.textContent !== "0:00");
  await mobile.getByRole("button", { name: "Действия с чатом", exact: true }).click();
  assert.equal(await mobile.getByRole("menuitem", { name: "Сжать контекст", exact: true }).getAttribute("aria-disabled"), "true");
  await mobile.reload();
  await mobile.locator('.chat-thread-action[data-state="running"]').waitFor();
  await mobile.locator('.chat-thread-action[data-state="succeeded"]').waitFor({ timeout: 8_000 });
  const elapsed = await mobile.locator(".chat-thread-action-time").innerText();
  assert.match(elapsed, /^0:0[5-9]$/);
  await mobile.reload();
  await mobile.getByText("Контекст сжат", { exact: true }).waitFor();
  assert.equal(await mobile.locator(".chat-thread-action-time").innerText(), elapsed);
  await compact();
  await mobile.getByText("Сжатие пока не нужно", { exact: true }).waitFor();
  await mobile.getByText("Контекст только что сжат. Подождите минуту и продолжите общение.", { exact: true }).waitFor();
  assert.equal(await mobile.locator('.chat-thread-action[data-state="succeeded"]').count(), 1);
  assert(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  console.log("PASS: compaction action timer, refresh during work, saved duration, and repeat guard in the mobile Russian chat");

  assert.deepEqual(mobileErrors, []);
  await mobile.close();
  console.log("PASS: mobile Russian sidebar without origin labels, unread dot cleared after viewing");

  // Exercise real touch targets, paging, multi-select and free text in a single async request.
  const quiz = await browser.newPage({ viewport: { width: 320, height: 740 }, hasTouch: true });
  quiz.setDefaultTimeout(10_000);
  const quizPath = `/api/chat/threads/${fixtureUuid(3)}/messages`;
  const posts: { questionId: number; requestId: string; text: string }[] = [];
  const failedSubmit = interceptAnswer();
  let promptId: number | undefined;
  let retrying = false;
  await quiz.route(`**${quizPath}*`, async route => {
    if (route.request().method() === "POST") {
      posts.push(route.request().postDataJSON());
      if (posts.length === 1) return failedSubmit.hold(route);
      if (!retrying || posts.length > 2) return route.abort();
      return route.continue();
    }
    if (retrying && posts.length === 2) return route.continue();
    const response = await route.fetch();
    if (response.status() !== 200) return route.fulfill({ response });
    const json: ChatHistory = await response.json();
    const last = json.messages.findLast(message => message.role !== "system");
    if (last?.role === "assistant") {
      promptId ??= last.id;
      // Older transcripts have a separate acknowledgement after the form.
      json.messages.push({ ...last, id: last.id + 1, text: "Отправил ещё 4 вопроса 🎵 Жду ответы!" });
      Object.assign(last, { text: "Текст для истории", questionId: last.id, questionAsync: true, questionItems: [
        { title: "Любишь сюрпризы?", choices: [{ label: "Да" }, { label: "Смотря какие", description: "Зависит от ситуации" }] },
        { title: "Какие сюрпризы тебе нравятся? 😊", multiple: true,
          choices: ["🎁 Неожиданные подарки", "✈️ Спонтанные путешествия", "💌 Приятные сообщения"].map(label => ({ label })) },
        { title: "Куда поедем?", choices: [] },
        { title: "Насколько хочешь поехать?", choices: Array.from({ length: 10 }, (_, i) => ({ label: String(i + 1) })) },
      ] });
    }
    await route.fulfill({ response, json });
  });
  await quiz.goto(`${root}?thread=${fixtureUuid(3)}`);
  const card = quiz.locator(".chat-question-choices");
  const button = (name: RegExp) => card.getByRole("button", { name });
  await button(/Смотря какие/).waitFor();
  assert.equal(await quiz.getByText("Текст для истории").count(), 0);
  assert.equal(await quiz.getByText(/Жду ответы/).count(), 0);
  assert.equal(await card.getByText("Зависит от ситуации").count(), 1);
  await button(/Смотря какие/).tap();
  await button(/подарки/).tap();
  await button(/путешествия/).tap();
  assert(await card.evaluate(node => node.scrollWidth <= node.clientWidth && [...node.querySelectorAll("button")].every(b => b.clientHeight >= 44)));
  await button(/Далее/).tap();
  await card.getByRole("textbox").fill("Киото");
  await button(/Назад/).tap();
  assert.equal(await card.locator('[aria-pressed="true"]').count(), 2);
  await button(/Далее/).tap();
  assert.equal(await card.getByRole("textbox").inputValue(), "Киото");
  await button(/Далее/).tap();
  await button(/^9$/).tap();
  assert.equal(await card.locator(".chat-question-scale button").count(), 10);
  assert(await card.evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.equal(posts.length, 0);
  await failedSubmit.during(() => button(/Отправить/).tap(), async failed => {
    await card.waitFor({ state: "hidden" });
    await failed.fulfill({ status: 503, json: { error: "Temporary failure" } });
  });
  await card.waitFor({ state: "visible" });
  assert.equal(await button(/^9$/).getAttribute("aria-pressed"), "true");
  await button(/Назад/).tap();
  assert.equal(await card.getByRole("textbox").inputValue(), "Киото");
  await button(/Далее/).tap();
  assert.equal(posts.length, 1);
  retrying = true;
  const [accepted] = await Promise.all([
    quiz.waitForResponse(response => response.url().endsWith(quizPath) && response.request().method() === "POST" && response.ok(), { timeout: 10_000 }),
    button(/Отправить/).tap(),
  ]);
  const { messageId } = await accepted.json();
  assert.ok(Number.isSafeInteger(messageId));
  const savedAnswers = quiz.locator('article[data-role="user"][data-message-id]').filter({ hasText: "Киото" });
  await savedAnswers.waitFor();
  assert.equal(await savedAnswers.getAttribute("data-message-id"), String(messageId));
  assert.equal(await savedAnswers.count(), 1);
  assert.equal(posts.length, 2);
  assert.ok(promptId);
  assert.equal(posts[0].questionId, promptId);
  assert.equal(posts[1].questionId, promptId);
  assert.ok(posts[0].requestId);
  assert.deepEqual(posts[1], posts[0]);
  assert.equal(await quiz.locator('article[data-pending]').count(), 0);
  assert.match(posts[0].text, /Смотря какие[\s\S]*подарки, ✈️ Спонтанные путешествия[\s\S]*Киото[\s\S]* — 9/);
  await quiz.unrouteAll({ behavior: "wait" });
  await quiz.close();
  console.log("PASS: touch answers stay grouped until submission, including multiple choices and custom text");

  assert(requests.filter(request => request.path.startsWith("/api/chat/") && !request.path.startsWith("/api/chat/session")).every(request => request.user === "1001"));
  assert(requests.filter(request => ["DELETE", "PATCH"].includes(request.method)).every(request => request.write === "1"));
  assert(!requests.some(request => request.path.includes("/usage")));
  assert.deepEqual(remote, []);
  assert.deepEqual(errors, []);
  await page.unrouteAll({ behavior: "wait" });
  await page.close();
  console.log(`Chat polish browser smoke passed (${development ? "development" : "production"})`);
} finally {
  await browser.close();
  await server.stop(true);
}

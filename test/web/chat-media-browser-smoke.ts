import { fixtureUuid } from "./uuid-fixtures.js";
import assert from "node:assert/strict";
import path from "node:path";
import tailwind from "bun-plugin-tailwind";
import { deferred } from "../helpers/async.js";
import { audioFixture } from "../helpers/audio.js";
import { chromium } from "playwright-core";
import openUiBrowserPlugin from "../../scripts/openui-browser-plugin.js";
import type { ChatHistory, ChatThread } from "../../src/web/chat-types.js";
import type { WebMessage } from "../../src/web/types.js";

// The actual chat client and renderers, with a local authenticated API and an enforced server file limit.
const build = await Bun.build({ entrypoints: ["src/web/client/index.html"], target: "browser", minify: true,
  define: { "process.env.NODE_ENV": '"production"' }, plugins: [tailwind, openUiBrowserPlugin] });
if (!build.success) throw new AggregateError(build.logs, "Chat media fixture build failed");
const assets = new Map(build.outputs.map(output => [`/${path.basename(output.path)}`, output]));
const html = build.outputs.find(output => output.path.endsWith(".html"));
assert(html);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAHgAAABICAIAAACyfKYoAAADKUlEQVR42u3XR3baUBTG8buwjE2T4LmA0E6yA+OWzNJ7770X94J7L3u4GWSQBYQTHRTMZ8fmSboY557zG+vd7z8CujDKSgBdHGUlgC6NsRJAl8dYCaAr46wE0NVxVgLo2gQrAXR9gpUAujHJSgDdnGQlgG5NsRJAt6dYCaA706wE0N1pVgLo3gwrAXR/hpUAejDLSgA9nGUlgB7NsRJAj+dYCaAnVVYC6GmVlQB6Ns9KAD2fZyWAXiywEkAvF1gJoFeLrATQ60VWAujNEisB9HaJlQB6t8xKAL1fZiWAPqywEkAfV1gJoE+rrATQ51VWAujLGisB9HWNlQD6ts5KAH1fZyWARjdY2I+fvxrJH9CWvTS2wTKa+iKxS9qyl8Y3OVFH9kVJn9SWvTSxyUmw6IsSuq0te2lyi2MUS18U75Ft2UtTWxxdQn1RLNe2ZS9Nb3MUFk86/Sbk9huLL0S8WXiv329qaGabLVi8l2vo2xg6ZPFNu+Nl9gZ9QzS7w8dn07diQg5wQb5iU7ylFYnuLVdMjQ9oboePZPFetqFvq6FDFu8eZ04Se4O+oQNCV3f5MHZ9Q9FDBwpWxf+xK8a9XsV4+xMfGnp+l5tYvJcZMFmQAw5wQR4UGljchgOj7/UGTKMy8AEt7HHA7vdWLXFAJrR17ppwaZS9pf2JWwi9uMdR+rYltKmzuNxub61vyDJ0S++lB00gA7IgBxzggjwoAAMS+n9UHDQl4IEy8AG11PfEhu6ui6tvSCJ0atAEOih0lOJ9DX0lQqeGTJM0yIAsyAEHuCAPCsCAbtBTd3TfIRMqghLwQBn44G/oriET6OjQZ85Wo0sqdJi4Q0PHEvcwsYXuGjZNUiANMiALcsABLsiDAjB/JNr3gOLDJuCBMvBBp4YWrtzYWkOf8NAjpkkKpEEGZEEOOMAFeVAAZqRNoUdMjQfKwAedGlq+dVD5fwxtRIqHfSOHPmeapEAaZEAW5IADXJAHBWBAd108v6PPmVAJeKAMfHDaQod6QC/oA0WgoTsu9HnTJAXSIAOyIAcc4II8KAADukEP6AV9oAhKwANl4AMNraFPV+jfNCfbk4IrgtIAAAAASUVORK5CYII=", "base64");
const fileIndices = [168, 169, 170, 171];
const gallery = `root = Stack([Grid([${fileIndices.map(index => `Image("file:${fixtureUuid(index)}", "Restaurant ${index}", "Bellevue")`).join(",")}])])`;
let source = gallery;
// "shared" adds a separate ordinary message with the same file, the only remaining second view of a gallery image.
type RecoveryScenario = { name: string; view: "ordinary" | "gallery" | "shared"; failure: "temporary" | "oversized" | "disabled" | "sandbox"; trigger: "gallery" | "attachment" };
let recovery: RecoveryScenario | null = null;
let completeRecovery: ReturnType<typeof deferred<void>> | null = null;
let historyRevision = 0;
let userId: number | null = 1001;
let active = 0;
let maxActive = 0;
let rejected = 0;
let firstBackoff = true;
let slow = false;
const requests: { user: string | null; fileId: string; url: string; method: string }[] = [];
const profile = (id: number) => ({ id, name: id === 1001 ? "Alice" : "Bob", username: null });
const thread = (id: string): ChatThread => ({ id, userId: userId ?? 1001, title: id === fixtureUuid(157) ? "Bellevue gallery" : "Other conversation", origin: "web", topicId: null,
  parentThreadId: null, forkPointMessageId: null, archived: false, lastActivity: 1, activity: null, unread: false, lastMessageId: id === fixtureUuid(157) ? 320 : null });
const attachment = (index: number) => ({ id: fixtureUuid(index), name: `restaurant-${index}.png`, size: recovery?.failure === "oversized" ? 3 * 1024 * 1024 : png.length, mimeType: "image/png", kind: "image" as const, caption: null });
const message = (id: number, text: string): WebMessage => ({ id, threadId: fixtureUuid(157), role: "assistant", text, thinking: null, createdAt: 1, attachments: [] });
const history = (id: string): ChatHistory => ({ user: { ...profile(userId ?? 1001), lastActivity: 1, threadCount: 2 }, thread: thread(id), chain: [],
  messages: id !== fixtureUuid(157) ? [] : [{ ...message(291, recovery ? `Recovery revision ${historyRevision}` : "Four Bellevue restaurant photographs."),
    openui: recovery ? recovery.view !== "ordinary" ? `root = Stack([Image("file:${fixtureUuid(168)}", "Restaurant 168", "Bellevue")])` : undefined : source,
    attachments: (recovery ? [168] : fileIndices).map(attachment) },
    ...recovery?.view === "shared" ? [{ ...message(292, "The same photograph as an ordinary attachment."), attachments: [attachment(168)] }] : [],
    ...Array.from({ length: 20 }, (_, index) => message(300 + index, `Later message ${index}.\n\nA paragraph that keeps the older gallery outside the current viewport.`)),
    message(320, "Latest conversation message.")], draft: null, olderCursor: null, newerCursor: null, autoLoadMaxBytes: recovery?.failure === "disabled" ? 0 : 2 * 1024 * 1024, maxFileBytes: 50 * 1024 * 1024 });
const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  const url = new URL(request.url);
  const asset = assets.get(url.pathname);
  if (asset) return new Response(asset);
  if (url.pathname === "/api/chat/session") {
    if (request.method === "DELETE") userId = null;
    return Response.json(userId === null ? { authenticated: false, loginAvailable: true } : { authenticated: true, user: profile(userId), botUsername: "fixture_bot", admin: false });
  }
  if (url.pathname.startsWith("/api/chat/")) {
    if (userId === null || request.headers.get("X-Chat-User") !== String(userId)) return Response.json({ error: "Session ended" }, { status: 401 });
    if (url.pathname === "/api/chat/settings") return Response.json({ language: "en", timeZone: null, timezoneOffsetMinutes: null, streaming: true, cloudActivity: false, memoryEnabled: true });
    if (url.pathname === "/api/chat/avatar") return new Response(null, { status: 204 });
    if (url.pathname === "/api/chat/threads") return Response.json({ items: [thread(fixtureUuid(157)), thread(fixtureUuid(158))], nextOffset: null });
    if (url.pathname.endsWith("/messages")) { historyRevision++; return Response.json(history(url.pathname.split("/")[4]!)); }
    if (url.pathname.endsWith("/read")) return Response.json({ readMessageId: 320, unread: false });
    if (url.pathname.includes("/files/")) {
      const fileId = url.pathname.split("/").at(-1)!;
      requests.push({ user: request.headers.get("X-Chat-User"), fileId, url: url.pathname + url.search, method: request.method });
      if (recovery) {
        if (url.searchParams.get("mode") === "auto") {
          return recovery.failure === "sandbox" ? Response.json({ code: "sandbox_consent_required" }, { status: 409 })
            : Response.json({ error: recovery.failure === "temporary" ? "Temporary error" : "Load this attachment manually." }, { status: recovery.failure === "temporary" ? 502 : 413 });
        }
        if (recovery.failure === "sandbox") {
          assert.equal(request.method, "POST", "A sandbox requires explicit approval");
          assert.equal(url.searchParams.get("sandbox"), "start");
          assert.equal(request.headers.get("X-Conversation-Sandbox-Consent"), "start");
          assert.equal(request.headers.get("X-Chat-Request"), "1");
        } else {
          assert.equal(request.method, "GET");
          assert.equal(url.searchParams.has("sandbox"), false);
        }
        assert(completeRecovery, "Explicit load is held until the test refreshes history");
        await completeRecovery.promise;
        return new Response(png, { headers: { "Content-Type": "image/png" } });
      }
      if (active >= 1) { rejected++; return Response.json({ error: "Your previous file is still loading." }, { status: 429, headers: { "Retry-After": "0.1" } }); }
      active++; maxActive = Math.max(active, maxActive);
      await Bun.sleep(slow ? 1_000 : 120);
      active--;
      if (fileId === fixtureUuid(170) && firstBackoff) { firstBackoff = false; return Response.json({ error: "Temporary busy" }, { status: 429, headers: { "Retry-After": "0.1" } }); }
      return new Response(png, { headers: { "Content-Type": "image/png" } });
    }
    return Response.json({ error: "Unexpected fixture request" }, { status: 404 });
  }
  return new Response(html, { headers: { "Content-Type": "text/html" } });
} });

if (process.argv.includes("--preview")) {
  console.log(`Chat media preview: ${server.url}?thread=${fixtureUuid(157)}`);
} else {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, hasTouch: true });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      const created: string[] = []; const revoked: string[] = [];
      const create = URL.createObjectURL.bind(URL); const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = value => { const url = create(value); created.push(url); return url; };
      URL.revokeObjectURL = value => { revoked.push(value); revoke(value); };
      Reflect.set(window, "mediaBlobs", { created, revoked });
    });
    await page.goto(`${server.url}?thread=${fixtureUuid(157)}`);
    await page.getByText("Latest conversation message.", { exact: true }).waitFor();
    const viewport = page.locator(".chat-viewport");
    await page.waitForTimeout(300);
    assert.equal(requests.length, 0, "No blob fetch for gallery or ordinary previews before first visibility");
    const top = () => viewport.evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
    await top();
    const images = page.locator('.chat-openui img');
    await page.waitForFunction(() => [...document.querySelectorAll('.chat-openui img')].filter(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0).length === 4);
    assert.equal(await images.count(), 4);
    const tabs = page.getByRole("tablist", { name: "Photos" });
    assert.equal(await tabs.getByRole("tab").count(), 4);
    await tabs.getByRole("tab").first().focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await tabs.getByRole("tab").nth(1).getAttribute("aria-selected"), "true");
    assert.equal(await page.getByRole("tabpanel").locator("img").getAttribute("alt"), `Restaurant ${fileIndices[1]}`);
    const viewer = page.getByRole("dialog", { name: "Image preview" });
    const openPhoto = page.getByRole("tabpanel").getByRole("button", { name: "Open image — Restaurant 169", exact: true });
    const picture = viewer.locator("img");
    const bounds = () => picture.evaluate(image => image.getBoundingClientRect().toJSON());
    const zoomIn = viewer.getByRole("button", { name: "Zoom in" });
    const zoomOut = viewer.getByRole("button", { name: "Zoom out" });
    const rotate = viewer.getByRole("button", { name: "Rotate clockwise" });
    const reset = viewer.getByRole("button", { name: "Reset zoom and rotation" });
    await openPhoto.click({ timeout: 3000 });
    await viewer.waitFor({ timeout: 3000 });
    assert.equal(await viewer.locator("img").getAttribute("alt"), "Restaurant 169");
    await picture.click();
    const fitted = await bounds();
    assert(fitted.width > fitted.height && fitted.top > 60);
    await zoomIn.click();
    const enlarged = await bounds();
    assert(enlarged.width > fitted.width);
    await page.mouse.move(720, 500);
    await page.mouse.down();
    await page.mouse.move(620, 500);
    await page.mouse.up();
    assert((await bounds()).left < enlarged.left, "Dragging pans an enlarged picture");
    await zoomOut.click();
    assert.deepEqual(await bounds(), fitted);
    await picture.hover();
    await page.mouse.wheel(0, -200);
    await page.waitForFunction(width => document.querySelector(".image-viewer img")!.getBoundingClientRect().width > width, fitted.width, { timeout: 3000 });
    await reset.click();
    assert.deepEqual(await bounds(), fitted);
    await rotate.click();
    const rotated = await bounds();
    assert(rotated.height > rotated.width && rotated.top >= 0 && rotated.bottom <= 1000);
    await picture.click();
    assert(await viewer.isVisible(), "The rotated picture stays open when clicked");
    await page.mouse.down();
    await page.mouse.move(rotated.left - 10, 500);
    await page.mouse.up();
    assert(await viewer.isVisible(), "A drag from the photo into the margin does not close it");
    await page.mouse.click(rotated.left - 10, 500);
    await viewer.waitFor({ state: "hidden", timeout: 3000 });
    await openPhoto.click();
    await picture.waitFor();
    assert.deepEqual(await bounds(), fitted, "Reopening restores the fitted orientation");
    await rotate.click();
    await zoomIn.click();
    await viewer.locator("a[download]").focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await viewer.locator("a[download]").getAttribute("download"), "restaurant-170.png");
    await picture.waitFor();
    assert.deepEqual(await bounds(), fitted, "New slides open without the previous slide's zoom or rotation");
    await page.keyboard.press("End");
    assert.equal(await viewer.locator("a[download]").getAttribute("download"), "restaurant-171.png");
    await viewer.locator("a[download]").press("ArrowLeft");
    assert.equal(await viewer.locator("a[download]").getAttribute("download"), "restaurant-170.png");
    await viewer.getByRole("button", { name: "Previous photo" }).click();
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "hidden", timeout: 3000 });
    await page.getByRole("button", { name: "Previous photo" }).click();
    assert.equal(await tabs.getByRole("tab").first().getAttribute("aria-selected"), "true");
    assert.deepEqual(await page.locator(".chat-openui a[download]").evaluateAll(links => links.map(link => link.getAttribute("download"))), fileIndices.map(index => `restaurant-${index}.png`));
    assert.equal(await page.locator('[data-message-id="291"] .chat-attachments').count(), 0, "Images the generated view mounted have no duplicate attachment rows or empty container");
    assert.equal(rejected, 0, "Four images respect the per-user server limit");
    assert.equal(maxActive, 1);
    assert.equal(requests.length, 5, "Four images plus one automatic retry, without manual clicks");
    assert(requests.every(request => request.user === "1001" && request.method === "GET" && request.url.endsWith("?mode=auto")));
    await page.setViewportSize({ width: 340, height: 740 });
    await page.getByRole("button", { name: "Previous photo" }).click();
    const tabVisible = () => tabs.evaluate(strip => {
      const selected = strip.querySelector('[aria-selected="true"]')!.getBoundingClientRect();
      const bounds = strip.getBoundingClientRect();
      return selected.left >= bounds.left - 1 && selected.right <= bounds.right + 1;
    });
    assert.equal(await tabs.getByRole("tab").last().getAttribute("aria-selected"), "true");
    assert(await tabVisible(), "The photo arrow reveals the selected tab on a narrow screen");
    await tabs.getByRole("tab").last().press("Home");
    assert(await tabVisible());
    assert(await tabs.getByRole("tab").first().evaluate(tab => tab === document.activeElement));
    await page.setViewportSize({ width: 1440, height: 1000 });
    const originalUrls = await images.evaluateAll(images => images.map(image => image.getAttribute("src")));
    const open = async (title: string) => { await page.getByRole("button", { name: new RegExp(`^${title} `) }).click(); };
    await open("Other conversation");
    await open("Bellevue gallery");
    await page.getByText("Latest conversation message.", { exact: true }).waitFor();
    await top();
    await page.waitForFunction(() => document.querySelectorAll('.chat-openui img').length === 4);
    assert.equal(requests.length, 5, "Remount and navigation reuse cached bytes");
    assert.deepEqual(await images.evaluateAll(images => images.map(image => image.getAttribute("src"))), originalUrls);
    assert(await page.evaluate(() => { const blobs = Reflect.get(window, "mediaBlobs"); return blobs.revoked.length === 0; }), "Remount does not revoke cached URLs");

    // A valid but unreferenced definition must not hide its corresponding ordinary attachment.
    source = `root = Stack([Text("An ordinary reply")])\nunused = Image("file:${fixtureUuid(168)}", "Unused", "")`;
    await open("Other conversation"); await open("Bellevue gallery");
    await page.getByText("Latest conversation message.", { exact: true }).waitFor(); await top();
    const ordinary = page.locator(".chat-attachments .file-gallery");
    const thumbnails = ordinary.getByRole("tab");
    await ordinary.locator('[role="tab"] img').nth(3).waitFor();
    assert.equal(await thumbnails.count(), 4);
    assert.equal(await ordinary.locator(".image-frame").count(), 1, "Ordinary photos share a single viewer");
    assert.equal(await ordinary.locator("details").count(), 0, "Gallery photos have no details disclosure");
    assert.equal(await ordinary.locator(".attachment-image").evaluate(image => getComputedStyle(image).objectFit), "contain");
    await thumbnails.nth(2).click();
    const selectedFile = ordinary.locator("a[download]");
    assert.equal(await selectedFile.getAttribute("download"), "restaurant-170.png");
    assert.equal(await selectedFile.getAttribute("href"), originalUrls[2]);
    await ordinary.getByRole("button", { name: "Next photo" }).click();
    assert.equal(await selectedFile.getAttribute("download"), "restaurant-171.png");
    await page.setViewportSize({ width: 340, height: 740 });
    await ordinary.getByRole("button", { name: "Open image — restaurant-171.png", exact: true }).click({ timeout: 3000 });
    await viewer.waitFor({ timeout: 3000 });
    await viewer.getByText("4 / 4").waitFor({ timeout: 3000 });
    assert.equal(await viewer.locator("img").getAttribute("src"), originalUrls[3]);
    assert(await viewer.evaluate(dialog => dialog.matches(":modal") && dialog.clientWidth === innerWidth && dialog.clientHeight === innerHeight));
    await viewer.getByRole("button", { name: "Next photo" }).click();
    assert.equal(await viewer.locator("img").getAttribute("src"), originalUrls[0], "Wraps in place");
    const swipeLeft = () => picture.evaluate(image => {
      const touch = (clientX: number) => new Touch({ identifier: 1, target: image, clientX, clientY: 260 });
      image.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [touch(245)] }));
      image.dispatchEvent(new TouchEvent("touchend", { bubbles: true, changedTouches: [touch(70)] }));
    });
    await zoomIn.tap();
    await swipeLeft();
    assert.equal(await picture.getAttribute("src"), originalUrls[0], "Panning a zoomed photo does not advance the gallery");
    await reset.tap();
    await swipeLeft();
    assert.equal(await viewer.locator("a[download]").getAttribute("href"), originalUrls[1], "Swipe changes the download target");
    await viewer.getByRole("button", { name: "Close preview" }).click();
    await page.locator("dialog.image-viewer").waitFor({ state: "detached", timeout: 3000 });
    assert.equal(await thumbnails.nth(1).getAttribute("aria-selected"), "true", "Closing preserves the last viewed image");
    assert(await thumbnails.nth(1).evaluate(tab => tab === document.activeElement), "Focus follows the selected photo when its original trigger was removed");
    await ordinary.getByRole("button", { name: "Open image — restaurant-169.png", exact: true }).tap();
    await picture.tap();
    const mobile = await bounds();
    assert(mobile.top > 100);
    await page.touchscreen.tap(170, mobile.top - 20);
    await viewer.waitFor({ state: "hidden", timeout: 3000 });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await thumbnails.last().press("Home");
    assert.equal(await selectedFile.getAttribute("download"), "restaurant-168.png");
    assert.equal(await images.count(), 0);
    source = 'root = Stack([Image("https://invalid.example/pixel", "Unsafe", "")])';
    await open("Other conversation"); await open("Bellevue gallery");
    await page.getByText("Latest conversation message.", { exact: true }).waitFor(); await top();
    await ordinary.locator('[role="tab"] img').nth(3).waitFor();
    assert.equal(await page.getByLabel("Interactive response").count(), 0, "Invalid UI preserves ordinary image fallback");
    assert.equal(requests.length, 5);

    source = gallery;
    await open("Other conversation");
    await page.evaluate(() => {
      const create = document.createElement.bind(document);
      Object.defineProperty(document, "createElement", { configurable: true, value: (tagName: string, options?: ElementCreationOptions) => {
        if (tagName === "figure") throw new Error("Fixture image render failure");
        return create(tagName, options);
      } });
      Reflect.set(window, "restoreCreateElement", () => { document.createElement = create; });
    });
    await open("Bellevue gallery");
    await page.getByText("Latest conversation message.", { exact: true }).waitFor(); await top();
    await ordinary.locator('[role="tab"] img').nth(3).waitFor();
    assert.equal(await page.getByLabel("Interactive response").count(), 0, "Runtime UI errors restore ordinary image fallback");
    await page.evaluate(() => Reflect.get(window, "restoreCreateElement")());

    await page.getByRole("button", { name: /Account.*Alice/ }).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await page.getByRole("link", { name: "Sign in with Telegram", exact: true }).waitFor();
    assert(await page.evaluate(() => { const blobs = Reflect.get(window, "mediaBlobs"); return blobs.created.every((url: string) => blobs.revoked.includes(url)); }), "Logout revokes every cached and displayed object URL");
    assert.equal(await page.locator('img[src^="blob:"]').count(), 0);

    // Revalidate another account in this document, so a page reload cannot accidentally conceal cache leakage.
    userId = 2002;
    slow = true;
    await page.evaluate(() => window.dispatchEvent(new Event("chat-session-expired")));
    await page.getByRole("button", { name: /^Bellevue gallery / }).waitFor();
    await open("Bellevue gallery");
    await page.getByText("Latest conversation message.", { exact: true }).waitFor();
    const nextAccountRequest = page.waitForRequest(request => request.url().includes("/files/") && request.headers()["x-chat-user"] === "2002");
    await top(); await nextAccountRequest;
    assert.equal(await images.count(), 0, "New account cannot display prior account's cached blobs");
    await page.getByRole("button", { name: /Account.*Bob/ }).click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await page.getByRole("link", { name: "Sign in with Telegram", exact: true }).waitFor();
    await page.waitForTimeout(1_100);
    assert.equal(await page.locator('img[src^="blob:"]').count(), 0, "Late in-flight bytes after logout never render");
    assert(await page.evaluate(() => { const blobs = Reflect.get(window, "mediaBlobs"); return blobs.created.every((url: string) => blobs.revoked.includes(url)); }));
    assert.deepEqual(errors.filter(error => !error.includes("Fixture image render failure")), []);
    await page.close();

    // A manual download belongs to the selected file even if its panel unmounts before the bytes arrive.
    userId = 1001;
    const albumPage = await browser.newPage();
    albumPage.on("pageerror", error => errors.push(error.message));
    const album = albumPage.locator(".chat-attachments .file-gallery");
    const releasePhoto = deferred<void>();
    const photoUrl = `**/files/${fixtureUuid(168)}?mode=download`;
    await albumPage.route("**/messages*", route => {
      const data = history(fixtureUuid(157));
      data.messages[0]!.openui = undefined;
      return route.fulfill({ json: { ...data, autoLoadMaxBytes: 0 } });
    });
    await albumPage.route(photoUrl, async route => {
      await releasePhoto.promise;
      await route.fulfill({ body: png, contentType: "image/png" });
    });
    await albumPage.goto(`${server.url}?thread=${fixtureUuid(157)}`);
    const photoRequest = albumPage.waitForRequest(photoUrl);
    await album.getByRole("button", { name: "Download restaurant-168.png" }).click();
    await photoRequest;
    await album.getByRole("button", { name: "Next photo" }).click();
    await album.getByRole("button", { name: "Download restaurant-169.png" }).waitFor();
    const saving = albumPage.waitForEvent("download", { timeout: 5_000 });
    releasePhoto.resolve();
    const downloaded = await saving;
    assert.equal(downloaded.suggestedFilename(), "restaurant-168.png");
    assert.deepEqual(Buffer.from(await Bun.file(await downloaded.path()).arrayBuffer()), png);
    await album.getByRole("button", { name: "Previous photo" }).click();
    await album.getByRole("button", { name: "Open image" }).click({ timeout: 3000 });
    const manualPreview = albumPage.getByRole("dialog", { name: "Image preview" });
    await manualPreview.getByRole("button", { name: "Next photo" }).click();
    await manualPreview.getByRole("button", { name: "Load image" }).waitFor({ timeout: 3000 });
    await manualPreview.getByRole("button", { name: "Load image" }).press("Home");
    assert.equal(await manualPreview.locator("a[download]").getAttribute("download"), "restaurant-168.png");
    await albumPage.close();

    // The same document should look distinct on either side of a conversation.
    const filesContext = await browser.newContext();
    await filesContext.addInitScript(() => localStorage.setItem("chat-file-widths", '{"assistant":95,"user":90}'));
    const filesPage = await filesContext.newPage();
    const thinking = "Checking the uploaded model and its materials before exporting the final scene. ".repeat(4).trim();
    const documentFile = { ...attachment(180), kind: "file" as const, mimeType: "model/gltf-binary", name: "a-long-file-name-for-testing-the-compact-card.glb" };
    await filesPage.route("**/messages*", route => {
      const data = history(fixtureUuid(157));
      data.autoLoadMaxBytes = 0;
      data.messages = [
        { ...message(319, ""), attachments: [documentFile] },
        { ...message(320, "Check this file"), role: "user", attachments: [{ ...documentFile, id: fixtureUuid(181) }] },
      ];
      data.draft = { text: "", thinking };
      return route.fulfill({ json: data });
    });
    await filesPage.goto(`${server.url}?thread=${fixtureUuid(157)}`);
    const preview = filesPage.locator(".chain-preview");
    await preview.waitFor();
    for (const width of [1280, 320]) {
      await filesPage.setViewportSize({ width, height: 800 });
      // The desktop sidebar still occupies space until the media query change reaches React.
      if (width === 320) await filesPage.getByRole("button", { name: "Open chats", exact: true }).waitFor();
      const upload = filesPage.locator('[data-role="user"] .file-card');
      assert(await upload.getByRole("button", { name: "Load file" }).isVisible());
      assert(await upload.locator(".file-action-label").isHidden());
      assert(await upload.locator("strong").evaluate(name => {
        const base = name.querySelector("span")!;
        return base.scrollWidth > base.clientWidth && name.lastChild?.textContent === ".glb" &&
          name.clientHeight <= parseFloat(getComputedStyle(name).lineHeight) + 1;
      }), "Only the basename is truncated on a compact file card");
      assert(await filesPage.evaluate(() => {
        const user = document.querySelector('[data-role="user"] .file-card')!;
        const bubble = document.querySelector(".chat-bubble")!;
        const reply = document.querySelector('[data-role="assistant"] .file-card')!;
        const column = reply.closest("article")!.getBoundingClientRect();
        return user.getBoundingClientRect().right === bubble.getBoundingClientRect().right &&
          getComputedStyle(user).backgroundColor === getComputedStyle(bubble).backgroundColor &&
          reply.getBoundingClientRect().left === column.left &&
          user.clientWidth < reply.clientWidth && reply.getBoundingClientRect().width <= column.width &&
          [user, reply].every(card => card.scrollWidth <= card.clientWidth);
      }), `File cards fit and align with their sender at ${width}px`);
      assert(await preview.evaluate(node => {
        const article = node.closest("article")!;
        return node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === "ellipsis" &&
          article.querySelector(".chain-chevron")!.getBoundingClientRect().right <= article.getBoundingClientRect().right;
      }), `Long thinking preview leaves the expand control in the message at ${width}px`);
    }
    await filesPage.locator(".chain-trigger").click();
    assert.equal(await filesPage.locator(".chain-reasoning").innerText(), thinking);
    await filesPage.setViewportSize({ width: 1280, height: 800 });
    const settingsPage = await filesContext.newPage();
    await settingsPage.goto(`${server.url}?view=settings`);
    await settingsPage.locator("#settings-theme").waitFor();
    assert.equal(await settingsPage.getByRole("slider", { name: /^(AI|Your) files$/ }).count(), 0);
    await filesPage.waitForFunction(() =>
      Object.entries({ assistant: 60, user: 40 }).every(([role, percent]) => {
        const card = document.querySelector(`[data-role="${role}"] .file-card`)!;
        return Math.abs(card.getBoundingClientRect().width - card.closest("article")!.clientWidth * percent / 100) < 1;
      }));
    // Preview content stays out of the conversation. Loading a text file manually opens it directly.
    const toolsPage = await filesContext.newPage();
    toolsPage.setDefaultTimeout(6_000);
    let toolImageId = fixtureUuid(999);
    const variants: string[] = [];
    const documentText = 'PID    USER   COMMAND\n1      root   <script>alert("x")</script>\n' + "column ".repeat(12000);
    await toolsPage.route("**/messages*", route => {
      const data = history(fixtureUuid(157));
      data.autoLoadMaxBytes = 0;
      data.messages = [{ ...message(320, "I checked the image and attached the list."), toolActivity: {
        version: 1, omittedCalls: 0, reasoning: [], calls: [
          { id: "1", name: "view_image", status: "succeeded", args: null, result: { format: "json", text: '{"status":"completed"}', truncated: false },
            imageIds: [toolImageId], durationMs: 400 },
          { id: "2", name: "compact", status: "succeeded", args: { format: "json", text: "{}", truncated: false }, result: null, durationMs: 100 },
        ],
      }, attachments: [{ ...documentFile, name: "processes.txt", mimeType: "text/plain", size: documentText.length }] }];
      return route.fulfill({ json: data });
    });
    await toolsPage.route("**/files/**", route => route.fulfill({ contentType: "text/plain", body: documentText }));
    await toolsPage.route("**/tool-images/**", async route => {
      const variant = new URL(route.request().url()).pathname.split("/").at(-1)!;
      variants.push(variant);
      assert.equal(route.request().headers()["x-chat-user"], String(userId));
      const width = variant === "full" ? 720 : 120;
      return route.fulfill({ contentType: "image/webp", body: await new Bun.Image(png).resize(width).webp().buffer() });
    });
    await toolsPage.goto(`${server.url}?thread=${fixtureUuid(157)}`);
    await toolsPage.getByRole("button", { name: "Load file" }).click();
    const textWindow = toolsPage.getByRole("dialog", { name: "processes.txt" });
    await textWindow.waitFor();
    assert.equal(await textWindow.locator("pre").textContent(), documentText.slice(0, 65536));
    assert.equal(await textWindow.locator("script").count(), 0);
    assert.equal(await toolsPage.locator(".chat-message pre").count(), 0);
    await textWindow.getByText(/First 64 KiB/).waitFor();
    await toolsPage.keyboard.press("Escape");
    await toolsPage.setViewportSize({ width: 320, height: 740 });
    await toolsPage.getByRole("button", { name: "Text preview — processes.txt" }).click();
    await textWindow.waitFor();
    assert(await textWindow.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().width <= innerWidth));
    await textWindow.getByRole("button", { name: "Close preview" }).click();
    await textWindow.waitFor({ state: "hidden" });

    await toolsPage.locator(".chain-trigger").click();
    assert.equal(await toolsPage.locator(".tool-call summary").count(), 1);
    assert.deepEqual(variants, []);
    await toolsPage.locator(".tool-call summary").click();
    const thumb = toolsPage.locator(".tool-thumbnail img");
    await thumb.waitFor();
    assert.deepEqual(variants, ["thumbnail"]);
    assert.equal(await toolsPage.locator(".tool-payload").count(), 0);
    const box = (await thumb.boundingBox())!;
    assert(box.width <= 96 && box.height <= 80);
    assert(box.x >= (await toolsPage.locator(".tool-call summary").boundingBox())!.x + 24, "The thumbnail clears the tool timeline");
    await thumb.click();
    const large = toolsPage.locator(".image-viewer img");
    await large.waitFor();
    assert.equal(await large.evaluate(image => (image as HTMLImageElement).naturalWidth), 720);
    const currentFile = "Current file on the computer";
    const savedCopy = "Copy saved after viewing. It may differ from what the agent saw.";
    assert.equal(await toolsPage.getByText(currentFile).count() + await toolsPage.getByText(savedCopy).count(), 0);
    assert.deepEqual(variants, ["thumbnail", "full"]);
    await toolsPage.keyboard.press("Escape");
    await large.waitFor({ state: "hidden" });
    await toolsPage.locator(".tool-call summary").click();
    await thumb.waitFor({ state: "detached" });
    await toolsPage.locator(".tool-call summary").click();
    await thumb.waitFor();
    assert.deepEqual(variants, ["thumbnail", "full"], "Reopening uses the session cache");

    // A paired PC serves the original directly to the browser in encrypted chunks.
    const keys = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
    const key = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64");
    toolImageId = "pc-file-320-" + "a".repeat(64);
    const deviceRequests: string[] = [];
    let offline = false;
    let bytes = Buffer.from("invalid PNG");
    await toolsPage.route("**/tool-images/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      assert(url.pathname.endsWith("/thumbnail"), "A PC has no separate full image to fetch");
      assert.equal(request.headers()["x-chat-user"], String(userId));
      deviceRequests.push(request.method() + url.search);
      if (offline) return route.fulfill({ status: 409 });
      const headers = { "X-Karilaa-Computer": "1", "Cache-Control": "private, no-store" };
      if (request.method() === "HEAD") return route.fulfill({ headers });
      if (url.searchParams.get("mode") === "auto") {
        return route.fulfill({ status: 413, json: { error: "Load this attachment manually." } });
      }
      if (request.method() === "GET") {
        return route.fulfill({ headers, json: { key, session: crypto.randomUUID(), size: bytes.length, mime: "image/png" } });
      }
      assert.equal(request.method(), "POST");
      assert.equal(request.headers()["x-chat-request"], "1");
      const peer = await crypto.subtle.importKey("raw", Buffer.from(request.headers()["x-file-peer"]!, "base64"), "X25519", false, []);
      const shared = await crypto.subtle.deriveBits({ name: "X25519", public: peer }, keys.privateKey, 256);
      const input = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
      const aes = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: Buffer.from(request.headers()["x-file-session"]!),
        info: Buffer.from("ai-karilaa-file-v1/preview") }, input, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: Buffer.from("0/1") }, aes, bytes);
      return route.fulfill({ headers, body: Buffer.concat([iv, Buffer.from(cipher)]) });
    });
    await toolsPage.reload();
    await toolsPage.locator(".chain-trigger").click();
    assert.deepEqual(deviceRequests, []);
    await toolsPage.locator(".tool-call summary").click();
    await toolsPage.locator(".tool-pictures").getByText(currentFile).waitFor();
    await toolsPage.getByRole("button", { name: "Load image" }).click();
    const retryToolImage = toolsPage.locator(".tool-thumbnail").getByRole("button", { name: "Retry" });
    await retryToolImage.waitFor();
    assert.deepEqual(deviceRequests, ["GET?mode=auto", "GET?mode=download", "POST?mode=download"]);
    bytes = png;
    await retryToolImage.click();
    await thumb.waitFor();
    offline = true;
    await thumb.click();
    await retryToolImage.waitFor();
    assert.equal(deviceRequests.at(-1), "HEAD");
    assert.equal(await large.count(), 0, "A disconnected computer invalidates its thumbnail before opening");
    offline = false;
    await retryToolImage.click();
    await thumb.click();
    await large.waitFor();
    assert.equal(await large.getAttribute("src"), await thumb.getAttribute("src"));
    await toolsPage.locator(".image-viewer").getByText(currentFile).waitFor();
    assert.equal(await toolsPage.getByText(savedCopy).count(), 0);
    assert.deepEqual(deviceRequests.slice(-3), ["GET?mode=download", "POST?mode=download", "HEAD"]);
    const saved = toolsPage.waitForEvent("download");
    await toolsPage.locator(".image-viewer-save").click();
    assert.equal((await saved).suggestedFilename(), "preview-1.png");
    assert.deepEqual(deviceRequests.slice(-2), ["GET?mode=download", "POST?mode=download"], "Save fetches fresh PC bytes");
    await toolsPage.keyboard.press("Escape");
    await toolsPage.locator(".tool-call summary").click();
    await thumb.waitFor({ state: "detached" });
    await toolsPage.locator(".tool-call summary").click();
    await toolsPage.getByRole("button", { name: "Load image" }).waitFor();
    assert.equal(deviceRequests.at(-1), "GET?mode=auto", "Reopening never reuses decrypted PC blobs");

    // A historical post-view copy may not be the version the agent inspected.
    // Its caption stays visible even when the dialog covers the conversation.
    for (const kind of ["snapshot", "verified"]) {
      toolImageId = `pc-${kind}-320-` + "b".repeat(64);
      await toolsPage.reload();
      await toolsPage.locator(".chain-trigger").click();
      await toolsPage.locator(".tool-call summary").click();
      await toolsPage.getByRole("button", { name: "Load image" }).click();
      await thumb.waitFor();
      if (kind === "snapshot") await toolsPage.locator(".tool-pictures").getByText(savedCopy).waitFor();
      await thumb.click();
      await large.waitFor();
      assert.equal(await toolsPage.getByText(currentFile).count(), 0);
      if (kind === "snapshot") {
        const caption = toolsPage.locator(".image-viewer").getByText(savedCopy);
        await caption.waitFor();
        assert(await caption.evaluate(node => {
          const rect = node.getBoundingClientRect();
          return rect.top >= document.querySelector(".image-viewer-frame")!.getBoundingClientRect().bottom
            && rect.bottom <= innerHeight && node.scrollWidth <= node.clientWidth;
        }), "The copy notice fits below the image on a narrow screen");
      } else assert.equal(await toolsPage.getByText(savedCopy).count(), 0);
      await toolsPage.keyboard.press("Escape");
    }

    // Model a browser that leaves volume control to the hardware, as on iOS.
    const audioPage = await filesContext.newPage();
    await audioPage.addInitScript(() => {
      Object.defineProperty(HTMLMediaElement.prototype, "volume", { get: () => 1, set: () => {} });
    });
    const clip = audioFixture("mp3");
    await audioPage.route("**/messages*", route => {
      const data = history(fixtureUuid(157));
      data.messages = [{ ...message(320, "Listen"), attachments: [
        { ...documentFile, kind: "audio", name: "sample.mp3", mimeType: "audio/mpeg", size: clip.length },
      ] }];
      return route.fulfill({ json: data });
    });
    await audioPage.route("**/files/**", route => route.fulfill({ contentType: "audio/mpeg", body: clip }));
    await audioPage.goto(`${server.url}?thread=${fixtureUuid(157)}`);
    await audioPage.getByRole("button", { name: "Mute", exact: true }).click();
    assert.equal(await audioPage.getByRole("slider", { name: "Volume" }).count(), 0);
    assert(await audioPage.locator(".audio-player audio").evaluate((node: HTMLAudioElement) => node.muted));
    await audioPage.getByRole("button", { name: "Unmute" }).click();
    assert(await audioPage.locator(".audio-player audio").evaluate((node: HTMLAudioElement) => !node.muted));
    await filesContext.close();

    const recoveries: RecoveryScenario[] = [
      { name: "ordinary retry", view: "ordinary", failure: "temporary", trigger: "attachment" },
      { name: "ordinary consent", view: "ordinary", failure: "sandbox", trigger: "attachment" },
      { name: "gallery oversized retry", view: "gallery", failure: "oversized", trigger: "gallery" },
      { name: "shared gallery oversized retry", view: "shared", failure: "oversized", trigger: "gallery" },
      { name: "shared attachment oversized retry", view: "shared", failure: "oversized", trigger: "attachment" },
      { name: "gallery disabled auto retry", view: "gallery", failure: "disabled", trigger: "gallery" },
      { name: "shared attachment disabled auto retry", view: "shared", failure: "disabled", trigger: "attachment" },
      { name: "gallery consent", view: "gallery", failure: "sandbox", trigger: "gallery" },
      { name: "shared attachment consent", view: "shared", failure: "sandbox", trigger: "attachment" },
    ];
    for (const scenario of recoveries) {
      recovery = scenario;
      completeRecovery = deferred<void>();
      userId = 1001;
      slow = false;
      requests.length = 0;
      const recoveryPage = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      const failures: string[] = [];
      recoveryPage.on("requestfailed", request => { if (request.url().includes("/files/")) failures.push(request.failure()?.errorText ?? "File request failed"); });
      recoveryPage.on("pageerror", error => errors.push(error.message));
      const scrollTop = () => recoveryPage.locator(".chat-viewport").evaluate(element => { element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
      const refreshHistory = async () => {
        const next = historyRevision + 1;
        await recoveryPage.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
        await recoveryPage.getByText(`Recovery revision ${next}`, { exact: true }).waitFor();
        await recoveryPage.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      };
      await recoveryPage.goto(`${server.url}?thread=${fixtureUuid(157)}`);
      await recoveryPage.getByText("Latest conversation message.", { exact: true }).waitFor();
      await scrollTop();
      const trigger = recoveryPage.locator(scenario.trigger === "gallery" ? ".chat-openui" : ".chat-attachments");
      const button = trigger.getByRole("button", { name: scenario.failure === "sandbox" ? "Start sandbox and load" : scenario.trigger === "gallery" ? "Try again" : "Retry", exact: true });
      await button.waitFor();
      assert.deepEqual(requests.map(item => item.method + " " + item.url), [`GET /api/chat/threads/${fixtureUuid(157)}/files/${fixtureUuid(168)}?mode=auto`], `${scenario.name}: first request respects auto policy`);
      const manualRequest = recoveryPage.waitForRequest(request => request.url().includes(`/files/${fixtureUuid(168)}?mode=download`));
      await button.click();
      await manualRequest;
      await refreshHistory();
      assert.equal(requests.length, 2, `${scenario.name}: history refresh must not start another load`);
      assert.deepEqual(failures, [], `${scenario.name}: refresh/rerender must not cancel explicit recovery`);
      completeRecovery.resolve();
      await recoveryPage.waitForFunction(() => [...document.querySelectorAll('img[src^="blob:"]')].some(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0));
      const download = recoveryPage.locator(`${scenario.view === "gallery" ? ".chat-openui" : ".chat-attachments"} a[download="restaurant-168.png"]`);
      await download.waitFor();
      const url = await download.getAttribute("href");
      assert(url?.startsWith("blob:"));
      if (scenario.view === "ordinary") {
        await recoveryPage.getByRole("button", { name: "Open image" }).click();
        const single = recoveryPage.getByRole("dialog", { name: "Image preview" });
        assert.equal(await single.locator("img").getAttribute("src"), url);
        assert.equal(await single.locator(".image-viewer-nav").count(), 0);
        await recoveryPage.keyboard.press("Escape");
        await single.waitFor({ state: "hidden", timeout: 3000 });
      }
      if (scenario.view !== "ordinary") {
        assert.equal(await recoveryPage.locator('[data-message-id="291"] .chat-attachments').count(), 0, `${scenario.name}: the gallery image has no duplicate row`);
        assert.equal(await recoveryPage.locator(".chat-openui img").getAttribute("src"), url, `${scenario.name}: the gallery shows the recovered bytes`);
      }
      if (scenario.view === "shared") assert.equal(await recoveryPage.locator('[data-message-id="292"] .chat-attachments img').getAttribute("src"), url, `${scenario.name}: both consumers receive the same ready bytes`);
      assert.equal(await recoveryPage.getByRole("button", { name: /^(Try again|Retry|Start sandbox and load)$/ }).count(), 0, `${scenario.name}: neither view retains a stale error/consent prompt`);
      await refreshHistory();
      assert.equal(await download.getAttribute("href"), url, `${scenario.name}: refresh cannot demote ready data`);
      await recoveryPage.getByRole("button", { name: /^Other conversation / }).click();
      await recoveryPage.getByRole("button", { name: /^Bellevue gallery / }).click();
      await recoveryPage.getByText("Latest conversation message.", { exact: true }).waitFor();
      await scrollTop();
      await download.waitFor();
      assert.equal(await download.getAttribute("href"), url, `${scenario.name}: remount reuses manually recovered bytes`);
      assert.equal(requests.length, 2, `${scenario.name}: one automatic request and one explicit recovery only`);
      assert.equal(requests[1]?.method, scenario.failure === "sandbox" ? "POST" : "GET");
      assert(requests.every(request => request.user === "1001"));
      assert.deepEqual(failures, []);
      await recoveryPage.close();
    }
    assert.deepEqual(errors.filter(error => !error.includes("Fixture image render failure")), []);
    console.log(`Chat media browser smoke passed: first visibility, shared queue/cache, fallback and account isolation; ${recoveries.length} explicit recovery cases cover ordinary/gallery-only/shared 413, disabled auto, sandbox consent, inflight/ready history refresh, synchronized state and cached remounts`);
  } finally {
    await browser.close();
    await server.stop(true);
  }
}

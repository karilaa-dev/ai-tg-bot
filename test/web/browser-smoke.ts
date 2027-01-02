import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { checkPwaUpdate } from "./pwa-update-browser.js";
import type { WebHistory } from "../../src/web/types.js";
import type { AdminDevice } from "../../src/web/admin-types.js";
import { chromium, type BrowserContext } from "playwright-core";

/** Exercise both website routes with service workers disabled and a real HTTP cache. */
async function checkBrowserCache(signedIn: BrowserContext, origin: string, history: WebHistory) {
  const context = await browser.newContext({ serviceWorkers: "block", storageState: await signedIn.storageState() });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  const revalidated = new Set<string>();
  cdp.on("Network.responseReceivedExtraInfo", event => {
    if (event.statusCode === 304) revalidated.add(new Headers(event.headers).get("etag") ?? "");
  });
  const picture = history.messages.flatMap(message => message.attachments).find(file => file.name === "route-preview.png");
  assert(picture);
  try {
    for (const route of ["/", "/admin"]) {
      const target = new URL(route, origin).href;
      const cold = await page.goto(target);
      const tag = await cold!.headerValue("etag");
      assert(tag);
      await page.goto("about:blank");
      revalidated.clear();
      await page.goto(target);
      assert(revalidated.has(tag), `The browser revalidated ${route} without downloading the page again`);
      const styles = await page.evaluate(() => {
        const href = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')!.href;
        return performance.getEntriesByName(href).some(entry => (entry as PerformanceResourceTiming).transferSize === 0);
      });
      assert(styles, `The browser reused the stylesheet on ${route}`);

      const chat = route === "/";
      const mediaUrl: string = `/api${chat ? "/chat" : ""}/threads/${history.thread.id}/files/${picture.id}?mode=download`;
      const read = () => page.evaluate(async ({ mediaUrl, user }) => {
        const response = await fetch(mediaUrl, { headers: user ? { "X-Chat-User": user } : {} });
        return { status: response.status, bytes: (await response.arrayBuffer()).byteLength, etag: response.headers.get("etag") };
      }, { mediaUrl, user: chat ? String(history.user.id) : "" });
      const first = await read();
      assert.equal(first.status, 200);
      assert.equal(first.bytes, picture.size);
      assert(first.etag);
      revalidated.clear();
      assert.deepEqual(await read(), first);
      assert(revalidated.has(first.etag), `The browser revalidated the private file on ${route}`);
      await context.setOffline(true);
      await assert.rejects(read());
      await context.setOffline(false);
    }
  } finally { await context.close(); }
}

const browser = await chromium.launch({ headless: true });
const fixtureAssets = await mkdtemp(path.join(tmpdir(), "chat-worker-browser-"));
const development = process.argv.includes("--web-dev");
if (!development) await cp("dist/web", fixtureAssets, { recursive: true });
const server = spawn(process.execPath, ["test/web/http-smoke.ts", "--browser", ...process.argv.filter(arg => arg === "--web-dev")], {
  env: { ...process.env, WEB_SMOKE_ASSETS: fixtureAssets },
  stdio: ["ignore", "pipe", "inherit"], timeout: 120_000,
});
const stopped = once(server, "exit");
try {
  let url: string | undefined;
  for await (const line of createInterface({ input: server.stdout })) {
    if (line.startsWith("Preview: ")) { url = line.slice("Preview: ".length); break; }
  }
  assert.ok(url, "The browser fixture must start successfully");
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const adminUrl = new URL(url);
  adminUrl.pathname = "/admin/";
  await page.goto(adminUrl.href);
  assert.equal(page.url(), url, "The trailing admin slash redirects while preserving the selected chat");
  const signIn = page.getByRole("link", { name: "Sign in with Telegram", exact: true });
  await signIn.waitFor();
  assert.equal(await page.locator("input").count(), 0, "Admins sign in with Telegram, not a token");
  assert.equal(new URL(await signIn.getAttribute("href") ?? "", url).search, "?return=/admin");
  await signIn.click();
  await page.waitForURL(new URL("/admin", url).href);
  const navigation = page.getByRole("navigation", { name: "Main navigation" });
  const openNavigation = page.getByRole("button", { name: "Open navigation" });
  async function resizeAdmin(width: number, height = 844) {
    await page.setViewportSize({ width, height });
    // Kumo switches between the sidebar and the drawer after the viewport resize.
    await (width < 768 ? openNavigation : navigation).waitFor();
  }
  const main = page.getByRole("main");
  const search = main.getByRole("searchbox", { name: "Find a person" });
  await search.waitFor();
  await main.getByText("Codex is disconnected").waitFor();
  assert.equal(await navigation.count(), 0, "The closed mobile drawer is out of the accessibility tree");
  await openNavigation.click();
  assert.equal(await navigation.getByRole("link", { name: "Back to chat", exact: true }).getAttribute("href"), "/");
  await page.keyboard.press("Escape");
  await navigation.waitFor({ state: "hidden" });
  await openNavigation.click();
  await navigation.getByRole("button", { name: "Close navigation" }).click();
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Open navigation");
  await main.getByText("Sam Rivera").waitFor();
  await search.fill("@alice_m");
  await main.getByText("Sam Rivera").waitFor({ state: "hidden" });
  await main.getByRole("button", { name: /Alice Morgan/ }).click();
  const toolbar = main.getByRole("group", { name: "User actions" });
  await toolbar.waitFor();
  for (const width of [320, 390]) {
    await resizeAdmin(width);
    assert(await toolbar.evaluate(element => element.scrollWidth <= element.clientWidth &&
      new Set([...element.children].map(button => button.getBoundingClientRect().top)).size === 1), `User actions fit in one row at ${width}px`);
  }
  await toolbar.getByRole("button", { name: "Minecraft" }).click();
  await main.getByRole("heading", { name: "Minecraft is unavailable" }).waitFor();
  assert.equal(await main.getByRole("button", { name: "Sign in with Microsoft" }).count(), 0);
  await main.getByRole("button", { name: "Back to conversations" }).click();
  await main.getByRole("button", { name: "Profile" }).click();
  await main.getByRole("heading", { name: "Account", exact: true }).waitFor();
  await main.getByRole("button", { name: "Minecraft", exact: true }).waitFor();
  await main.getByText("VM starts", { exact: true }).waitFor();
  await main.getByText("Modal sandboxes", { exact: true }).waitFor();
  await main.getByText("$0.014", { exact: true }).waitFor();
  await main.getByText("56s active").waitFor();
  await main.getByRole("button", { name: "Memories" }).click();
  await main.getByText("Oldest first").waitFor();
  assert.equal(await main.getByRole("button", { name: /Delete/ }).count(), 0);
  await main.getByRole("button", { name: "Next", exact: true }).click();
  await main.getByText(/Travel note 50:/).waitFor();
  await main.getByRole("button", { name: "Back to conversations" }).click();
  await main.getByRole("button", { name: /Planning the autumn trip/ }).waitFor();
  if (process.env.MC_TEST_SHOTS) {
    await resizeAdmin(1180, 860);
    await navigation.getByText("Alice Morgan").waitFor();
    await page.screenshot({ path: path.join(process.env.MC_TEST_SHOTS, "admin-user.png") });
    await resizeAdmin(390);
  }
  await main.getByRole("button", { name: "Usage" }).click();
  await main.getByRole("button", { name: "All usage" }).waitFor();
  await main.locator(".usage-stats").getByText("$0.014", { exact: true }).waitFor();
  await main.locator(".usage-modal-mobile").filter({ hasText: "Modal $0.014 est." }).waitFor();
  const period = main.getByRole("combobox", { name: "Period" });
  await period.click();
  const filteredUsage = page.waitForResponse(response => {
    const { pathname, searchParams } = new URL(response.url());
    return pathname === "/api/usage" && searchParams.get("user") === "1001" && searchParams.get("days") === "7";
  });
  await page.getByRole("option", { name: "Last 7 days" }).click();
  assert.equal((await filteredUsage).status(), 200);
  const refreshPrices = main.getByRole("button", { name: "Refresh prices" });
  const priceResponse = page.waitForResponse("**/api/admin/usage/refresh-prices");
  const reloadedUsage = page.waitForResponse((await filteredUsage).url());
  await refreshPrices.click();
  const refreshed = await priceResponse;
  assert.equal(refreshed.request().method(), "POST");
  assert.equal(refreshed.status(), 200);
  assert.equal((await (await reloadedUsage).json()).pricing.fetchedAt, (await refreshed.json()).fetchedAt);
  await main.getByText(/Prices refreshed/).waitFor();
  await main.getByRole("button", { name: "All usage" }).click();
  const peopleUsage = main.getByRole("table", { name: "Usage by user" });
  const aliceUsage = peopleUsage.getByRole("row").filter({ hasText: "@alice_m" });
  await aliceUsage.getByRole("button", { name: "@alice_m" }).waitFor();
  assert.match(await aliceUsage.innerText(), /gpt-6-astra/);
  assert.match(await aliceUsage.innerText(), /English · Memory off · Streaming on/);
  assert.match(await aliceUsage.innerText(), /Models \$[\d.]+\s*Modal \$0\.014/);
  assert.match(await peopleUsage.getByRole("row").filter({ hasText: "Sam Rivera" }).innerText(), /\$0\.00/);
  const player = peopleUsage.getByRole("row").filter({ hasText: "@dmitry" });
  assert.match(await player.innerText(), /Includes Minecraft · \$0\.0207/);
  const minecraft = main.getByRole("row").filter({ hasText: "1 session · 1h 0m connected" });
  assert.match(await minecraft.innerText(), /Minecraft.*@dmitry/);
  assert.equal(await minecraft.getByRole("button").count(), 0, "Private game logs are not chat message links");
  const selectedUsage = page.waitForResponse((await filteredUsage).url());
  await aliceUsage.getByRole("button", { name: "@alice_m" }).click();
  assert.equal((await selectedUsage).status(), 200, "Drilling down keeps the seven-day period");
  await main.getByRole("button", { name: "All usage" }).waitFor();
  assert.equal(await peopleUsage.count(), 0);
  await page.keyboard.press("Control+k");
  await page.waitForFunction(() => document.activeElement?.id === "user-search");
  assert.equal(await search.inputValue(), "@alice_m", "Returning to people keeps the search");

  await main.getByRole("button", { name: "Clear search" }).click();
  await main.getByText("Sam Rivera").waitFor();
  assert.equal(await search.inputValue(), "");
  assert(await search.evaluate(input => document.activeElement === input));

  await openNavigation.click();
  await navigation.getByRole("button", { name: "Allowed users" }).click();
  await navigation.waitFor({ state: "hidden" });
  const telegramId = main.getByRole("textbox", { name: "Telegram ID" });
  await telegramId.fill("7654321");
  await main.getByRole("button", { name: "Add user" }).click();
  await main.getByText("Awaiting /start").waitFor();
  await main.getByRole("button", { name: "Remove Telegram ID 7654321 from allowed users" }).click();
  await main.getByText("Awaiting /start").waitFor({ state: "detached" });
  await openNavigation.click();
  assert.equal(await navigation.getByRole("button", { name: "Devices" }).count(), 0);
  await navigation.getByRole("button", { name: "Conversations" }).click();
  await main.getByRole("button", { name: /Alice Morgan/ }).click();
  await main.getByRole("button", { name: "Devices" }).click();
  await main.getByRole("heading", { name: "Devices" }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get("user"), "1001");
  await main.getByText("No paired computers yet").waitFor();
  const deviceRoute = "**/api/users/1001/devices?*";
  const device: AdminDevice = {
    id: "fixture", name: "Alice’s laptop", platform: "macos", pairedAt: Date.now(),
    online: true, autoEnabled: true, fullEnabled: false, verified: true, clientVersion: "0.1.0", codexVersion: "0.180.0",
  };
  await page.route(deviceRoute, route => route.fulfill({ json: { items: [device], nextOffset: null } }));
  await main.getByRole("button", { name: "Refresh devices" }).click();
  await main.getByText("Client 0.1.0", { exact: true }).waitFor();
  assert.doesNotMatch(await main.locator(".admin-device").innerText(), /Codex|0\.180\.0/i);
  await main.getByText("Authenticated connection · Auto on · Full access off").waitFor();
  for (const width of [320, 1000]) {
    await resizeAdmin(width);
    assert(await main.locator(".admin-device").evaluate(el => el.scrollWidth <= el.clientWidth), `Device details fit at ${width}px`);
  }
  await main.getByRole("button", { name: "Back to conversations" }).click();
  await main.getByRole("button", { name: "Profile" }).click();
  await main.getByRole("button", { name: "Devices" }).click();
  await main.getByText("Alice’s laptop").waitFor();
  await main.getByRole("button", { name: "Back to conversations" }).click();
  await main.getByRole("button", { name: "Back to people" }).click();
  await main.getByRole("button", { name: /Sam Rivera/ }).click();
  await main.getByRole("button", { name: "Devices" }).click();
  await main.getByText("No paired computers yet").waitFor();
  assert.equal(await main.getByText("Alice’s laptop").count(), 0);
  await page.unroute(deviceRoute);
  await resizeAdmin(768);
  await navigation.getByRole("button", { name: "Codex" }).click();
  await main.getByRole("button", { name: "Connect Codex" }).click();
  const code = main.getByText("DEMO-CODE");
  await code.waitFor();
  assert(await code.evaluate(node => node.clientHeight <= 2 * parseFloat(getComputedStyle(node).fontSize)), "The device code fits on one line beside the sidebar");
  assert(await main.locator(".chat-page-scroll").evaluate(node => node.scrollWidth <= node.clientWidth));
  await main.getByRole("button", { name: "Cancel" }).click();
  await main.getByText(/Sign-in cancelled/).waitFor();
  await navigation.getByRole("button", { name: "Collapse navigation" }).click();
  await openNavigation.click();
  // The sidebar becomes interactive before its slide-in transition finishes.
  await navigation.evaluate(async node => {
    const transitions = node.getAnimations({ subtree: true }).filter(animation => animation instanceof CSSTransition);
    await Promise.allSettled(transitions.map(transition => transition.finished));
  });
  await navigation.getByRole("button", { name: "Switch to dark theme" }).click();
  await navigation.getByRole("button", { name: "Switch to light theme" }).click();
  await resizeAdmin(390);
  await page.goto(url);
  await main.getByRole("heading", { name: "Planning the autumn trip" }).waitFor();

  await main.getByRole("button", { name: "Open profile for @alice_m" }).click();
  await main.getByRole("heading", { name: "Profile", exact: true }).waitFor();
  await page.goBack();
  await main.getByRole("heading", { name: "Planning the autumn trip" }).waitFor();

  const thinking = page.getByRole("button", { name: "3 tool calls", exact: true });
  await thinking.waitFor();
  assert.equal(await thinking.getAttribute("aria-expanded"), "false");
  await thinking.focus();
  await thinking.press("Enter");
  const toolDetails = page.getByRole("region", { name: "Thinking and tool details" });
  await toolDetails.waitFor();
  const reply = page.locator(".chat-turn").filter({ has: thinking });
  const usageDetails = reply.locator(".admin-message-usage");
  const usageButton = main.getByRole("button", { name: "Usage", exact: true });
  assert.equal(await main.locator(".admin-message-usage, .thread-usage").count(), 0);
  await usageButton.click();
  await usageDetails.getByText("VM reused · 2s").waitFor();
  assert.match(await usageDetails.innerText(), /gpt-6-astra.*tokens/);
  assert.doesNotMatch(await usageDetails.innerText(), /reported|estimated|cache|tier|Fast mode/i);
  const summary = main.locator(".thread-usage-summary");
  await summary.getByText("1 VM start · 56s").waitFor();
  await summary.getByText("$0.014 est.", { exact: true }).waitFor();
  await summary.click();
  const threadModels = main.getByRole("region", { name: "Thread models" });
  await threadModels.getByText("gpt-6-astra · Fast", { exact: true }).waitFor();
  await threadModels.getByText("gpt-6-astra", { exact: true }).waitFor();
  await summary.click();
  for (const width of [320, 390, 1440]) {
    await resizeAdmin(width);
    assert(await usageDetails.evaluate(node => node.clientHeight < 100), "Reply stats stay compact");
    // The tool chain opens inline, as it does in the chat.
    for (const region of [toolDetails, usageDetails, summary, main.locator(".admin-header")]) {
      const bounds = await region.evaluate(node => ({ width: node.scrollWidth, clientWidth: node.clientWidth }));
      assert(bounds.width <= bounds.clientWidth, `Details have no horizontal overflow at ${width}px`);
    }
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `No transcript overflow at ${width}px`);
  }
  await usageButton.click();
  await usageDetails.waitFor({ state: "detached" });
  assert.equal(await main.locator(".thread-usage").count(), 0);
  await thinking.click();
  await toolDetails.waitFor({ state: "hidden" });
  if (process.env.MC_TEST_SHOTS) {
    await thinking.evaluate(button => button.scrollIntoView({ block: "center" }));
    await page.screenshot({ path: path.join(process.env.MC_TEST_SHOTS, "admin-chat.png") });
  }

  await reply.locator(".file-block").filter({ hasText: "packing-list.txt" }).scrollIntoViewIfNeeded();
  const textTrigger = reply.getByRole("button", { name: "Text preview — packing-list.txt" });
  await textTrigger.waitFor();
  assert.equal(await reply.getByText(/Walking shoes/).count(), 0);
  await textTrigger.click();
  const textDialog = page.getByRole("dialog", { name: "packing-list.txt" });
  await textDialog.getByText(/Walking shoes/).waitFor();
  await textDialog.getByRole("button", { name: "Wrap lines" }).click();
  assert.equal(await textDialog.locator("pre").evaluate(pre => getComputedStyle(pre).whiteSpace), "pre-wrap");
  await page.keyboard.press("Escape");
  await textDialog.waitFor({ state: "hidden" });
  // Let the visible preview finish its single download slot before testing HTTP revalidation.
  await page.locator(".image-attachment").first().scrollIntoViewIfNeeded();
  await page.locator(".image-attachment").first().locator("img").waitFor();
  assert.equal(await page.locator(".image-attachment details").count(), 0, "Images have no details disclosure");
  const gallery = page.locator(".file-gallery");
  await gallery.scrollIntoViewIfNeeded();
  await gallery.locator('[role="tab"] img').nth(4).waitFor();
  assert.equal(await gallery.locator(".image-frame").count(), 1);
  await resizeAdmin(320);
  const lastPhoto = gallery.getByRole("tab").last();
  await gallery.getByRole("tab").first().press("End");
  assert.equal(await gallery.locator("a[download]").getAttribute("download"), await lastPhoto.getAttribute("title"));
  assert(await lastPhoto.evaluate(tab => tab.getBoundingClientRect().right <= tab.parentElement!.getBoundingClientRect().right + 1));
  const voiceNote = page.locator(".audio-card").filter({ hasText: "Audio message" });
  await voiceNote.scrollIntoViewIfNeeded();
  await voiceNote.locator(".voice-track").waitFor();
  await voiceNote.getByText("Let's take the lakeside route tomorrow.").waitFor();
  const track = page.locator(".audio-card").filter({ hasText: "trail-sounds.ogg" });
  await track.scrollIntoViewIfNeeded();
  await track.getByRole("button", { name: "Play", exact: true }).waitFor();
  assert.equal(await track.locator(".voice-track, audio[controls]").count(), 0);
  const audio = track.locator("audio");
  assert.equal(await track.locator("a[download]").getAttribute("href"), await audio.getAttribute("src"));
  await track.getByRole("combobox", { name: "Playback speed" }).selectOption("1.5");
  await track.getByRole("slider", { name: "Volume" }).press("ArrowLeft");
  await track.getByRole("button", { name: "Mute", exact: true }).click();
  await track.getByRole("button", { name: "Unmute" }).click();
  const position = track.getByRole("slider", { name: "Playback position" });
  await position.click();
  assert(await audio.evaluate((node: HTMLAudioElement) => node.paused && !node.muted && node.volume === 0.99
    && node.playbackRate === 1.5 && node.currentTime > 1 && node.currentTime < 3), "Inline controls operate on the paused recording");
  await track.getByRole("button", { name: "Play", exact: true }).click();
  await track.getByRole("button", { name: "Pause" }).click();
  assert(await audio.evaluate((node: HTMLAudioElement) => node.paused));
  assert(await track.evaluate(card => card.scrollWidth <= card.clientWidth), "Player fits on narrow screens");
  const videoCard = page.locator(".file-card").filter({ hasText: "route.webm" });
  await videoCard.scrollIntoViewIfNeeded();
  const video = videoCard.locator("video");
  await video.waitFor();
  const save = videoCard.getByRole("link", { name: "Download route.webm" });
  assert.equal(await save.getAttribute("href"), await video.getAttribute("src"), "Save reuses the private preview");
  await video.evaluate(async (player: HTMLVideoElement) => {
    if (!player.paused || !player.controls || !player.playsInline) throw new Error("Expected inline video with native controls and no autoplay");
    await player.play();
    if (!player.videoWidth || !player.videoHeight) throw new Error("Could not decode the video");
    player.pause();
  });
  const saving = page.waitForEvent("download");
  await save.click();
  const download = await saving;
  assert.equal(download.suggestedFilename(), "route.webm");
  assert.deepEqual(await readFile(await download.path()), await readFile("test/fixtures/video/pattern.webm"));
  const mov = page.locator(".file-card").filter({ hasText: "portrait.mov" });
  const downloadMov = mov.getByRole("button", { name: "Download portrait.mov" });
  await downloadMov.waitFor();
  assert.equal(await mov.locator("button").count(), 1, "An unsupported format only offers a download");
  const [original, originalResponse] = await Promise.all([
    page.waitForEvent("download"),
    page.waitForResponse(response => response.url().endsWith("?mode=download")),
    downloadMov.click(),
  ]);
  assert.equal(original.suggestedFilename(), "portrait.mov");
  assert.equal(await originalResponse.headerValue("content-type"), "video/quicktime");
  const originalBytes = await readFile(await original.path());
  assert.equal(originalBytes.length, Number(await originalResponse.headerValue("content-length")));
  assert.equal(originalBytes.toString("ascii", 4, 12), "ftypqt  ");
  assert.equal(await mov.locator("video, button").count(), 0);
  const audioOnly = page.locator(".file-card").filter({ hasText: "audio-only.webm" });
  await audioOnly.scrollIntoViewIfNeeded();
  await audioOnly.getByRole("link", { name: "Download audio-only.webm" }).waitFor();
  await audioOnly.locator("video").waitFor({ state: "detached" });
  assert.equal(await audioOnly.locator("button").count(), 0, "A video container with no decodable frames has no play or retry button");

  const portrait = page.locator(".file-card").filter({ hasText: "portrait.webm" });
  const open = portrait.getByRole("button", { name: "Open video" });
  await open.waitFor();
  const [saved] = await Promise.all([page.waitForEvent("download"), portrait.getByRole("button", { name: "Download portrait.webm" }).click()]);
  assert.equal(saved.suggestedFilename(), "portrait.webm");
  assert.equal(await portrait.locator("video").count(), 0, "Downloading does not open a playable video");
  await open.click();
  const portraitPlayer = portrait.locator("video");
  await portraitPlayer.waitFor();
  assert.equal(await portrait.locator("a[download]").getAttribute("href"), await portraitPlayer.getAttribute("src"));
  for (const width of [1440, 320]) {
    await resizeAdmin(width);
    await portraitPlayer.evaluate(async (player: HTMLVideoElement) => {
      if (!player.paused || player.videoWidth !== 360 || player.videoHeight !== 640) throw new Error("Expected a paused portrait video");
      const box = player.getBoundingClientRect();
      if (Math.abs(box.width / box.height - 9 / 16) > 0.01 || box.height > innerHeight) throw new Error("Incorrect portrait layout");
      await player.play();
      player.pause();
      const frame = document.createElement("canvas").getContext("2d")!;
      frame.drawImage(player, 0, 0, 9, 16);
      if (!frame.getImageData(0, 0, 9, 16).data.some((value, i) => i % 4 !== 3 && value > 80)) throw new Error("Black video frame");
    });
  }
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Attachments fit on narrow screens");
  await resizeAdmin(1440);
  await navigation.getByRole("button", { name: "Usage", exact: true }).click();
  await page.getByRole("img", { name: "Daily token counts", exact: false }).waitFor();
  await main.locator(".usage-stats").getByText("$0.0347 est.", { exact: true }).waitFor();
  await main.locator("td.usage-modal-column").filter({ hasText: "$0.014 est." }).waitFor();
  await main.locator(".usage-day-detail").getByText(/Modal \$0\.002/).waitFor();
  assert.deepEqual(await main.locator(".model-table th").allTextContents(), ["Model", "Tokens", "Cost"]);
  assert.equal(await main.locator(".model-table tbody tr").count(), 2);
  for (const width of [320, 390, 768, 1440]) {
    await resizeAdmin(width, 1000);
    assert(await main.locator(".admin-header").evaluate(header => header.scrollWidth <= header.clientWidth), `Usage controls fit at ${width}px`);
    assert(await main.locator(".usage-table").evaluateAll(tables => tables.every(table => table.scrollWidth <= table.parentElement!.clientWidth)));
    await page.waitForFunction(() => [...document.querySelectorAll<SVGSVGElement>(".usage-chart svg")].every(svg => Math.abs(svg.viewBox.baseVal.width - svg.getBoundingClientRect().width) < 1));
    const labels = await page.locator(".usage-chart text").evaluateAll(nodes => nodes.map(node => {
      if (!(node instanceof SVGTextElement)) throw new Error("Chart labels must be SVG text");
      const scale = node.getScreenCTM();
      const bounds = node.getBoundingClientRect();
      const chart = node.closest("svg")!.getBoundingClientRect();
      return {
        size: parseFloat(getComputedStyle(node).fontSize) * (scale?.a ?? 0),
        inside: bounds.left >= chart.left - 1 && bounds.right <= chart.right + 1 && bounds.top >= chart.top - 1 && bounds.bottom <= chart.bottom + 1,
      };
    }));
    assert.equal(labels.length, 10);
    assert(labels.every(label => Math.abs(label.size - 14) < 0.1), `Readable chart labels at ${width}px`);
    assert(labels.every(label => label.inside), `Unclipped chart labels at ${width}px`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `No page overflow at ${width}px`);
  }
  const slider = page.getByRole("slider", { name: "Inspect day", exact: false });
  await slider.focus();
  const selectedDay = await slider.getAttribute("aria-valuetext");
  await slider.press("ArrowLeft");
  assert.notEqual(await slider.getAttribute("aria-valuetext"), selectedDay);
  if (!development) {
    assert.equal(await page.locator('link[rel="manifest"]').count(), 0);
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);
    const context = page.context();
    const cdp = await context.newCDPSession(page);
    const threadId = new URL(url).searchParams.get("thread");
    const historyResponse = await context.request.get(new URL(`/api/threads/${threadId}/messages`, url).href);
    await checkBrowserCache(context, url, await historyResponse.json() as WebHistory);
    await page.goto(new URL("/", url).href);
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);
    assert.equal(await page.evaluate(() => navigator.serviceWorker.getRegistration("/chat/").then(Boolean)), false);
    const rootInstall = await cdp.send("Page.getInstallabilityErrors");
    assert.deepEqual(rootInstall.installabilityErrors, []);
    // Leave the signed-in page first. Its in-flight session check can renew
    // the cookie after clearCookies() and hide the cancelled sign-in notice.
    await page.goto("about:blank");
    await context.clearCookies();
    await page.bringToFront();
    await page.goto(new URL("/chat/?signin=cancelled", url).href);
    await page.getByRole("alert").filter({ hasText: "Telegram sign-in was cancelled" }).waitFor();
    assert.equal(new URL(page.url()).search, "");
    await page.goto(new URL("/chat/", url).href);
    await page.getByRole("link", { name: "Sign in with Telegram", exact: true }).click();
    await page.waitForURL(new URL("/chat/", url).href);
    const account = page.getByRole("button", { name: /^Account:/ });
    await account.click();
    await page.getByRole("menuitem", { name: "Admin", exact: true }).waitFor();
    const light = page.getByRole("menuitemradio", { name: "Light", exact: true });
    const dark = page.getByRole("menuitemradio", { name: "Dark", exact: true });
    assert.equal(await page.getByRole("menuitemradio").count(), 2);
    assert.equal(await light.getAttribute("aria-checked"), "true");
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
    const brand = page.locator(".chat-brand .brand-mark");
    const favicon = page.locator('link[rel="icon"]');
    const standardLogo = await brand.getAttribute("src");
    const standardIcon = await favicon.getAttribute("href");
    const scheme = () => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
    const burgundy = page.getByRole("radio", { name: "Burgundy", exact: true });
    await burgundy.check();
    assert.equal(await scheme(), "dark");
    const burgundyLogo = await brand.getAttribute("src");
    assert(burgundyLogo && burgundyLogo !== standardLogo);
    assert.notEqual(await favicon.getAttribute("href"), standardIcon);
    await page.reload();
    await burgundy.waitFor();
    assert(await burgundy.isChecked());
    await account.click();
    assert(await light.isDisabled());
    assert.equal(await dark.getAttribute("aria-checked"), "true");
    await page.keyboard.press("Escape");
    await page.getByRole("radio", { name: "Standard", exact: true }).check();
    assert.equal(await scheme(), "light", "A dark-only theme preserves the previous light preference");
    assert.equal(await brand.getAttribute("src"), standardLogo);
    assert.equal(await favicon.getAttribute("href"), standardIcon);
    await burgundy.check();
    await page.locator(".chat-brand").click();
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    const composer = page.getByRole("textbox", { name: "Message", exact: true });
    const draft = "Keep this unsent draft across an offline reload.";
    await composer.fill(draft);
    await context.setOffline(true);
    assert((await page.reload())?.fromServiceWorker());
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await retry.waitFor();
    assert.equal(await page.locator(".chat-access-logo").getAttribute("src"), burgundyLogo);
    await page.locator(".chat-access-logo").evaluate(node => (node as HTMLImageElement).decode());
    assert.equal(await composer.count(), 0, "The workspace stays gated until the session is verified");
    const sessionUrl = new URL("/api/chat/session", url).href;
    await page.route(sessionUrl, route => route.fulfill({ status: 503 }));
    const failedReconnect = page.waitForResponse(response => response.url() === sessionUrl && response.status() === 503);
    await context.setOffline(false);
    assert(await page.evaluate(() => navigator.onLine && !document.hidden), "Reconnect is tested on a foreground page");
    await failedReconnect;
    await retry.waitFor();
    await page.unroute(sessionUrl);
    // The origin recovers while the browser stays online and foregrounded.
    await composer.waitFor();
    assert.equal(await composer.inputValue(), draft, "Reconnecting restores the signed-in user's draft");
    await context.setOffline(true);
    assert.equal(await page.evaluate(() => fetch("/api/chat/session").then(() => true, () => false)), false);
    const response = await page.goto(new URL(`/chat/?thread=${threadId}`, url).href);
    assert(response?.fromServiceWorker(), "Offline navigation loads the public chat shell");
    await page.getByRole("button", { name: "Try again", exact: true }).waitFor();
    await context.setOffline(false);
    const manifest = await cdp.send("Page.getAppManifest");
    assert.deepEqual(manifest.errors, []);
    const app = JSON.parse(manifest.data!);
    assert.equal(app.start_url, "/chat/");
    assert.equal(app.scope, "/chat/");
    assert.equal(app.background_color, "#040a25");
    assert.equal(app.theme_color, app.background_color);
    const adaptive = app.icons.find((icon: { purpose: string }) => icon.purpose === "maskable");
    assert.equal(adaptive?.sizes, "512x512");
    const touchIcon = page.locator('link[rel="apple-touch-icon"]');
    assert.equal(await touchIcon.getAttribute("sizes"), "180x180");
    assert.deepEqual(await page.evaluate(async urls => Promise.all(urls.map(async url => {
      const response = await fetch(url);
      const image = await createImageBitmap(await response.blob());
      return [image.width, image.height];
    })), [adaptive.src, (await touchIcon.getAttribute("href"))!]), [[512, 512], [180, 180]]);
    const installability = await cdp.send("Page.getInstallabilityErrors");
    assert.deepEqual(installability.installabilityErrors, []);

    await composer.waitFor();
    const messageUrl = new URL(`/api/chat/threads/${threadId}/messages`, url).href;
    const failedRequests: string[] = [];
    await page.route(messageUrl, route => {
      if (route.request().method() !== "POST") return route.continue();
      failedRequests.push(route.request().postDataJSON().requestId);
      return route.abort("internetdisconnected");
    });
    await composer.fill("Recover this interrupted send.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    const failedSend = page.locator(".chat-send-failed");
    await failedSend.getByText("Your message was not sent.").waitFor();
    await page.reload();
    await failedSend.getByText("Send interrupted. You can retry this message.").waitFor();
    assert.equal(failedRequests.length, 1, "Reload does not resend automatically");
    await failedSend.getByRole("button", { name: "Retry", exact: true }).click();
    await failedSend.getByText("Your message was not sent.").waitFor();
    assert.equal(failedRequests.length, 2);
    assert.equal(failedRequests[0], failedRequests[1]);
    await page.unroute(messageUrl);

    const updateNotice = page.getByRole("status").filter({ hasText: "Update ready." });
    assert.equal(await updateNotice.count(), 0, "First install does not announce an update");
    const workerFile = path.join(fixtureAssets, "service-worker.js");
    const worker = await readFile(workerFile, "utf8");
    await writeFile(workerFile, worker.replace(/^const revision = "[^"]+";/, 'const revision = "browser-smoke-update";'));
    await page.evaluate(async () => { await (await navigator.serviceWorker.ready).update(); });
    await updateNotice.waitFor();
    assert.equal(await failedSend.count(), 1, "The waiting update leaves the active conversation intact");

    const chatChunk = await page.evaluate(async () => {
      const name = (await caches.keys()).find(key => key.startsWith("ai-tg-bot-web-") && key !== "ai-tg-bot-web-browser-smoke-update")!;
      const cache = await caches.open(name);
      const chunk = (await cache.keys()).find(request => /^\/chat-app-[a-z0-9]+\.js$/.test(new URL(request.url).pathname))!;
      await cache.delete(chunk);
      return new URL(chunk.url).pathname.slice(1);
    });
    const chunkFile = path.join(fixtureAssets, chatChunk);
    const workspace = await readFile(chunkFile);
    await cdp.send("Network.clearBrowserCache");
    await rm(chunkFile);
    await page.reload();
    await updateNotice.waitFor();
    const openInBrowser = page.getByRole("link", { name: "Open chat in browser", exact: true });
    await openInBrowser.waitFor();
    assert.equal(await openInBrowser.getAttribute("href"), `/?thread=${threadId}`);
    await writeFile(chunkFile, workspace);
    await openInBrowser.click();
    await composer.waitFor();
    assert.equal(new URL(page.url()).pathname, "/");
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);

    // The browser fallback leaves the update cache intact, then returns to the installed scope.
    await page.goto(new URL("/chat/", url).href);
    await composer.waitFor();
    await context.setOffline(true);
    await account.click();
    await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Could not sign out." }).waitFor();
    await context.setOffline(false);
    await page.reload();
    await page.getByRole("alert").filter({ hasText: "Could not sign out." }).waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    assert.equal(await composer.count(), 0, "Reconnect cannot undo an attempted sign-out");
    const retrySignOut = page.waitForRequest(request => request.method() === "DELETE" && request.url().endsWith("/api/chat/session"));
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    assert.equal((await retrySignOut).headers()["x-chat-user"], "1001");
    await page.getByRole("link", { name: "Sign in with Telegram", exact: true }).waitFor();

    assert.equal(await page.evaluate(() => navigator.serviceWorker.getRegistration("/admin").then(Boolean)), false);
    await page.goto(new URL("/admin", url).href);
    assert.equal(await page.evaluate(() => navigator.serviceWorker.controller), null);
    const cachePaths = await page.evaluate(async () => {
      const [name] = (await caches.keys()).filter(name => name.startsWith("ai-tg-bot-web-"));
      return (await (await caches.open(name!)).keys()).map(request => new URL(request.url).pathname);
    });
    assert(cachePaths.every(path => !path.startsWith("/admin")));
    assert(cachePaths.some(path => path.startsWith("/chat-app-")));
    assert(cachePaths.every(path => !path.startsWith("/api/")));
    assert(cachePaths.every(path => !/^\/(icon-|apple-touch-icon-)/.test(path)));
    await checkPwaUpdate(browser);
  }
  assert.deepEqual(errors, []);
  console.log("Browser smoke passed: admin sign-in, mobile and desktop navigation, people, access, Codex, tool and usage details, responsive charts, and keyboard day selection");
} finally {
  server.kill("SIGTERM");
  await stopped;
  await browser.close();
  await rm(fixtureAssets, { recursive: true, force: true });
}

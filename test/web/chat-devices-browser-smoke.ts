import assert from "node:assert/strict";
import { createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import type { ChatSchedule, ChatScheduleInput } from "../../src/web/chat-types.js";
import type { ClientDevice, DeviceTarget, DeviceWorkspace } from "../../src/web/device-types.js";
import { fixtureUuid } from "./uuid-fixtures.js";
import { server } from "./chat-preview.js";

const windows: ClientDevice = { id: fixtureUuid(101), name: "Workstation", platform: "windows", online: true, autoEnabled: true, fullEnabled: false, defaultFolder: "C:\\Chats",
  connectionId: fixtureUuid(112), verified: true, clientVersion: "0.0.12", codexVersion: "0.179.9", clientUpdate: true, codexUpdate: true };
const mac: ClientDevice = { id: fixtureUuid(102), name: "Laptop", platform: "macos", online: true, autoEnabled: false, fullEnabled: true, connectionId: fixtureUuid(110), verified: true, clientVersion: "0.0.13", defaultFolder: "/Users/test/Chats" };
const linux: ClientDevice = { id: fixtureUuid(103), name: "Old PC", clientVersion: "0.0.12", platform: "linux", online: false, autoEnabled: true, fullEnabled: false, defaultFolder: "/home/test/chats" };
const linuxReady = { ...linux, id: fixtureUuid(105), name: "Linux desktop", online: true, verified: true, clientVersion: "0.0.13", fullEnabled: true, connectionId: fixtureUuid(115) };
const downloads = {
  windows: "ai-karilaa-windows-x64-setup.exe",
  macos: "ai-karilaa-macos-arm64.dmg",
};
const linuxInstall = "curl -fsSL https://raw.githubusercontent.com/karilaa-dev/ai-karilaa-client/main/install.sh | bash";
const linuxAccess = "ai-karilaa access";
const release = "https://github.com/karilaa-dev/ai-karilaa-client/releases/latest/download/";
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: "en-US" });
  page.setDefaultTimeout(8_000);
  await page.clock.install();
  // Exercise OS selection independently of the platform running the browser test.
  const browserPlatform = (platform: string) => {
    Object.defineProperty(navigator, "userAgentData", { configurable: true, value: { platform } });
  };
  await page.addInitScript(browserPlatform, "Windows");
  await page.addInitScript(() => {
    let clipboard = "";
    Object.defineProperty(navigator, "clipboard", { value: {
      writeText: async (text: string) => { clipboard = text; },
      readText: async () => clipboard,
    } });
  });
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const main = page.getByRole("main");
  const composer = page.locator(".chat-composer-input");
  const workspace = button(/Choose a workspace/);
  const item = (name: string | RegExp) => page.getByRole("menuitem", { name, exact: typeof name === "string" });
  const platform = (name: string) => main.getByRole("radio", { name, exact: true });
  const selectPlatform = (name: string) => main.locator("label").filter({ has: page.getByRole("radio", { name, exact: true }) }).click();
  const download = main.getByRole("link", { name: /Download/ });
  const computers = main.getByRole("heading", { name: "Computers", level: 1 });
  const dialog = page.getByRole("dialog");
  const locked = dialog.getByRole("heading", { name: "Full access mode is not enabled on this computer" });
  const fullItem = item(/^Full access/);
  const copyCommand = async (command: string) => {
    const block = page.locator(".computer-code").filter({ hasText: command });
    await block.getByRole("button", { name: "Copy code" }).click();
    await block.getByRole("button", { name: "Copied" }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), command);
  };
  const access = button(/^Access mode ·/);
  const folderPicker = button(/^Project folder ·/);
  const editFolder = async () => {
    await folderPicker.click();
    await item("Choose another folder").click();
  };
  const folder = dialog.getByRole("textbox", { name: /Project folder/ });
  const errors: string[] = [];
  const credentials: string[] = [];
  const acknowledgements: unknown[] = [];
  const creations: (DeviceTarget | undefined)[] = [];
  // Keep an existing chat in the sidebar while its computer is edited in Settings.
  const assignments = new Map<string, DeviceWorkspace>([[fixtureUuid(1), {
    deviceId: windows.id, platform: windows.platform, name: windows.name, mode: "auto", folder: windows.defaultFolder,
  }]]);
  const edits: unknown[] = [];
  const schedules: ChatSchedule[] = [];
  await page.route("**/api/chat/schedules", async route => {
    const request = route.request();
    assert.equal(request.headers()["x-chat-user"], "1001");
    if (request.method() === "GET") return route.fulfill({ json: { items: schedules } });
    assert.equal(request.method(), "POST");
    assert.equal(request.headers()["x-chat-request"], "1");
    const body: ChatScheduleInput = request.postDataJSON();
    // The server derives the computer from the thread. A schedule must never
    // send a fresh grant, change access or select another destination.
    assert.deepEqual(Object.keys(body).sort(), ["intervalMinutes", "nextRunAt", "prompt", "threadId", "title"]);
    const target = assignments.get(body.threadId);
    assert(target);
    const saved = { ...body, device: { name: target.name, mode: target.mode }, id: fixtureUuid(310),
      enabled: true, lastRunAt: null, lastTurnId: null, createdAt: Date.now(), updatedAt: Date.now() };
    schedules.push(saved);
    return route.fulfill({ status: 201, json: saved });
  });
  let devices = [windows, linux];
  let dropTarget = false;
  let sent = 0;
  let pairs = 0;
  let published = false;
  const codes = [
    `K2.${"AB".repeat(16)}.${"A".repeat(43)}=`, `K2.${"34".repeat(16)}.${"A".repeat(43)}=`,
    `K2.${"CD".repeat(16)}.${"A".repeat(43)}=`, `K2.${"EF".repeat(16)}.+/${"A".repeat(41)}=`,
    `K2.${"78".repeat(16)}.${"C".repeat(42)}A=`,
  ];
  const callbackKey = randomBytes(32);
  const callbackSecret = callbackKey.toString("hex");
  const expiredKey = randomBytes(32);
  let callbacks = 0;
  const updates: unknown[] = [];
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/chat/device-versions", route => {
    assert.equal(route.request().headers()["x-chat-user"], "1001");
    return route.fulfill({ json: { client: "0.0.13", codex: "0.180.0" } });
  });
  await page.route("**/api/chat/client-downloads", route => {
    assert.equal(route.request().headers()["x-chat-user"], "1001");
    return route.fulfill({ json: { downloads: published ? Object.values(downloads) : [] } });
  });
  await page.route("**/api/chat/devices**", async route => {
    const request = route.request();
    assert.equal(request.headers()["x-chat-user"], "1001");
    const url = new URL(request.url());
    if (request.method() === "GET") {
      // Older clients may omit the Full access flag entirely.
      return route.fulfill({ json: { devices: devices.map(device => device.platform === "linux" && !device.fullEnabled ? { ...device, fullEnabled: undefined } : device) } });
    }
    assert.equal(request.headers()["x-chat-request"], "1");
    if (url.pathname.endsWith("/pair")) {
      assert.deepEqual(request.postDataJSON(), { protocol: 2 });
      const code = codes[pairs++];
      const now = await page.evaluate(() => Date.now());
      return route.fulfill({ json: { code, expiresAt: now + (pairs === 1 ? 15_000 : 600_000) } });
    }
    if (url.pathname.endsWith("/callback")) {
      const { id, payload } = request.postDataJSON();
      assert.equal(request.method(), "POST");
      assert.deepEqual(Object.keys(request.postDataJSON()).sort(), ["id", "payload"]);
      const key = callbacks === 0 ? callbackKey : expiredKey;
      assert.equal(id, createHash("sha256").update(key).digest("hex"));
      assert.equal(payload.length, 144);
      const envelope = Buffer.from(payload, "base64");
      assert.equal(envelope.toString("base64"), payload);
      const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(0, 12));
      decipher.setAAD(Buffer.from("ai-karilaa/pair-callback/v1"));
      decipher.setAuthTag(envelope.subarray(-16));
      const clear = Buffer.concat([decipher.update(envelope.subarray(12, -16)), decipher.final()]);
      assert.equal(clear.toString(), codes[3 + callbacks]);
      callbacks++;
      if (key === expiredKey) return route.fulfill({ status: 409, json: { error: "Expired" } });
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname.endsWith("/update")) {
      assert(url.pathname.includes(windows.id));
      updates.push(request.postDataJSON());
      return route.fulfill({ json: { requested: true } });
    }
    if (url.pathname.endsWith("/rename")) {
      assert(url.pathname.includes(windows.id));
      assert.equal(request.method(), "POST");
      const body = request.postDataJSON();
      edits.push(body);
      const changed = { name: body.name, icon: body.icon ?? undefined };
      devices = devices.map(device => device.id === windows.id ? { ...device, ...changed } : device);
      for (const workspace of assignments.values()) {
        if (workspace.deviceId === windows.id) Object.assign(workspace, changed);
      }
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname.endsWith("/revoke")) {
      assert(url.pathname.includes(linux.id));
      devices = devices.filter(device => device !== linux);
      return route.fulfill({ json: { ok: true } });
    }
    if (url.pathname.endsWith(`/${linuxReady.id}/full-access`)) {
      assert.deepEqual(request.postDataJSON(), {});
      return route.fulfill({ json: { confirmation: "one-time-linux", expiresAt: Date.now() + 600_000 } });
    }
    assert(url.pathname.endsWith(`/${mac.id}/full-access`));
    acknowledgements.push(request.postDataJSON());
    const confirmation = `one-time-${credentials.length}`;
    credentials.push(confirmation);
    return route.fulfill({ json: { confirmation, expiresAt: Date.now() + 600_000 } });
  });
  await page.route("**/api/chat/threads?*", async route => {
    const response = await route.fetch();
    const result = await response.json();
    for (const thread of result.items) thread.device = assignments.get(thread.id);
    return route.fulfill({ response, json: result });
  });
  await page.route("**/api/chat/threads", async route => {
    if (route.request().method() !== "POST") return route.continue();
    const target: DeviceTarget | undefined = route.request().postDataJSON().device;
    creations.push(target);
    if (target?.mode === "full" && creations.length === 1) {
      return route.fulfill({ status: 409, json: { error: "Computer disconnected. Reconnect it to continue." } });
    }
    const response = await route.fetch();
    const thread = await response.json();
    if (target && !dropTarget) {
      const device = devices.find(item => item.id === target.deviceId)!;
      thread.device = { deviceId: device.id, platform: device.platform, name: device.name, icon: device.icon, mode: target.mode,
        folder: target.folder ?? device.defaultFolder + "\\" + thread.id };
      assignments.set(thread.id, thread.device);
    }
    return route.fulfill({ response, json: thread });
  });
  await page.route("**/api/chat/threads/*/messages*", async route => {
    if (route.request().method() === "POST") { sent++; return route.continue(); }
    const response = await route.fetch();
    const history = await response.json();
    history.thread.device = assignments.get(history.thread.id);
    return route.fulfill({ response, json: history });
  });

  await page.goto(new URL("/chat/", server.url).href);
  const existingThread = page.locator(".chat-thread-list .chat-thread").filter({ hasText: "Planning the autumn trip" });
  const recent = main.locator(".chat-recents a").filter({ hasText: "Planning the autumn trip" });
  await existingThread.locator(".tabler-icon-brand-windows").waitFor();
  await recent.locator(".tabler-icon-brand-windows").waitFor();
  await page.getByRole("button", { name: "Search chats", exact: true }).click();
  const search = page.getByRole("dialog", { name: "Search chats", exact: true });
  await search.getByRole("option", { name: /Planning the autumn trip/ }).locator(".tabler-icon-brand-windows").waitFor();
  await search.getByRole("option", { name: /Weekly grocery list/ }).locator(".tabler-icon-message").waitFor();
  await page.keyboard.press("Escape");
  await search.waitFor({ state: "hidden" });
  await composer.fill("Check project");
  await workspace.click();
  assert.equal(await item("Cloud").getAttribute("aria-current"), "true");
  const computerMenu = page.locator(".chat-computer-menu");
  const initialWidth = await computerMenu.evaluate(node => node.clientWidth);
  const longestName = item(/Workstation.*Online/).locator("bdi");
  assert(await longestName.evaluate(node => node.scrollWidth === node.clientWidth));
  const nameWidth = await longestName.evaluate(node => node.clientWidth);
  assert(initialWidth - nameWidth < 88, "The picker fits its contents without a wide empty column");
  assert(!/Windows|Linux|macOS/.test(await computerMenu.innerText()));
  assert(await item("Cloud").evaluate(node => getComputedStyle(node).backgroundColor !== "rgba(0, 0, 0, 0)"));
  assert.equal(await computerMenu.getByRole("separator").count(), 1);
  assert(await item(/Old PC.*Offline/).isDisabled());
  assert(await item(/Workstation.*Online/).isEnabled());
  await item(/Workstation.*Online/).locator(".tabler-icon-brand-windows").waitFor();
  await item(/Old PC.*Offline/).locator(".tabler-icon-brand-linux").waitFor();
  assert.equal(await item(/Workstation.*Online/).getAttribute("aria-description"), "AI KaRiLaA 0.0.12");
  assert.equal(await dialog.count(), 0);
  assert.equal(await item("Add new computer").count(), 0);
  devices = [{ ...windows, clientVersion: "0.0.11" }];
  await refresh();
  const outdated = item(/Workstation.*Update AI KaRiLaA to 0.0.12/);
  await outdated.waitFor();
  assert(await outdated.isDisabled());
  devices = [linux];
  await refresh();
  await item(/Workstation.*Online/).waitFor({ state: "hidden" });
  assert(await computerMenu.evaluate(node => node.clientWidth) < initialWidth);
  devices = [{ ...linux, name: "A very long desktop name ".repeat(3) }];
  await refresh();
  const longName = item(/A very long desktop/).locator("bdi");
  await longName.waitFor();
  assert(await longName.evaluate(node => node.scrollWidth > node.clientWidth));
  assert(await computerMenu.evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.equal(await item("Add new computer").count(), 0);
  devices = [];
  await refresh();
  await item("Add new computer").waitFor();
  devices = [windows, linux];
  await item("Add new computer").click();
  await computers.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("view"), "computers");
  await main.locator(".computer-page-heading .computer-beta").waitFor();
  assert.equal(await main.locator(".computer-page-heading .computer-beta").innerText(), "Beta");
  await main.getByText(/website owner/i).waitFor();
  const clientUpdate = button("Update AI KaRiLaA on Workstation");
  const codexUpdate = button("Update Codex CLI on Workstation");
  const confirmUpdate = dialog.getByRole("button", { name: "Update", exact: true });
  const pinned = "https://github.com/karilaa-dev/ai-karilaa-client/releases/download/v0.0.13/";
  await clientUpdate.waitFor();
  assert.equal(await codexUpdate.count(), 0);
  assert.equal(await main.getByText("0.179.9", { exact: true }).count(), 0);
  const identity = main.locator(".computer-identity").filter({ hasText: "Workstation" });
  assert.deepEqual(await identity.locator(":scope > *").allTextContents(), ["Workstation", "Windows"]);
  const identityBox = await identity.boundingBox();
  const statusBox = await main.locator(".computer-row").filter({ hasText: "Workstation" }).getByText("Online", { exact: true }).boundingBox();
  assert(identityBox && statusBox && statusBox.y >= identityBox.y + identityBox.height);
  assert(!await main.getByText(windows.defaultFolder, { exact: true }).count());
  assert(!await main.getByText("Verified connection").count());
  const versionLabel = main.locator(".computer-version > span:first-child").filter({ hasText: "AI KaRiLaA 0.0.12" });
  const versionRect = await versionLabel.boundingBox();
  const updateRect = await clientUpdate.boundingBox();
  assert(versionRect && updateRect && updateRect.x - versionRect.x - versionRect.width < 25);
  devices.push({ ...mac, verified: false });
  await refresh();
  const unverified = main.locator(".computer-row").filter({ hasText: "Laptop" });
  await unverified.getByText("Connection error", { exact: true }).waitFor();
  assert.equal(await unverified.getByText("Online", { exact: true }).count(), 0);
  assert.equal(await unverified.locator(".computer-version").count(), 0);
  devices.pop();
  // This Mac's updater cannot validate the new app. Never ask it to run.
  const oldMac = { ...mac, clientVersion: "0.0.5", clientUpdate: true, codexVersion: "0.179.9", codexUpdate: true };
  devices.push(oldMac);
  await refresh();
  await main.getByText(/Update AI KaRiLaA to 0.0.12 or later/).waitFor();
  await button("Update AI KaRiLaA on Laptop").click();
  await dialog.getByText(/replace the app in Applications.*pairing is saved/).waitFor();
  const dmg = dialog.getByRole("link", { name: "Download AI KaRiLaA 0.0.13" });
  assert.equal(await dmg.getAttribute("href"), pinned + downloads.macos);
  assert.equal(await dmg.getAttribute("rel"), "noopener noreferrer");
  assert.equal(await confirmUpdate.count(), 0);
  oldMac.online = false;
  await refresh();
  await button("Update AI KaRiLaA on Laptop").waitFor({ state: "hidden" });
  assert.equal(await dmg.getAttribute("href"), pinned + downloads.macos);
  oldMac.online = true;
  await refresh();
  await button("Cancel").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await button("Update Codex CLI on Laptop").count(), 0);
  oldMac.clientVersion = "0.0.7";
  await refresh();
  await main.getByText("0.0.7", { exact: true }).waitFor();
  await button("Update AI KaRiLaA on Laptop").click();
  await confirmUpdate.waitFor();
  assert.equal(await dmg.count(), 0);
  await button("Cancel").click();
  await dialog.waitFor({ state: "hidden" });
  devices.pop();
  await refresh();
  await button("Update AI KaRiLaA on Laptop").waitFor({ state: "hidden" });
  await clientUpdate.click();
  await dialog.getByText("0.0.12 → 0.0.13").waitFor();
  await dialog.getByText(/restart and reconnect/).waitFor();
  windows.connectionId = fixtureUuid(113);
  await refresh();
  await dialog.getByText(/status changed/).waitFor();
  assert(await confirmUpdate.isDisabled());
  await button("Cancel").click();
  await dialog.waitFor({ state: "hidden" });
  windows.busy = true;
  await refresh();
  await main.getByText(/In use/).waitFor();
  assert(await clientUpdate.isDisabled());
  assert.equal(await codexUpdate.count(), 0);
  assert.equal(updates.length, 0);
  windows.busy = false;
  await refresh();
  await clientUpdate.click();
  await confirmUpdate.click();
  await main.getByText(/Update requested for AI KaRiLaA/).waitFor();
  assert.deepEqual(updates, [{ component: "client", connectionId: windows.connectionId }]);
  assert(await clientUpdate.isDisabled());
  assert.equal(await download.count(), 0);
  windows.connectionId = fixtureUuid(114);
  windows.verified = false;
  await refresh();
  await clientUpdate.waitFor({ state: "hidden" });
  await main.getByText(/Update requested for AI KaRiLaA/).waitFor();
  windows.verified = true;
  await refresh();
  await main.getByText(/reconnected with AI KaRiLaA 0.0.12/).waitFor();
  assert.equal(await download.getAttribute("href"), pinned + downloads.windows);
  assert(await clientUpdate.isEnabled());
  await clientUpdate.click();
  await confirmUpdate.click();
  await main.getByText(/Update requested for AI KaRiLaA/).waitFor();
  assert.equal(await download.count(), 0);
  windows.online = false;
  await refresh();
  await clientUpdate.waitFor({ state: "hidden" });
  await page.clock.fastForward(120_001);
  await main.getByText(/Couldn’t confirm AI KaRiLaA 0.0.13/).waitFor();
  assert.equal(await download.getAttribute("href"), pinned + downloads.windows);
  windows.online = true;
  windows.connectionId = fixtureUuid(117);
  windows.clientVersion = "0.0.13";
  await refresh();
  await main.getByText("Up to date").waitFor();
  await download.waitFor({ state: "hidden" });
  assert.equal(await main.getByText(/Couldn’t confirm AI KaRiLaA/).count(), 0);
  assert.equal(await clientUpdate.count(), 0);
  assert.equal(await codexUpdate.count(), 0);
  assert.equal(await main.getByText(/Codex CLI/).count(), 0);
  assert.equal(await main.locator(".chat-setting").first().innerText(), "Add new computer");
  await button("Add new computer").click();
  const setupScreen = main.getByRole("heading", { name: "Add new computer", level: 1 });
  await setupScreen.waitFor();
  assert.equal(new URL(page.url()).searchParams.get("setup"), "1");
  assert.equal(await main.locator(".computer-row").count(), 0);
  assert.equal(await main.locator(".computer-step").count(), 2);
  assert.equal(await main.getByText("Start a chat").count(), 0);
  await main.getByText(server.url.origin, { exact: true }).waitFor();
  assert(await platform("Windows").isChecked());
  await main.getByText(/no release for this platform/i).waitFor();
  assert(await button(/Download for Windows/).isDisabled());
  assert.equal(await download.count(), 0);
  assert.equal(pairs, 0);
  await selectPlatform("Linux");
  await main.getByText(linuxInstall, { exact: true }).waitFor();
  assert.equal(await main.getByText(/no release for this platform/i).count(), 0);

  await page.goBack();
  await computers.waitFor();
  // A new setup opened from Settings must also detect a different platform.
  await main.getByRole("button", { name: "Settings", exact: true }).click();
  await main.locator(".chat-computers-link .computer-beta").waitFor();
  await page.evaluate(browserPlatform, "macOS");
  published = true;
  await button("Computers").click();
  await computers.waitFor();
  await button("Rename Workstation").click();
  const name = dialog.getByRole("textbox", { name: "Computer name" });
  assert.equal(await name.inputValue(), "Workstation");
  assert(await button("Save").isDisabled());
  const iconOptions = dialog.getByRole("group", { name: "Computer icon" });
  assert.equal(await iconOptions.getByRole("radio").count(), 6);
  const automatic = iconOptions.getByRole("radio", { name: "Automatic", exact: true });
  assert(await automatic.isChecked());
  await iconOptions.locator("label").filter({ has: page.getByRole("radio", { name: "Automatic", exact: true }) })
    .locator(".tabler-icon-brand-windows").waitFor();
  await iconOptions.getByRole("radio", { name: "Mini PC", exact: true }).click();
  assert(await button("Save").isEnabled());
  await name.fill(" ");
  assert(await button("Save").isDisabled());
  await name.fill("Workstation home");
  await button("Save").click();
  await existingThread.locator(".tabler-icon-cpu").waitFor();
  await button("Rename Workstation home").click();
  assert(await dialog.getByRole("radio", { name: "Mini PC", exact: true }).isChecked());
  assert(await button("Save").isDisabled());
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const workstation = main.locator(".computer-row").filter({ hasText: "Workstation home" });
  // Change only the icon, then reset it without leaving the page or changing the thread.
  for (const [choice, icon] of [["Server", "server"], ["Automatic", "brand-windows"]]) {
    await button("Rename Workstation home").click();
    assert.equal(await name.inputValue(), "Workstation home");
    assert(await button("Save").isDisabled());
    await iconOptions.getByRole("radio", { name: choice, exact: true }).click();
    await button("Save").click();
    await dialog.waitFor({ state: "hidden" });
    await workstation.locator(`.computer-icon .tabler-icon-${icon}`).waitFor();
    await existingThread.locator(`.tabler-icon-${icon}`).waitFor();
  }
  assert.deepEqual(edits, ["mini", "server", null].map(icon => ({ name: "Workstation home", icon })));
  await button("Disconnect Old PC").click();
  await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
  await button("Disconnect Old PC").waitFor({ state: "hidden" });
  await button("Add new computer").click();
  await setupScreen.waitFor();
  assert(await platform("macOS").isChecked());
  await selectPlatform("Windows");
  assert.equal(await download.getAttribute("href"), release + downloads.windows);
  await main.getByText(/x64 installer.*PowerShell/).waitFor();
  await main.getByText(/install or update Codex CLI/).waitFor();
  assert.equal(await main.getByText(/https:\/\/aitg\.karilaa\.dev/).count(), 0, "Only show the address of the current site");
  await selectPlatform("macOS");
  assert.equal(await download.getAttribute("href"), release + downloads.macos);
  await main.getByText(/Apple silicon.*Applications/).waitFor();
  await page.setViewportSize({ width: 360, height: 680 });
  await selectPlatform("Linux");
  await main.getByText(linuxInstall, { exact: true }).waitFor();
  await main.getByText(/without sudo.*systemd.*ARM64/).waitFor();
  await main.getByText(/press Enter to approve in your browser/).waitFor();
  await copyCommand(linuxInstall);
  assert.equal(await main.getByText(linuxAccess, { exact: true }).count(), 0);
  assert.equal(await main.getByRole("radio").count(), 3);
  assert.equal(await download.count(), 0);
  assert(await main.locator(".chat-page").evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.equal(pairs, 0, "Choosing a platform must not issue a pairing code");
  await selectPlatform("macOS");
  assert.equal(await main.getByRole("switch", { name: /v0.0.2/ }).count(), 0);
  await main.getByText("Pair manually").click();
  await main.getByText(/Paste the code into AI KaRiLaA/).waitFor();
  await button("Get pairing code").click();
  const firstCode = main.getByText(codes[0], { exact: true });
  await firstCode.waitFor();
  await copyCommand(server.url.origin);
  await copyCommand(codes[0]);
  await main.getByText(server.url.origin, { exact: true }).waitFor();
  assert(!page.url().includes(codes[0]));
  assert(!await page.evaluate(code => JSON.stringify([localStorage, sessionStorage]).includes(code), codes[0]));
  assert(await main.locator(".chat-page").evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.clock.fastForward(16_000);
  await firstCode.waitFor({ state: "hidden" });
  await main.getByText(/code expired/i).waitFor();
  await button("Get pairing code").click();
  await main.getByText(codes[1], { exact: true }).waitFor();
  await main.getByText(/new code replaces this one immediately/).waitFor();
  await button("Get a new code").click();
  await main.getByText(codes[1], { exact: true }).waitFor({ state: "hidden" });
  await copyCommand(codes[2]);
  assert.equal(pairs, 3);
  assert(!await page.evaluate(code => JSON.stringify([localStorage, sessionStorage]).includes(code), codes[2]));
  assert(await main.locator(".chat-page").evaluate(node => node.scrollWidth <= node.clientWidth));
  devices.push(mac);
  await page.clock.runFor(2_200);
  await main.getByText(/Connected “Laptop”/).waitFor();
  assert.equal(await main.getByText(codes[2], { exact: true }).count(), 0);
  assert.equal(await main.getByRole("button", { name: "New chat", exact: true }).count(), 0);
  assert.equal(new URL(page.url()).searchParams.has("setup"), false);
  await page.setViewportSize({ width: 1280, height: 900 });
  await button("New chat").click();
  assert.equal(await composer.inputValue(), "Check project");
  devices.push(linuxReady);
  await workspace.click();
  assert.equal(await item("Cloud").getAttribute("aria-current"), "true", "Pairing must not switch the draft's target");
  await item(/Laptop.*Online/).locator(".tabler-icon-brand-apple").waitFor();
  await item(/Workstation home/).locator(".tabler-icon-brand-windows").waitFor();
  // A Linux target gets the same explicit warning and a new grant, without
  // sharing the first-use delay or browser acknowledgement with other PCs.
  await item(/Linux desktop/).click();
  await access.click();
  await fullItem.click();
  await dialog.getByText(/This includes files outside the project/).waitFor();
  await button("Allow full access").click({ timeout: 2_000 });
  await dialog.waitFor({ state: "hidden" });
  await button("Access mode · Full access").waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("chat-full-access-warning-v1:1001")), null);
  await workspace.click();
  await item(/Laptop.*Online/).waitFor();
  assert.equal(await item(/Old PC/).count(), 0);
  await item(/Laptop.*Online/).click();
  devices.pop();
  assert.equal(await dialog.count(), 0);
  assert.equal(await access.getAttribute("aria-label"), "Access mode · Auto");
  assert.equal(await folderPicker.getAttribute("aria-label"), "Project folder · Default");
  assert(await button("Send message").isDisabled(), "The local Auto switch blocks chat creation");
  await editFolder();
  await folder.fill("/Users/test/Unsaved changes");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await editFolder();
  assert.equal(await folder.inputValue(), "", "Dismissed folder edits must be discarded");
  await folder.fill("relative");
  assert(await button("Use folder").isDisabled());
  await folder.fill("/Users/test/Work notes");
  await folder.press("Enter");
  await dialog.waitFor({ state: "hidden" });
  await workspace.click();
  await item(/Laptop/).click();
  assert.equal(await folderPicker.getAttribute("aria-label"), "Project folder · /Users/test/Work notes", "Reselecting the same PC preserves the folder");
  await access.click();
  assert(await item(/^Auto/).isDisabled());
  // The local permission can change while the user is looking at the menu.
  mac.fullEnabled = false;
  await page.clock.runFor(2_200);
  await page.locator('[role="menuitem"][aria-description*="not enabled"]').waitFor();
  assert.equal(await page.getByText(/Full Disk Access/).count(), 0);
  assert(await fullItem.isEnabled());
  await fullItem.click();
  await locked.waitFor();
  await dialog.getByText(/Full Disk Access/).waitFor();
  assert.equal(await button(/^Allow full access/).count(), 0);
  assert.equal(credentials.length, 0);
  mac.fullEnabled = true;
  await page.clock.runFor(2_200);
  await button("Review warning").waitFor();
  assert.equal(credentials.length, 0, "Local opt-in alone must not request a grant");
  await button("Review warning").click();
  const allow = button(/^Allow full access/);
  await allow.waitFor();
  assert(await allow.isDisabled());
  mac.fullEnabled = false;
  await page.clock.runFor(2_200);
  await locked.waitFor();
  assert.equal(await allow.count(), 0);
  mac.fullEnabled = true;
  await page.clock.runFor(5_200);
  await button("Review warning").waitFor();
  assert.equal(credentials.length, 1, "A permission change cancels the active warning");
  await button("Review warning").click();
  await allow.waitFor();
  assert(await allow.isDisabled());
  await button("Cancel").click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await folderPicker.getAttribute("aria-label"), "Project folder · /Users/test/Work notes");
  assert.equal(await access.getAttribute("aria-label"), "Access mode · Auto");
  await access.click();
  // The local switch changed after the menu was rendered but before the click.
  // A stale list can neither start a countdown nor show stale setup instructions.
  await item(/^Full access/).waitFor();
  mac.fullEnabled = false;
  await item(/^Full access/).click();
  await locked.waitFor();
  assert.equal(credentials.length, 2);
  await button("Dismiss").click();
  await dialog.waitFor({ state: "hidden" });
  await access.click();
  await page.locator('[role="menuitem"][aria-description*="not enabled"]').waitFor();
  mac.fullEnabled = true;
  await item(/^Full access/).click();
  await allow.waitFor();
  assert(await allow.isDisabled());
  await page.setViewportSize({ width: 320, height: 640 });
  const actionLayout = () => dialog.locator(".chat-dialog-actions > button").evaluateAll(nodes =>
    nodes.map(node => node instanceof HTMLButtonElement && [node.offsetLeft, node.offsetTop, node.offsetWidth, node.offsetHeight]));
  await page.clock.runFor(500);
  const before = await actionLayout();
  assert.equal(before.length, 2);
  await page.clock.runFor(2_500);
  assert(await allow.isDisabled());
  assert.deepEqual(await actionLayout(), before);
  await page.clock.runFor(2_200);
  assert.deepEqual(await actionLayout(), before, "The buttons must stay put when the counter disappears");
  await allow.click();
  await dialog.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.deepEqual(acknowledgements, [{}, {}, {}], "Cancel or losing access does not acknowledge the warning");
  assert(!await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("one-time-")));
  await button("Access mode · Full access").waitFor();
  await button("Send message").click();
  await page.getByText("Computer disconnected. Reconnect it to continue.").waitFor();
  // A failed start may have consumed the grant. Reusing it or silently downgrading would be incorrect.
  await page.getByText(/Confirm full access again/).waitFor();
  await button("Send message").click();
  assert.equal(creations.length, 1);
  assert.equal(sent, 0);
  await dialog.getByText("/Users/test/Work notes").waitFor();
  await allow.click({ timeout: 2_000 });
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(acknowledgements.at(-1), { acknowledged: true });
  // An otherwise identical replacement connection invalidates the previous grant.
  mac.connectionId = fixtureUuid(111);
  await refresh();
  await page.getByText(/Confirm full access again/).waitFor({ timeout: 2_000 });
  await button("Send message").click();
  await allow.click({ timeout: 2_000 });
  await dialog.waitFor({ state: "hidden" });
  assert.equal(creations.length, 1);
  await button("Send message").click();
  await page.locator(".chat-device-summary").click();
  await dialog.getByText("/Users/test/Work notes").waitFor();
  assert.deepEqual(creations[1], { deviceId: mac.id, mode: "full", folder: "/Users/test/Work notes", confirmation: credentials.at(-1) });
  assert.notEqual(creations[0]?.confirmation, creations[1]?.confirmation);
  assert.equal(credentials.length, 5);
  await page.keyboard.press("Escape");
  await button("Chat actions").click();
  await page.getByRole("menuitem", { name: "Fork chat" }).waitFor();
  await item("Schedule…").click();
  await dialog.getByText(/Runs automatically when the computer is online/).waitFor();
  await dialog.getByText("Laptop", { exact: true }).waitFor();
  await dialog.getByText("Full access", { exact: true }).waitFor();
  await dialog.getByLabel("Prompt").fill("Check the project status.");
  await dialog.getByRole("button", { name: "Schedule", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0]!.threadId, new URL(page.url()).searchParams.get("thread"));
  assert.equal(schedules[0]!.intervalMinutes, 1440);
  assert.equal(schedules[0]!.prompt, "Check the project status.");
  await page.setViewportSize({ width: 320, height: 640 });
  // Wait for the compact header to replace the desktop controls after resizing.
  await page.locator(".chat-device-summary bdi").waitFor({ state: "hidden" });
  await page.waitForFunction(() => {
    const header = document.querySelector(".chat-view-header");
    return header && header.scrollWidth <= header.clientWidth;
  });
  await button(/^Scheduled · next run/).click();
  await dialog.getByRole("heading", { name: "Edit schedule" }).waitFor();
  assert.equal(await dialog.getByLabel("Prompt").inputValue(), "Check the project status.");
  assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await button("Scheduled").click();
  const scheduleRow = main.locator(".chat-schedule-row");
  await scheduleRow.getByText("Laptop", { exact: true }).waitFor();
  await scheduleRow.getByText("Full access", { exact: true }).waitFor();
  schedules[0]!.nextRunAt = Date.now() - 60_000;
  await refresh();
  await scheduleRow.getByText("Waiting to run", { exact: true }).waitFor();
  assert.equal(credentials.length, 5);
  console.log("Computer schedule, saved access mode, waiting state, desktop and mobile controls passed");
  await button("New chat").click();
  await page.setViewportSize({ width: 320, height: 640 });
  devices.push({ ...linux, id: fixtureUuid(104), name: "Linux host", online: true, verified: true });
  await workspace.click();
  const linuxHost = item(/Linux host/);
  assert(await linuxHost.evaluate(node => {
    const dot = node.querySelector<HTMLElement>('.chat-workspace-status[data-online="true"]');
    const name = node.querySelector("bdi")?.getBoundingClientRect();
    if (!dot || !name) return false;
    const bounds = dot.getBoundingClientRect();
    return dot.offsetWidth === 7 && bounds.left > name.right && bounds.left - name.right <= 8
      && bounds.top >= name.top && bounds.bottom <= name.bottom;
  }), "The dot sits immediately after the computer name, on the same line on mobile");
  await item(/Linux host/).click();
  await access.click();
  assert.equal(await page.getByText(linuxAccess, { exact: true }).count(), 0);
  await fullItem.click();
  await locked.waitFor();
  await copyCommand(linuxAccess);
  assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await button("Dismiss").click();
  await dialog.waitFor({ state: "hidden" });
  await workspace.click();
  await item(/Workstation home/).click();
  await button("Access mode · Auto").waitFor();
  assert(await page.locator(".chat-home-body").evaluate(node => node.scrollWidth <= node.clientWidth));
  await access.focus();
  await page.keyboard.press("Enter");
  assert(await fullItem.isEnabled());
  assert.equal(await page.getByText(/Windows system tray/).count(), 0);
  await fullItem.press("Enter");
  await locked.waitFor();
  await dialog.getByText(/Windows system tray/).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await access.getAttribute("aria-label"), "Access mode · Auto");
  assert.equal(credentials.length, 5, "No grant is requested for locally disabled Full access");
  await editFolder();
  assert.notEqual(await folder.getAttribute("placeholder"), windows.defaultFolder);
  for (const bad of ["C:foo", "C:\\", "C:\\foo\\..\\bar", "\\\\server\\share", "/tmp"]) {
    await folder.fill(bad);
    assert(await button("Use folder").isDisabled(), bad);
  }
  await folder.fill("C:\\Users\\Work\\Demo");
  assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
  await button("Use folder").click();
  assert.equal(await folderPicker.innerText(), "Demo");
  await folderPicker.click();
  await item(/^Default$/).click();
  assert.equal(await folderPicker.innerText(), "Default");
  assert.notEqual(await folderPicker.getAttribute("title"), windows.defaultFolder);
  await workspace.click();
  assert.equal(await item(/Workstation/).getAttribute("aria-current"), "true");
  await item("Cloud").click();
  assert.equal(await access.count(), 0);
  assert.equal(await folderPicker.count(), 0);
  await button(/Choose a workspace.*Cloud/).click();
  await item(/Workstation/).click();
  await composer.fill("Look at this draft");
  await page.reload();
  await button(/Choose a workspace.*Workstation/).waitFor();
  assert.equal(await composer.inputValue(), "Look at this draft");
  devices = devices.map(device => device.id === windows.id ? { ...device, online: false } : device);
  await page.clock.runFor(6_200);
  await page.getByText(/This computer is offline/).waitFor();
  assert(await button("Send message").isDisabled());
  await composer.press("Enter");
  assert.equal(creations.length, 2, "An offline PC must never cause a fallback to the cloud");
  devices = devices.map(device => device.id === windows.id ? { ...device, online: true } : device);
  await page.clock.runFor(6_200);
  await page.getByText(/This computer is offline/).waitFor({ state: "hidden" });
  // If the backend drops the requested PC, the draft must never be sent to a cloud chat.
  dropTarget = true;
  await button("Send message").click();
  await page.getByText("Could not start a new chat.").waitFor();
  assert.equal(await composer.inputValue(), "Look at this draft");
  assert.equal(sent, 1);
  dropTarget = false;
  await button("Send message").click();
  await page.locator(".chat-device-summary .tabler-icon-brand-windows").waitFor();
  assert.deepEqual(creations.at(-1), { deviceId: windows.id, mode: "auto" });
  // A separate page load keeps the acknowledgement, never the actual grant.
  await page.goto(new URL("/chat/", server.url).href);
  await workspace.click();
  await item(/Laptop.*Online/).click();
  await access.click();
  await fullItem.click();
  await allow.click({ timeout: 2_000 });
  assert.deepEqual(acknowledgements.at(-1), { acknowledged: true });
  assert.equal(new Set(credentials).size, 6);
  await dialog.waitFor({ state: "hidden" });
  await workspace.click();
  await item(/Laptop.*Online/).waitFor();
  assert.equal(await item("Add new computer").count(), 0);
  await page.keyboard.press("Escape");
  // Confirm an app-initiated request only after explicit approval. The key
  // survives an in-page sign-in but never travels with the login request.
  const openLink = async (secret: string) => {
    await page.goto(new URL("/chat/?view=computers#connect=" + secret, server.url).href);
    await page.waitForFunction(() => !location.hash);
    assert(!await page.evaluate(key => JSON.stringify([localStorage, sessionStorage, history.state]).includes(key), secret));
  };
  const confirm = button("Connect computer");
  await openLink(randomBytes(32).toString("hex"));
  await main.getByText(/If someone sent you this link, cancel/).waitFor();
  await button("Cancel").click();
  await confirm.waitFor({ state: "hidden" });
  await openLink(randomBytes(32).toString("hex"));
  await confirm.waitFor();
  await page.clock.fastForward(180_001);
  await main.getByText(/link is invalid or has expired/).waitFor();
  assert.equal(pairs, 3);
  assert.equal(callbacks, 0);
  await page.goto(new URL("/chat/", server.url).href);
  await composer.waitFor();
  await page.route("**/api/chat/session", route => route.fulfill({ json: { authenticated: false, loginAvailable: true } }), { times: 1 });
  await openLink(callbackSecret);
  const login = page.getByRole("link", { name: "Sign in with Telegram" });
  await login.waitFor();
  assert.equal(await login.getAttribute("target"), "_blank");
  assert(!String(await login.getAttribute("href")).includes(callbackSecret));
  await refresh();
  await confirm.waitFor();
  assert.equal(pairs, 3);
  assert.equal(callbacks, 0);
  await confirm.click();
  await main.getByText(/Waiting for the app to connect/).waitFor();
  assert.equal(callbacks, 1);
  assert.equal(pairs, 4);
  assert.equal(await confirm.count(), 0);
  assert(!await page.evaluate(code => JSON.stringify([localStorage, sessionStorage, history.state, document.body.innerText]).includes(code), codes[3]));
  devices.push({ ...linux, id: fixtureUuid(115), online: true, verified: true, name: "Paired PC" });
  await refresh();
  await main.getByText(/Connected “Paired PC”/).waitFor();
  assert.equal(await main.getByRole("button", { name: "New chat", exact: true }).count(), 0);
  await main.getByText(/Waiting for the app to connect/).waitFor({ state: "hidden" });
  // An approval in a separate tab also completes the original setup screen.
  await button("Add new computer").click();
  await setupScreen.waitFor();
  devices.push({ ...linux, id: fixtureUuid(116), online: true, verified: true, name: "Browser PC" });
  await refresh();
  await main.getByText(/Connected “Browser PC”/).waitFor();
  assert.equal(pairs, 4);
  assert.equal(await main.locator(".computer-step").count(), 0);
  // The desktop may have cancelled its request while the browser was open.
  await openLink(expiredKey.toString("hex"));
  await confirm.click();
  await main.getByText(/link is invalid or has expired/).waitFor();
  assert.equal(callbacks, 2);
  assert.equal(pairs, 5);
  assert.equal(await confirm.count(), 0);
  // A history refresh can still be reading its fixture response as the thread opens.
  await page.unrouteAll({ behavior: "wait" });
  assert.deepEqual(errors, []);
  console.log("Computer menu, setup guides, browser and manual pairing, updates, access countdown and routing passed");
} finally {
  await browser.close();
  await server.stop(true);
}

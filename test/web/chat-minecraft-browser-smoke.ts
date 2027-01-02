import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright-core";
import { CodexCredentials } from "../../src/codex/credentials.js";
import { agents, type AgentHost, type AgentSession } from "../../src/minecraft/agents.js";
import { MinecraftService } from "../../src/minecraft/service.js";
import { MinecraftStore } from "../../src/minecraft/store.js";
import { astraProfile, calciteProvider, testSetup, calciteAddress } from "../helpers/minecraft.js";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { AccessControl } from "../../src/access/control.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import { UsagePricing } from "../../src/web/usage-pricing.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { startWebServer } from "../../src/web/server.js";
import { fakeTelegramLogin, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";
import { fixtureUuid } from "./uuid-fixtures.js";
import { testMinecraftSettings } from "./minecraft-settings-smoke.js";
const live = process.argv.includes("--live");
const browser = await chromium.launch();
const root = await mkdtemp(join(tmpdir(), "mc-web-"));
const config = loadTestConfig({ ...telegramLoginConfig, WEB_ADMIN_USER_IDS: [7], WEB_PUBLIC_URL: "http://127.0.0.1", WEB_ENABLED: true,
  MINECRAFT_CLIENT_JAR: process.env.MINECRAFT_CLIENT_JAR, WEB_PORT: 0, WEB_HOST: "127.0.0.1", FILE_STORAGE_PATH: root, CODEX_AUTH_DIR: root,
  CODEX_AUTH_FILE: live ? undefined : "/nonexistent/test", OPENAI_API_KEY: undefined });
const db = createDatabase(config);
await db.initialize();
const repos = createRepos(db.db, db.search);
const access = new AccessControl(db.db);
await access.initialize();
await access.allow(42);
await access.allow(7);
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
const store = new MinecraftStore(join(root, "players"), 64 * 1024 ** 2);
const setup = testSetup(store, live ? undefined : { address: "localhost:25565", motd: "Calcite · Toybox\nPrivate test world",
  version: "26.4.1", protocol: 779, online: 0, max: 2, icon: astraProfile.head });
const credentials = new CodexCredentials(config);
const inspectChest = "interact -346 70 -30\nwait 4\nscreen";
const finishCompaction = Promise.withResolvers<void>();
const scripted = (host: AgentHost): AgentSession => {
  const call = (input: Parameters<typeof host.handle>[0]) => host.handle(input, new AbortController().signal);
  const task = { id: "chest", title: "Check chest" };
  let streaming = false;
  let compacting: AgentSession["compacting"];
  return {
    get busy() { return streaming || !!compacting; },
    get compacting() { return compacting; },
    async compact() {
      const startedAt = Date.now();
      const base = { kind: "compaction" as const, requestedAt: startedAt, startedAt };
      compacting = { ...base, status: "running", updatedAt: startedAt };
      await finishCompaction.promise;
      const finishedAt = Date.now();
      await host.message("", "compact", { role: "system", action: {
        ...base, status: "succeeded", updatedAt: finishedAt, finishedAt, messagesCompacted: null,
      } });
      compacting = undefined;
    },
    get live() { return streaming ? { startedAt: Date.now(), draft: { text: "Looking through the logs…", thinking: "" } } : undefined; },
    async reply() { return ""; }, async close() {}, async stop() {},
    async send(text) {
      if (text.startsWith("Answer for")) {
        const { generation } = await call({ tool: "mc_task", args: { ...task, state: "running" } }) as { generation: number };
        await call({ tool: "mc_play", args: { task: task.id, generation, script: inspectChest } });
        const report = await call({ tool: "mc_write", args: { name: "chest.csv", text: "oak_planks,16\nstone_bricks,48" } }) as { id: string };
        const deliver = await call({ tool: "prepare_response", args: { file_ids: [report.id] } });
        await host.message("Inspect the chest without moving anything.", "agent", { role: "system" });
        await host.message("Counted **16 planks** and **48 bricks**.", "agent");
        await call({ tool: "mc_locations", args: { action: "save", name: "Stronghold", note: "End portal", dimension: "minecraft:overworld", position: [45, 64, -101] } });
        await call({ tool: "mc_journal", args: { action: "append", text: "Bring eyes." } });
        await call({ tool: "mc_task", args: { ...task, state: "done" } });
        await host.message("Saved the **report**.\n\n| Item | Count |\n|---|---:|\n| Oak planks | 16 |\n| Stone bricks | 48 |", "bot", deliver as Parameters<AgentHost["message"]>[2]);
      } else if (text.startsWith("Look at our logs")) {
        streaming = true;
      } else if (text.startsWith("Keep this note")) {
        assert(streaming);
        streaming = false;
        await host.message("The note is here.", "bot");
      } else if (text.startsWith("Check the chest")) {
        await host.saved(fixtureUuid(2));
        await call({ tool: "mc_task", args: { ...task, state: "running" } });
        await call({ tool: "mc_ask", args: { task: task.id, title: "Which format?", choices: ["CSV", "JSON"] } });
      }
    },
  };
};
const minecraft = new MinecraftService(store, setup, live ? calciteProvider(root) : {
  async open() { return { async run() {}, async logout() {}, detach() {} }; }, async terminate() {}, close() {},
}, (id, host, saved) => live ? agents(config, credentials, id, host, saved) : scripted(host), user => access.isAllowed(user));
const web = await startWebServer({ config, db: db.db, access, telegramAuth: login.dependencies, chat, minecraft,
  repository: new ConversationRepository(db.db, repos, 999, new UsagePricing(async () => Response.json({
    fixture: { input_cost_per_token: 0.01, output_cost_per_token: 0.01 },
  })), undefined, store), logger: createLogger(config), fileResolver: new FileResolver(repos.files) });
assert(web);
config.WEB_PUBLIC_URL = web.url.origin;
const context = await browser.newContext({ viewport: { width: 1180, height: 780 } });
const page = await context.newPage();
const errors: string[] = [];
page.on("pageerror", error => errors.push(error.message));
page.on("response", r => { if (r.url().includes("/minecraft") && !r.ok()) console.log(r.status(), new URL(r.url()).pathname); });
page.setDefaultTimeout(12_000);
const button = (name: string) => page.getByRole("button", { name, exact: true });
const screenshot = async (name: string) => {
  if (process.env.MC_TEST_SHOTS) await page.screenshot({ path: join(process.env.MC_TEST_SHOTS, name + ".png"), animations: "disabled" });
};
if (!live && !config.MINECRAFT_CLIENT_JAR) {
  const names = ["hud_health","hud_food","slot_helmet","slot_chestplate","slot_leggings","slot_boots","slot_shield",
    "diamond_helmet","oak_planks","stone_bricks","diamond_pickaxe","carrot","shield"];
  await page.route("**/minecraft/textures?**", r => r.request().url().endsWith("?view=head") ? r.continue()
    : r.fulfill({ json: Object.fromEntries(names.map(n => [n, astraProfile.head])) }));
}
try {
  const [name, value] = (await login.signIn(web.url, 42)).split("=");
  await page.context().addCookies([{ name, value, url: web.url.href }]);
  await page.goto(new URL("/?view=minecraft", web.url).href);
  await button("Sign in with Microsoft").waitFor();
  await page.goto(new URL("/?view=kashka", web.url).href);
  await button("Toybox").click();
  await page.locator(".toybox-item svg.mc-icon").waitFor();
  await page.getByRole("dialog").getByText("Minecraft", { exact: true }).click();
  await button("Sign in with Microsoft").waitFor();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  await page.getByText(/Microsoft may show Nintendo Switch/).waitFor();
  await screenshot("login");
  await button("Sign in with Microsoft").click();
  await page.getByText("TEST-ONLY").waitFor();
  await page.locator(".mc-identity img").waitFor();
  assert.match(await page.locator(".mc-identity").innerText(), /astra/);
  await page.getByLabel("Server address").fill(live ? calciteAddress : "localhost:25565");
  const nickname = page.getByLabel("Owner nickname");
  assert(await button("Check server").isEnabled());
  if (!live) {
    await nickname.fill("Missing");
    await page.locator("#mc-owner-check .chat-error-text").waitFor();
    assert(await button("Check server").isDisabled());
    await nickname.fill("");
    await button("Check server").click();
    await page.locator(".mc-server").waitFor();
    assert.equal(await page.locator(".mc-owner-review").count(), 0);
    await button("Edit address").click();
  }
  await nickname.fill("builder");
  await page.locator("#mc-owner-check").filter({ hasText: "Builder" }).waitFor();
  await screenshot("server");
  await button("Check server").click();
  await page.locator(".mc-server").getByText(/Calcite/).waitFor();
  if (!live) await page.locator(".mc-server img").waitFor();
  await page.locator(".mc-owner-review").getByText("Builder").waitFor();
  const idlePolicy = page.getByText("The bot disconnects after 30 idle minutes. Unanswered questions stay saved.");
  await idlePolicy.waitFor();
  await screenshot("confirm");
  await button("Add to Toybox").click();
  await page.locator(".toybox-thread img").waitFor();
  await button("Toybox").click();
  const pickerHead = page.locator(".toybox-item img.mc-icon");
  await pickerHead.waitFor();
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>(".toybox-item img.mc-icon")?.naturalWidth);
  assert.equal(await pickerHead.evaluate(img => (img as HTMLImageElement).naturalWidth),
    await page.locator(".mc-thread img.mc-icon").evaluate(img => (img as HTMLImageElement).naturalWidth));
  await page.keyboard.press("Escape");
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert.equal(await page.locator(".mc-thread").evaluate(el => getComputedStyle(el, "::before").borderLeftWidth), "3px");
  assert.equal((await minecraft.snapshot(42)).board?.owner?.name, "Builder");
  await button("Bot settings").click();
  await page.getByRole("dialog").waitFor();
  assert.equal(await page.getByLabel("Owner nickname").inputValue(), "Builder");
  await screenshot("preferences");
  const trustWhispers = page.getByRole("checkbox", { name: "Allow unsigned owner whispers on this server" });
  assert(!await trustWhispers.isChecked());
  await trustWhispers.check();
  await button("Save").click();
  await page.getByRole("dialog").waitFor({ state: "detached" });
  assert((await minecraft.snapshot(42)).board?.trustServerWhispers);
  await button("Bot settings").click();
  assert(await trustWhispers.isChecked());
  await nickname.fill("");
  await button("Save").click();
  await page.getByRole("dialog").waitFor({state:"detached"});
  assert.equal((await minecraft.snapshot(42)).board?.owner, undefined);
  assert.equal((await db.db.query(sql`select id from toybox_threads where toy='minecraft'`)).length, 0);
  await button("Connect").click();
  await button("Disconnect").waitFor({ timeout: 25000 });
  await idlePolicy.waitFor();
  if (!live) await store.change(42, async ({ state }, log) => {
    state.last = { dimension: "minecraft:overworld", position: [-348,70,-30], health: 19, food: 17, used: 4, at: Date.now() };
    await log({ kind: "status", text: "minecraft:overworld · -348, 70, -30", snapshot: state.last });
    state.inventory = { at: Date.now(), selected: 0, slots: [
      { slot: 5, item: "minecraft:diamond_helmet", count: 1 },
      { slot: 9, item: "minecraft:oak_planks", count: 16 },
      { slot: 10, item: "minecraft:stone_bricks", count: 48 },
      { slot: 36, item: "minecraft:diamond_pickaxe", count: 1, damage: 22, maxDamage: 1561 },
      { slot: 45, item: "minecraft:shield", count: 1 },
      { slot: 37, item: "minecraft:carrot", count: 24 },
    ] };
  });
  assert.equal((await button("Stop").innerText()).trim(), "");
  assert.equal((await button("Disconnect").innerText()).trim(), "Disconnect");
  const checkMenu = async () => {
    for (const name of ["Chat","Files","Notebook","Game chat","Inventory","Route","Agent","Console"]) {
      const rect = await button(name).boundingBox();
      assert(rect && rect.x >= 0 && rect.x + rect.width <= page.viewportSize()!.width, name + " must be visible");
    }
  };
  await checkMenu();
  if (!live) {
    await button("Route").click();
    const row = page.locator('.mc-event[data-kind="status"]').last();
    await row.getByText("Overworld", { exact: true }).waitFor();
    assert.doesNotMatch(await row.innerText(), /minecraft:|status/);
    assert.deepEqual(await row.locator(".mc-axis").allTextContents(), ["X-348", "Y70", "Z-30"]);
    await button("Game chat").click();
    await page.locator('.mc-log[data-panel="chat"] select').waitFor();
    assert.doesNotMatch(await page.locator(".mc-log-tools").innerText(), /Replies/);
  }
  const waitForIcons = async () => page.waitForFunction(() => {
    const icons = Array.from(document.querySelectorAll<HTMLImageElement>(".mc-panel img"));
    const hud = Array.from(document.querySelectorAll<HTMLImageElement>(".mc-vitals .mc-hud-icon"));
    return hud.length === 2 && icons.length >= 5 && [...hud, ...icons].every(icon => icon.complete && icon.naturalWidth > 0);
  }, null, { timeout: 50000 });
  await button("Inventory").click();
  await page.locator(".mc-slot").first().waitFor();
  assert.equal(await page.locator(".mc-slot").count(), 41);
  assert.equal(await page.locator(".mc-gear .mc-slot").count(), 5);
  assert.equal(await page.locator(".mc-grid .mc-slot").count(), 27);
  assert.equal(await page.locator(".mc-hotbar .mc-slot").count(), 9);
  await waitForIcons();
  assert.equal(await page.locator(".mc-inventory input").count(), 0);
  if (live || config.MINECRAFT_CLIENT_JAR) {
    assert.deepEqual(await page.locator(".mc-hud-icon").evaluateAll(icons =>
      icons.map(icon => (icon as HTMLImageElement).naturalWidth)), [9, 9]);
  }
  if (!live) {
    await page.getByTitle("Shield × 1 · #45").click();
    await page.locator(".mc-stack").getByText(/minecraft:shield/).waitFor();
    assert.equal(await page.locator(".mc-wear").count(), 1);
    await page.getByTitle("Oak Planks × 16 · #9").click();
    await page.locator(".mc-stack").getByText(/minecraft:oak_planks/).waitFor();
    await page.getByTitle("Diamond Pickaxe × 1 · #36").click();
    await page.locator(".mc-stack").getByText(/Damage/).waitFor();
    await page.locator(".mc-stack img").waitFor();
  }
  if (live) {
    const check = { id: "inventory-check", title: "Confirm in-game inventory" };
    const signal = new AbortController().signal;
    await minecraft.handle(42, { tool: "mc_task", args: { ...check, state: "running" } }, signal);
    const generation = (await store.load(42))!.state.generation;
    const play = (script: string, inspection?: string) => minecraft.players.play(42,
      { task: check.id, generation, script, inspection }, signal);
    const planks = "minecraft:oak_planks";
    const readChest = async (script: string, inspection?: string) => {
      const plan = await play(script, inspection) as {
        inspection: string; error?: string; results: { slots: { slot: number; item: string; count: number }[] }[];
      };
      assert(!plan.error && plan.inspection, plan.error ?? "Expected an open chest");
      const stack = plan.results.at(-1)!.slots.find(s => s.item === planks);
      assert(stack && stack.count === 16);
      return { slot: stack.slot, inspection: plan.inspection };
    };
    const shift = (stack: { slot: number; inspection: string }) =>
      readChest("click-slot " + stack.slot + " shift\nwait 4\nscreen", stack.inspection);
    const original = await readChest(inspectChest);
    assert(original.slot >= 300);
    const moved = await shift(original);
    assert(moved.slot < 36);
    try {
      await page.locator(".mc-stack").getByText(/minecraft:oak_planks/).waitFor();
      await page.waitForFunction(() => document.querySelector<HTMLImageElement>(".mc-hotbar img")?.naturalWidth === 32);
      await screenshot("inventory-live");
    } finally {
      const restored = await shift(moved);
      assert(restored.slot >= 300);
      await play("close");
    }
    await minecraft.handle(42, { tool: "mc_task", args: { ...check, state: "done" } }, signal);
    await page.locator(".mc-stack").waitFor({ state: "detached" });
    const stock = await minecraft.handle(42, { tool: "mc_storage", args: { task: check.id } }, signal) as
      { totals: { item: string; stored: number }[] };
    assert.deepEqual(stock.totals, [{item:"minecraft:oak_planks",stored:16}, {item:"minecraft:stone_bricks",stored:48}]);
  } else await screenshot("inventory");
  await button("Chat").click();
  console.log("Joined. Sending task via website");
  const input = page.locator(".chat-composer-input");
  await input.fill("Check the chest at -346,70,-30 using Terra. Leave everything in place. First use mc_ask to ask me to choose CSV or JSON for the report. When I answer, save the actual counts in that format, attach the report here, and mark the task done.");
  await input.press("Enter");
  const card = page.locator(".chat-question-choices");
  await card.waitFor({ timeout: live ? 120000 : 12000 });
  await idlePolicy.waitFor();
  await screenshot("question");
  if (!live) {
    // Dismissing in another tab must leave this tab's task answerable.
    const other = await context.newPage();
    const writes: string[] = [];
    other.on("request", request => {
      if (request.method() === "POST" && request.url().includes("/toybox/minecraft")) writes.push(request.url());
    });
    await other.goto(page.url());
    const question = other.locator(".chat-question-choices");
    await question.getByRole("button", { name: "Decline", exact: true }).click();
    await question.waitFor({ state: "detached" });
    await other.reload();
    await other.getByRole("button", { name: "Pause", exact: true }).waitFor();
    assert.equal(await other.locator(".chat-transcript").getByText("Which format?", { exact: true }).count(), 0);
    assert.deepEqual(writes, []);
    await other.close();
    assert(await card.isVisible());
  }
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 724, height: 349 });
  const chatHeight = await page.locator(".mc-view .chat-viewport").evaluate(node => node.clientHeight);
  assert(chatHeight >= 90, `Only ${chatHeight}px of chat visible with tasks open in landscape`);
  assert.equal(await page.locator(".mc-menu button:visible").count(), 8);
  await page.setViewportSize(desktop);
  await button("Pause").click();
  await button("Resume").waitFor();
  await page.reload();
  await button("Resume").waitFor();
  await button("Resume").click();
  await button("Pause").waitFor();
  await card.getByRole("button", { name: /CSV/i }).click();
  await page.locator(".mc-tasks").waitFor({ state: "detached", timeout: live ? 180000 : 12000 });
  await button("Disconnect").waitFor();
  await page.locator(".chat-message").filter({ hasText: /\.csv/i }).last().waitFor({ timeout: live ? 60000 : 12000 });
  if (!live) {
    await page.locator(".chat-message table").getByText("Oak planks").waitFor();
    assert.equal(await page.locator(".chat-transcript").getByText(/Counted 16 planks/).count(), 0);
    await page.locator(".mc-thread .chat-thread-preview strong").filter({ hasText: "report" }).first().waitFor();
    assert.equal(await page.locator(".mc-thread .chat-thread-preview").textContent(), "Saved the report.");
    await page.locator(".chat-message").filter({ hasText: "chest.csv" }).first().waitFor();
  }
  if (live) {
    const snap = await minecraft.snapshot(42);
    assert(snap.messages.some(msg => msg.kind === "bot" && msg.files?.some(f => f.name.endsWith(".csv"))), "Expected the report attached to the chat");
    assert(snap.terra?.every(msg => msg.role !== "user"));
    assert(snap.terra?.some(msg => msg.role !== "system" && msg.text), "Expected an agent reply");
  }
  await idlePolicy.waitFor();
  await screenshot("done");
  let fromChat: string | undefined;
  if (!live) {
    const file = page.locator('.chat-message[data-role="assistant"] .file-card').filter({ hasText: "chest.csv" });
    await file.getByRole("button", { name: "Load file" }).click();
    const dialog = page.getByRole("dialog", { name: "chest.csv" });
    await dialog.waitFor();
    assert.match((await dialog.locator("pre").textContent())!, /oak_planks,16/);
    const saving = page.waitForEvent("download");
    await dialog.locator('a[download="chest.csv"]').click();
    fromChat = await readFile(await (await saving).path(), "utf8");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  await button("Files").click();
  const downloading = page.waitForEvent("download");
  await page.locator(".mc-file").filter({ hasText: /\.csv/i }).first().click();
  const report = await readFile(await (await downloading).path(), "utf8");
  if (!live) assert.equal(fromChat, report);
  assert.match(report, /oak[_ ]planks/i);
  assert.match(report, /stone[_ ]bricks/i);
  assert.match(report, /16/);
  assert.match(report, /48/);
  console.log("Downloaded verified counts");
  if (!live) {
    await button("Notebook").click();
    await page.locator(".mc-notebook").getByText("Stronghold").waitFor();
    await screenshot("notebook");
    await button("Journal").click();
    await page.locator(".mc-notebook").getByText("Bring eyes.").waitFor();
    const journal = page.waitForEvent("download");
    await button("Download journal").click();
    assert.match(await readFile(await (await journal).path(), "utf8"), /Bring eyes/);
    assert.equal(await page.locator(".mc-thread .tabler-icon-pin-filled").count(), 0);
    await button("Agent").click();
    await page.locator(".chat-message").filter({ hasText: "16 planks" }).waitFor();
    assert.equal(await input.count(), 0);
    await page.locator(".chat-system").filter({ hasText: "Inspect the chest" }).waitFor();
    assert.equal(await page.locator('.chat-message[data-role="user"]').count(), 0);
    await screenshot("agent");
  }
  await button("Console").click();
  await page.locator(".mc-event").first().waitFor();
  await screenshot("console");
  await page.locator('.mc-event[data-kind="action"]').filter({ hasText: inspectChest }).first().waitFor();
  const joinEvent = page.locator(".mc-event").filter({ hasText: /Joined localhost/ });
  await joinEvent.first().waitFor();
  if (!live) {
    const filter = page.locator(".mc-log-tools select");
    await filter.selectOption("chest");
    await page.locator(".mc-event").filter({ hasText: "done · Check chest" }).waitFor();
    assert.equal(await joinEvent.count(), 0);
    const exportFile = page.waitForEvent("download");
    await page.locator(".mc-log-tools button").click();
    const data = await readFile(await (await exportFile).path(), "utf8");
    const rows = data.trim().split("\n").map(line => JSON.parse(line));
    assert(rows.length >= 3 && rows.every(item => item.task === "chest"));
    await filter.selectOption("");
    await joinEvent.first().waitFor();
  }
  await button("Chat").click();
  if (!live) {
    await input.fill("Look at our logs");
    await input.press("Enter");
    await page.getByText("Looking through the logs…", { exact: false }).first().waitFor();
    assert(await input.isEnabled());
  }
  await page.locator('.mc-view input[type="file"]').first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Report test.") });
  await input.fill("Keep this note here. No further actions needed.");
  await input.press("Enter");
  await page.locator(".chat-message").filter({ hasText: "notes.txt" }).first().waitFor();
  if (!live) await page.getByText("The note is here.").first().waitFor();
  await button("Disconnect").click();
  await button("Connect").waitFor();
  await idlePolicy.waitFor({ state: "hidden" });
  if (!live) {
    await button("Connect").click();
    await button("Disconnect").waitFor();
    await button("Stop").click();
    await page.getByRole("dialog").getByText("Cancel").click();
    await button("Disconnect").waitFor();
    await button("Stop").click();
    await button("Stop and disconnect").click();
    await button("Connect").waitFor();
  }
  await page.setViewportSize({ width: 360, height: 760 });
  await page.reload();
  await page.locator(".mc-view .chat-composer-input").waitFor();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= 360));
  await screenshot("mobile");
  await button("Inventory").click();
  await page.locator(".mc-panel").first().waitFor();
  await checkMenu();
  await waitForIcons();
  await screenshot("inventory-mobile");
  assert(await page.locator(".mc-panel").first().evaluate(el => el.getBoundingClientRect().right <= 360));
  if (!live) {
    await button("Chat").click();
    await input.waitFor();
    assert.equal(await button("Compact context").count(), 0);
    await minecraft.action(42, { action: "compact" });
    await page.locator('.chat-thread-action[data-state="running"]').waitFor();
    assert(await input.isEnabled());
    finishCompaction.resolve();
    await page.locator('.chat-thread-action[data-state="succeeded"]').waitFor();
    await store.change(42, async (_, log) => {
      for (let i = 1; i <= 83; i++) await log({ kind: "bot", text: "Chest entry " + i });
    });
    const entry = (i: number) => page.locator(".chat-transcript").getByText("Chest entry " + i, { exact: true });
    await entry(83).waitFor();
    await button("Show earlier messages").click();
    await entry(1).waitFor();
    await entry(4).evaluate(node => node.scrollIntoView({ block: "center" }));
    const y = (await entry(4).boundingBox())!.y;
    await store.change(42, async (_, log) => { await log({ kind: "bot", text: "Chest entry 84" }); });
    await entry(84).waitFor({ state: "attached" });
    assert.equal(await entry(4).count(), 1);
    assert(Math.abs((await entry(4).boundingBox())!.y - y) < 2, "The message being read moved when new activity arrived.");
    const transcriptStyle = (node: Element) => {
      const { fontSize, lineHeight, gap, paddingInline, width } = getComputedStyle(node);
      return { fontSize, lineHeight, gap, paddingInline, width };
    };
    const ownerStyle = await page.locator(".chat-transcript").evaluate(transcriptStyle);
    // Use a different signed-in account so accidental owner reads cannot pass.
    for (const [offset, tokens] of [90, 155, 70, 0, 115, 40, 25].entries()) {
      if (tokens) await store.recordUsage(42, { thread: "fixture", turn: String(offset), counter: 1,
        at: Date.now() - offset * 86400000, call: { provider: "openai-codex", model: "fixture",
          inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } });
    }
    const admin = await browser.newPage({ viewport: { width: 1180, height: 860 } });
    admin.setDefaultTimeout(8000);
    admin.on("pageerror", e => errors.push(e.message));
    const [key, token] = (await login.signIn(web.url, 7)).split("=");
    await admin.context().addCookies([{ name: key, value: token, url: web.url.href }]);
    const unexpected: string[] = [];
    admin.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (path.includes("minecraft") && (req.method() !== "GET" || !path.startsWith("/api/users/42/minecraft"))) unexpected.push(path);
    });
    const main = admin.getByRole("main");
    const click = (name: string) => main.getByRole("button", { name, exact: true }).click();
    await admin.goto(new URL("/admin?user=42", web.url).href);
    await click("Minecraft");
    await main.getByText("Read only", { exact: true }).waitFor();
    await main.getByRole("img", { name: "Daily total cost in US dollars" }).waitFor();
    await main.locator(".usage-stats").getByText("$4.95", { exact: true }).last().waitFor();
    assert.equal(await main.locator(".mc-menu button").count(), 8);
    if (process.env.MC_TEST_SHOTS) await admin.screenshot({ path: join(process.env.MC_TEST_SHOTS, "admin.png") });
    const slider = main.getByRole("slider");
    await slider.press("ArrowLeft");
    await main.locator(".usage-day-detail").getByText(/Models .1.55/).waitFor();
    await main.getByRole("combobox", { name: "Cost period" }).click();
    await admin.getByRole("option", { name: "Last 30 days" }).click();
    await admin.waitForFunction(() => document.querySelector('input[type="range"]')?.getAttribute("max") === "29");
    await admin.setViewportSize({ width: 360, height: 800 });
    await main.locator(".mc-costs").evaluate(el => { if (el.scrollWidth > el.clientWidth) throw Error("Costs overflow"); });
    if (process.env.MC_TEST_SHOTS) await admin.screenshot({ path: join(process.env.MC_TEST_SHOTS, "admin-mobile.png") });
    await main.getByText("Daily breakdown (UTC)").click();
    assert.equal(await main.locator(".mc-daily tbody tr").count(), 30);
    await click("Chat");
    await main.getByText("Chest entry 84", { exact: true }).waitFor();
    assert.deepEqual(await main.locator(".chat-transcript").evaluate(transcriptStyle), ownerStyle);
    await click("Show earlier messages");
    await main.getByText("Chest entry 1", { exact: true }).waitFor();
    assert.equal(await main.locator(".chat-composer, .mc-connection, .mc-stop-trigger, .chat-question-choices").count(), 0);
    await click("Files");
    const downloaded = admin.waitForEvent("download");
    await main.locator(".mc-file").filter({ hasText: "chest.csv" }).first().click();
    assert.match(await readFile(await (await downloaded).path(), "utf8"), /oak_planks,16/);
    await click("Notebook");
    await main.getByText("Stronghold").waitFor();
    await click("Agent");
    await main.locator(".chat-message").filter({ hasText: "16 planks" }).waitFor();
    await click("Game chat");
    await main.locator(".mc-log-tools select").waitFor();
    await click("Inventory");
    await main.locator(".mc-panel").first().waitFor();
    await click("Route");
    await main.locator('.mc-event[data-kind="status"]').first().waitFor();
    await click("Console");
    await main.locator(".mc-log-tools select").selectOption("chest");
    await main.locator('.mc-event[data-kind="action"]').first().waitFor();
    await click("Costs");
    await main.locator(".usage-stats").waitFor();
    assert.deepEqual(unexpected, []);
    await admin.close();
    await testMinecraftSettings(page);

    // Use an independent account to exercise schedule isolation and keep the
    // onboarding and settings scenario within its normal write quota.
    await access.allow(43);
    await repos.users.ensure({ tgId: 43, firstName: "Bob" });
    await store.link(43, astraProfile, "fixture");
    await store.confirm(43, astraProfile.uuid, { address: "test.local", version: "26.4.1", protocol: 779, motd: "Test" });
    const [cookieName, cookieValue] = (await login.signIn(web.url, 43)).split("=");
    await page.context().addCookies([{ name: cookieName, value: cookieValue, url: web.url.href }]);
    await page.goto(new URL("/?view=minecraft", web.url).href);
    await button("Schedule…").click();
    const calendar = page.getByRole("dialog");
    await calendar.getByText(/30-minute cache/).waitFor();
    await calendar.getByLabel("Prompt").fill("Check wheat stocks.");
    await calendar.getByRole("combobox", { name: "Repeat" }).click();
    await page.getByRole("option", { name: "Custom" }).click();
    await calendar.getByLabel("Minutes between runs").fill("15");
    await button("Schedule").click();
    await calendar.waitFor({ state: "hidden" });
    assert.equal((await minecraft.snapshot(43)).board?.schedule?.intervalMinutes, 15);
    assert.equal((await minecraft.snapshot(42)).board?.schedule, undefined);
    await button("Edit schedule").click();
    assert.equal(await calendar.getByLabel("Minutes between runs").inputValue(), "15");
    await calendar.getByRole("switch", { name: "Active" }).click();
    await button("Save").click();
    await calendar.waitFor({ state: "hidden" });
    assert.equal((await minecraft.snapshot(43)).board?.schedule?.enabled, false);
    await button("Edit schedule").click();
    await button("Delete").click();
    await page.getByRole("dialog", { name: "Delete this schedule?" }).getByRole("button", { name: "Delete" }).click();
    await calendar.waitFor({ state: "hidden" });
    assert.equal((await minecraft.snapshot(43)).board?.schedule, undefined);
  }
  assert.deepEqual(errors, []);
  console.log("PASS Minecraft onboarding, task question, pause, resume, conversation reload, files, activity, player, schedules and mobile");
} catch (error) {
  await screenshot("failure").catch(() => {});
  const bot = await store.load(42);
  if (bot?.thread) console.log("Events", (await store.activity(42, bot.thread, "all")).slice(-10).map(e => [e.kind, e.text?.slice(0, 140)]));
  console.log("UI errors", errors, await page.locator('[role="alert"]').allTextContents());
  await screenshot("failed");
  throw error;
} finally {
  await browser.close();
  await web.stop();
  await db.destroy();
  await rm(root, { recursive: true, force: true });
}

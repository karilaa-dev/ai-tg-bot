import { TEST_PNG } from "../helpers/codexMedia.js";
import { ThreadBridge } from "../../src/codex/threadBridge.js";
import type { Api } from "grammy";
import { sha256Hex } from "../../src/files/hash.js";
import { callTool } from "../../src/codex/tools.js";
import { ToolActivityCollector } from "../../src/ai/toolActivity.js";
import { AccessControl } from "../../src/access/control.js";
import { fixtureUuid } from "./uuid-fixtures.js";
import { serve, type Server } from "bun";
import { sql, type SQL } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos, type Repos } from "../../src/db/repos/index.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { SandboxConsentRequired } from "../../src/files/source.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { createWebRoutes, startWebServer } from "../../src/web/server.js";
import { audioFixture } from "../helpers/audio.js";
import { fakeTelegramLogin, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";
import { usageEstimate, userLabel } from "../../src/web/types.js";
import type { WebUsageReport, WebHistory } from "../../src/web/types.js";
import type { SqlExecutor } from "../../src/db/sql.js";
import { UsageRepository } from "../../src/web/usage.js";
import { UsagePricing } from "../../src/web/usage-pricing.js";
import { DatabaseMemoryStore } from "../../src/memory/optmem/databaseStore.js";
import type { WebMemories, WebUserProfile } from "../../src/web/types.js";

// Not a stored account: admin sign-in only asks the stubbed chat service whether the user exists.
const ADMIN_ID = 900;
const telegram = fakeTelegramLogin();

describe("conversation browser", () => {
  let database: AppDatabase;
  let access: AccessControl;
  let devices: DeviceHub;
  let repos: Repos;
  let repository: ConversationRepository;
  const fetchPrices = vi.fn<() => Promise<Response>>();
  let resolver: FileResolver;
  let request: (path: string, init?: RequestInit) => Promise<Response>;
  let controller: AbortController;
  let server: Server<undefined>;
  let api: ReturnType<typeof createWebRoutes>;
  const config = loadTestConfig({ WEB_ENABLED: true, ...telegramLoginConfig, WEB_ADMIN_USER_IDS: [ADMIN_ID] });

  beforeEach(async () => {
    database = createDatabase(config);
    await database.initialize();
    access = new AccessControl(database.db);
    await access.initialize();
    devices = new DeviceHub(database.db, access);
    repos = createRepos(database.db, database.search);
    fetchPrices.mockReset().mockImplementation(async () => Response.json({
      "gpt-test": { input_cost_per_token: 2 / 1e6, output_cost_per_token: 10 / 1e6,
        cache_read_input_token_cost: 0.2 / 1e6, cache_creation_input_token_cost: 2.5 / 1e6 },
    }));
    repository = new ConversationRepository(database.db, repos, 99, new UsagePricing(fetchPrices));
    resolver = new FileResolver(repos.files);
    controller = new AbortController();
    const login = await telegram;
    api = createWebRoutes({ db: database.db, config, access, devices, repository, fileResolver: resolver, logger: createLogger(config), chat: signInOnlyChat(), telegramAuth: login.dependencies }, controller.signal);
    server = serve({ hostname: "127.0.0.1", port: 0, development: false, routes: api.routes, fetch: api.fetch });
    const cookie = await login.signIn(server.url, ADMIN_ID);
    request = (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Cookie", cookie);
      headers.set("X-Admin-Request", "1");
      return fetch(new URL(url, server.url), { ...init, headers });
    };
  });
  afterEach(async () => {
    controller.abort();
    devices.close();
    await server.stop(true);
    await api.drain();
    await database.destroy();
  });

  it("groups admin chat activity according to the conversation owner's preference", async () => {
    const first = await thread(1);
    const second = await thread(2);
    const grouped = async (id: string) => (await (await request(`/api/threads/${id}/messages`)).json() as WebHistory).groupedActivity;
    expect(await grouped(first.id)).toBe(false);
    await database.db.execute(sql`update users set cloud_activity = 1 where tg_id = 1`);
    expect(await grouped(first.id)).toBe(true);
    expect(await grouped(second.id)).toBe(false);
    expect(await repository.history(first.id)).not.toHaveProperty("groupedActivity");
  });

  it("limits Minecraft reads and pricing to a single visible user without exposing any owner actions", async () => {
    const ordinary = await thread(1);
    await usageTurn(ordinary.id);
    await thread(99);
    const path = "/api/users/1/minecraft";
    const snapshot = await request(path);
    expect(snapshot.headers.get("Cache-Control")).toBe("no-store");
    expect(await snapshot.json()).toMatchObject({ configured: false, files: [], messages: [] });
    for (const user of [99, 404]) expect((await request(`/api/users/${user}/minecraft`)).status).toBe(404);
    for (const method of ["POST", "DELETE", "PATCH"]) {
      for (const suffix of ["", "/messages", "/notebook", "/history", "/textures", "/private-players", `/files/${fixtureUuid(1)}`]) {
        expect((await request(path + suffix, { method })).status).toBe(405);
      }
    }
    for (const query of ["scope=minecraft", "scope=other&user=1", `scope=minecraft&user=1&thread=${ordinary.id}`]) {
      expect((await request("/api/usage?" + query)).status).toBe(400);
    }
    const result = await (await request("/api/usage?user=1&scope=minecraft&days=7")).json() as WebUsageReport;
    expect(result.threads).toEqual([]);
    expect(result.daily).toHaveLength(7);
    expect(result.totals).toMatchObject({ estimatedCostUsd: 0, totalTokens: 0 });
  });

  it("lists devices only for the selected user, excluding private paths and pairing credentials", async () => {
    await thread(1);
    await thread(2);
    await thread(99);
    for (const [id, name] of [[1, "Офис 100%"], [2, "Studio"], [99, "Bot"]] as const) {
      await database.db.execute(sql`insert into client_devices(id,user_id,token_hash,name,platform,default_folder,created_at)
        values (${fixtureUuid(id)}, ${id}, ${`private-${id}`}, ${name}, 'macos', '/private/path', ${id})`);
    }
    const live = { online: true, autoEnabled: true, fullEnabled: false, verified: true, clientVersion: "0.1.0", codexVersion: "0.180.0" };
    const status = vi.spyOn(devices, "status").mockImplementation(id => ({
      ...live, online: id === fixtureUuid(1), connectionId: crypto.randomUUID(), busy: false, clientUpdate: false, codexUpdate: false,
    }));
    const response = await request("/api/users/1/devices");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ items: [
      { id: fixtureUuid(1), name: "Офис 100%", platform: "macos", pairedAt: 1, ...live },
    ], nextOffset: null });
    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith(fixtureUuid(1));
    expect(await (await request("/api/users/2/devices")).json()).toEqual({ items: [
      { id: fixtureUuid(2), name: "Studio", platform: "macos", pairedAt: 2, online: false },
    ], nextOffset: null });
    status.mockRestore();
    for (const q of ["офис", "100%", "macOS"]) {
      const filtered = await request(`/api/users/1/devices?q=${encodeURIComponent(q)}`);
      expect(await filtered.json()).toMatchObject({ items: [{ name: "Офис 100%", online: false }], nextOffset: null });
    }
    for (const q of ["_", "Studio", "alice"]) {
      expect(await repository.devices(1, q, 0)).toEqual({ items: [], nextOffset: null });
    }
    await database.db.execute(sql`insert into client_devices(id,user_id,token_hash,name,platform,default_folder,created_at)
      values (${fixtureUuid(3)}, 1, 'private-3', 'Office', 'linux', '/private/path', 3)`);
    expect(await repository.devices(1, "", 0, 1)).toMatchObject({ items: [{ name: "Office" }], nextOffset: 1 });
    expect(await repository.devices(1, "", 1, 1)).toMatchObject({ items: [{ name: "Офис 100%" }], nextOffset: null });
    expect((await request("/api/admin/devices")).status).toBe(404);
    expect((await request("/api/users/99/devices")).status).toBe(404);
    expect((await request("/api/users/999/devices")).status).toBe(404);
    expect((await request("/api/users/1/devices?offset=-1")).status).toBe(400);
    expect((await request("/api/users/1/devices?q=" + "a".repeat(201))).status).toBe(400);
    expect((await request("/api/users/1/devices", { method: "DELETE" })).status).toBe(405);
    expect((await request("/api/users/1/devices", { method: "POST" })).status).toBe(405);
  });

  it("searches only visible thread messages across pagination and nested forks", async () => {
    const parent = await thread(1, "Search parent");
    const before = await repos.messages.insert({ threadId: parent.id, role: "user", content: { text: "НАЙДИ 100%_literal" }, textPlain: "НАЙДИ 100%_literal" });
    const child = await repos.threads.create({ userId: 1, topicId: null, title: "Child", parentThreadId: parent.id, forkPointMessageId: before.id });
    const after = await repos.messages.insert({ threadId: parent.id, role: "assistant", content: { text: "after-cutoff" }, textPlain: "after-cutoff" });
    const nested = await repos.threads.create({ userId: 1, topicId: null, title: "Nested", parentThreadId: child.id, forkPointMessageId: after.id });
    await thread(2, "НАЙДИ 100%_literal");
    expect((await repository.threads(1, 0, 50, "найди")).items.map(item => item.id)).toEqual(expect.arrayContaining([parent.id, child.id, nested.id]));
    expect((await repository.threads(1, 0, 50, "after-cutoff")).items.map(item => item.id)).toEqual([parent.id]);
    const first = await repository.threads(1, 0, 2, "100%_literal");
    expect(first.items).toHaveLength(2);
    expect(first.items.every(item => item.searchMatch?.messageId === before.id && item.searchMatch.text.includes("100%_literal"))).toBe(true);
    expect(first.nextOffset).toBe(2);
    const second = await repository.threads(1, first.nextOffset!, 2, "100%_literal");
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.searchMatch).toEqual({ messageId: before.id, text: "НАЙДИ 100%_literal" });
    expect(second.nextOffset).toBeNull();
    expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(3);
    expect((await repository.threads(1, 0, 50, "100___literal")).items).toEqual([]);
  });

  it("returns bounded snippets around body matches without leaking thinking, system messages or another owner's history", async () => {
    const own = await thread(1, "Title only");
    const other = await thread(2, "Foreign");
    const text = "prefix ".repeat(1500) + "needle in the middle " + "suffix ".repeat(1500);
    const hit = await repos.messages.insert({ threadId: own.id, role: "assistant", content: { text }, textPlain: text, thinking: "private thinking" });
    await repos.messages.insert({ threadId: own.id, role: "system", content: {}, textPlain: "system-secret" });
    await repos.messages.insert({ threadId: other.id, role: "assistant", content: {}, textPlain: "foreign-secret needle" });
    const result = (await repository.threads(1, 0, 50, "needle")).items;
    expect(result).toHaveLength(1);
    expect(result[0]?.searchMatch).toMatchObject({ messageId: hit.id, text: expect.stringContaining("needle in the middle") });
    expect(result[0]!.searchMatch!.text.length).toBeLessThanOrEqual(362);
    expect(JSON.stringify(result)).not.toContain("private thinking");
    expect(JSON.stringify(result)).not.toContain("foreign-secret");
    expect((await repository.threads(1, 0, 50, "system-secret")).items).toEqual([]);
    expect((await repository.threads(1, 0, 50, "Title only")).items[0]?.searchMatch).toBeNull();
  });

  it("keeps saved file references out of assistant search snippets even at the cutoff", async () => {
    const own = await thread(1);
    const marker = `[[chat-file:${fixtureUuid(1)}]]`;
    const text = `Download ${marker} here ${".".repeat(260)} ${marker}`;
    await repos.messages.insert({ threadId: own.id, role: "assistant", content: { text }, textPlain: text });
    const match = (await repository.threads(1, 0, 50, "Download")).items[0]?.searchMatch;
    expect(match?.text).toContain("Download here");
    expect(match?.text).not.toContain("[[chat-file:");
  });

  it("shows the caption and filename instead of computer file instructions in search results", async () => {
    const own = await thread(1);
    const id = fixtureUuid(1);
    const webText = "Check the photo";
    const name = "image [1].png";
    const text = `${webText}\n\n[[chat-file:${id}]] File on the computer: ${name} (793755 bytes). Use materialize_chat_files for the path.`;
    await repos.messages.insert({ threadId: own.id, role: "user", kind: "image",
      content: { text, webText, files: [{ id, name }] }, textPlain: text });
    for (const query of [webText, name]) {
      const match = (await repository.threads(1, 0, 50, query)).items[0]?.searchMatch;
      expect(match?.text).toBe(`${webText} ${name}`);
    }
    for (const query of [id, "materialize_chat_files"]) {
      expect((await repository.threads(1, 0, 50, query)).items).toHaveLength(0);
    }
  });

  it("serves private, paginated memories without enabling or changing them", async () => {
    await thread(1);
    await thread(2);
    const store = new DatabaseMemoryStore(database.db, 1);
    expect(await (await request("/api/users/1/memories")).json()).toMatchObject({ items: [], total: 0, nextOffset: null });
    expect(await store.exists()).toBe(false);
    await store.initialize();
    await store.append(Array.from({ length: 51 }, (_, i) => ["2026-10-10", `Fact ${i} <script>literal</script>`] as const));
    const other = new DatabaseMemoryStore(database.db, 2);
    await other.initialize();
    await other.append([["2026-10-10", "Private to user 2"]]);
    await repos.users.setMemoryEnabled(1, false);
    expect((await fetch(new URL("/api/users/1/memories", server.url))).status).toBe(401);
    const response = await request("/api/users/1/memories");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const first: WebMemories = await response.json();
    expect(first).toMatchObject({ enabled: false, total: 51, nextOffset: 50, user: { id: 1 } });
    expect(first.items).toHaveLength(50);
    expect(first.items[0]).toEqual({ id: 0, date: "2026-10-10", text: "Fact 0 <script>literal</script>" });
    expect(JSON.stringify(first)).not.toContain("Private to user 2");
    expect(await (await request("/api/users/1/memories?offset=50")).json()).toMatchObject({
      items: [{ id: 50, date: "2026-10-10", text: "Fact 50 <script>literal</script>" }], nextOffset: null,
    });
    for (const offset of ["-1", "1.5", "9007199254740992"]) expect((await request(`/api/users/1/memories?offset=${offset}`)).status).toBe(400);
    for (const userId of [99, 9999]) expect((await request(`/api/users/${userId}/memories`)).status).toBe(404);
    expect((await request("/api/users/1/memories", { method: "POST" })).status).toBe(405);
    expect((await repos.users.get(1))?.memory_enabled).toBe(0);
    expect(await store.length()).toBe(51);
  });

  it("shows a person's account, saved settings, activity and schedules without changing them", async () => {
    const general = await thread(1);
    const archived = await thread(1, "Old");
    await repos.threads.archive(archived.id);
    await thread(2, "Someone else");
    const hello = await message(general.id);
    await repos.messages.insert({ threadId: general.id, role: "assistant", content: {}, textPlain: "Hi" });
    await repos.messages.insert({ threadId: general.id, role: "system", content: {}, textPlain: "Not counted" });
    await attachment(general.id, hello.id, 10);
    await repos.users.setLang(1, "ru");
    await repos.users.setTimeZoneName(1, "Europe/Berlin", 60);
    const store = new DatabaseMemoryStore(database.db, 1);
    await store.initialize();
    await store.append([["2026-10-10", "One"], ["2026-10-11", "Two"]]);
    await repos.users.setMemoryEnabled(1, false);
    const schedule = await repos.schedules.create(1, { threadId: general.id, title: "Daily digest", prompt: "Summarize", intervalMinutes: 1440, nextRunAt: Date.now() + 3_600_000 });
    expect((await fetch(new URL("/api/users/1/profile", server.url))).status).toBe(401);
    const response = await request("/api/users/1/profile");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const profile: WebUserProfile = await response.json();
    expect(profile).toMatchObject({
      user: { id: 1, name: "Person 1", username: "alice" },
      allowed: false, admin: false,
      settings: { language: "ru", timeZone: "Europe/Berlin", streaming: true, memoryEnabled: false },
      stats: { threads: 2, archivedThreads: 1, webThreads: 0, messages: 2, files: 1, memories: 2, passkeys: 0 },
      schedules: [{ id: schedule.id, title: "Daily digest", threadId: general.id, enabled: true }],
    });
    expect(typeof profile.settings.timezoneOffsetMinutes).toBe("number");
    expect(profile.lastActivity).toBeGreaterThanOrEqual(profile.registeredAt);
    expect(JSON.stringify(profile)).not.toContain("Someone else");
    await access.allow(1);
    expect(await (await request("/api/users/1/profile")).json()).toMatchObject({ allowed: true });
    for (const userId of [99, 9999]) expect((await request(`/api/users/${userId}/profile`)).status).toBe(404);
    expect((await request("/api/users/abc/profile")).status).toBe(400);
    expect((await request("/api/users/1/profile", { method: "POST" })).status).toBe(405);
    expect((await repos.users.get(1))?.memory_enabled).toBe(0);
  });

  it("includes the reply being written in an admin transcript", async () => {
    const general = await thread(1);
    await message(general.id);
    expect(await (await request(`/api/threads/${general.id}/messages`)).json()).toMatchObject({ draft: null, thread: { origin: "telegram" } });
    controller.abort();
    await server.stop(true);
    await api.drain();
    controller = new AbortController();
    const login = await telegram;
    const drafts = new Map([[general.id, { text: "Half a sentence", thinking: "" }]]);
    api = createWebRoutes({ db: database.db, config, access, repository, fileResolver: resolver, logger: createLogger(config), chat: signInOnlyChat(), telegramAuth: login.dependencies,
      turnDraft: threadId => drafts.get(threadId) ?? null }, controller.signal);
    server = serve({ hostname: "127.0.0.1", port: 0, development: false, routes: api.routes, fetch: api.fetch });
    const cookie = await login.signIn(server.url, ADMIN_ID);
    const history = await (await fetch(new URL(`/api/threads/${general.id}/messages`, server.url), { headers: { Cookie: cookie } })).json();
    expect(history).toMatchObject({ draft: { text: "Half a sentence" }, messages: [{ text: "Hello" }] });
  });

  async function thread(userId = 1, title = "General") {
    await repos.users.ensure({ tgId: userId, firstName: `Person ${userId}`, username: userId === 1 ? "alice" : undefined });
    return repos.threads.create({ userId, title, topicId: null });
  }
  async function message(threadId: string, text = "Hello") {
    return repos.messages.insert({ threadId, role: "user", content: { text, hidden: "not in API" }, textPlain: text });
  }
  async function attachment(threadId: string, messageId: number, size: number, mimeType = "text/plain") {
    const file = await repos.files.insertFile({ userId: 1, threadId, messageId, name: "notes.txt", size, mimeType, type: "txt", isInline: true });
    await repos.files.rememberSource(file.id, { transport: "test", connectionKey: "default", remoteKey: String(file.id), locator: { secret: "hidden" } });
    return file;
  }

  async function usageTurn(threadId: string, options: { timestamp?: number; usage?: string | null; model?: string; status?: string; result?: boolean } = {}) {
    const user = await message(threadId);
    const assistant = options.result === false ? null : await repos.messages.insert({ threadId, role: "assistant", content: {}, textPlain: "Reply" });
    const owner = (await repos.threads.get(threadId))!;
    const timestamp = options.timestamp ?? Date.now();
    const usage = options.usage === undefined ? JSON.stringify({ inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 100 }) : options.usage;
    await database.db.execute(sql`
      insert into turn_runs(user_id, thread_id, user_message_id, chat_id, locale, status, result_message_id,
        provider, model, usage_json, accepted_at, started_at, finished_at, updated_at)
      values (${owner.user_id}, ${threadId}, ${user.id}, ${owner.user_id}, 'en', ${options.status ?? "succeeded"}, ${assistant?.id ?? null},
        'openai-codex', ${options.model ?? "gpt-test"}, ${usage}, ${timestamp}, ${timestamp}, ${timestamp}, ${timestamp})
    `);
    return assistant;
  }

  it("splits Fast from standard calls while counting VM activity only once per turn", async () => {
    const first = await thread(), second = await thread(1, "Another chat");
    const call = { provider: "openai-codex", model: "gpt-test", inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const usage = (starts: number, activeMs: number) => JSON.stringify({
      ...call, inputTokens: 200, outputTokens: 20, vm: { starts, operations: 2, activeMs },
      calls: [{ ...call, fastMode: true }, call],
    });
    const reply = await usageTurn(first.id, { usage: usage(1, 3000) });
    await usageTurn(second.id, { usage: usage(0, 1200) });
    await usageTurn((await thread(2)).id, { usage: usage(1, 5000) });
    const report = await repository.usageReport({ userId: 1, days: 0 });
    expect(report.totals.vm).toEqual({ starts: 1, operations: 4, activeMs: 4200 });
    expect(report.threads.find(t => t.id === second.id)?.vm).toEqual({ starts: 0, operations: 2, activeMs: 1200 });
    expect(report.models).toMatchObject([{ fastMode: true, totalTokens: 220 }, { fastMode: false, totalTokens: 220 }]);
    expect(report.models[0]?.estimatedCostUsd).toBeCloseTo(report.totals.estimatedCostUsd! / 2, 7);
    const message = (await repository.history(first.id)).messages.find(m => m.id === reply?.id);
    expect(message?.usage?.vm).toEqual({ starts: 1, operations: 2, activeMs: 3000 });
    expect(message?.usage?.models).toHaveLength(2);
    expect((await repository.usageReport({ threadId: first.id, days: 0 })).totals.vm).toEqual(message?.usage?.vm);
  });

  it("splits each user's Modal cost by UTC day and keeps sibling activity out of chat reports", async () => {
    const first = await thread(), second = await thread(1, "Archived sibling"), other = await thread(2), bot = await thread(99);
    await repos.threads.archive(second.id);
    const deploymentId = config.SANDBOX_DEPLOYMENT_ID, appName = config.MODAL_APP_NAME;
    for (const id of [1, 2, 99]) {
      const volume = await repos.modalWorkspaces.reserveVolume(deploymentId, id, appName);
      await repos.modalWorkspaces.bindVolume(volume, `vo-hidden-${id}`);
    }
    const today = Date.UTC(2026, 10, 18), yesterday = today - 86_400_000;
    const vm = (activeMs: number) => JSON.stringify({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
      vm: { starts: 0, operations: 2, activeMs } });
    await usageTurn(first.id, { timestamp: yesterday, usage: vm(10_000) });
    await usageTurn(first.id, { timestamp: today, usage: vm(30_000) });
    await usageTurn(second.id, { timestamp: today + 1234, usage: vm(10_000), status: "failed", result: false });
    await usageTurn(second.id, { timestamp: today + 2000, usage: vm(90_000), status: "queued", result: false });
    await usageTurn(second.id, { timestamp: today + 9000, usage: vm(90_000) });
    await usageTurn(other.id, { timestamp: today, usage: vm(5_000) });
    await usageTurn(bot.id, { timestamp: today, usage: vm(1_000) });
    const load = vi.fn(async (days: number[]) => new Map(days.map(day => [day, new Map([
      ["vo-hidden-1", day === today ? 0.04 : 0.01], ["vo-hidden-2", day === today ? 0.10 : 0.02],
      ["vo-hidden-99", 40], ["vo-hidden-unrelated", 80],
    ])])));
    const costs = new UsageRepository(database.db, 99, new UsagePricing(fetchPrices), { appName, deploymentId, load });
    const now = today + 5000;
    const all = await costs.report({ days: 2 }, now);
    expect(all.totals.modalCost?.basis).toBe("reported");
    expect(all.totals.modalCost?.usd).toBeCloseTo(0.17, 9);
    expect(all.unassignedModalCostUsd).toBe(0.02);
    expect(all.daily[0]?.modalCost?.usd).toBeCloseTo(0.03, 9);
    expect(all.daily[1]?.modalCost?.usd).toBeCloseTo(0.14, 9);
    expect(all.models[0]?.modalCost).toBeUndefined();
    expect(all.totals.estimatedCostUsd).toBeCloseTo(4 * 0.00007, 9);
    expect(all.users?.map(person => person.id)).toEqual([2, 1]);
    expect(all.users?.[0]?.modalCost?.usd).toBeCloseTo(0.12, 9);
    expect(all.users?.[1]?.modalCost?.usd).toBeCloseTo(0.05, 9);
    expect(usageEstimate(all.users![0]!).usd).toBeCloseTo(0.12 + 0.00007, 9);
    expect(load).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(all)).not.toContain("vo-hidden");
    const user = await costs.report({ userId: 1, days: 0 }, now);
    expect(user.users).toBeUndefined();
    expect(user.totals.modalCost).toEqual({ usd: 0.05, basis: "reported" });
    expect(user.unassignedModalCostUsd).toBeUndefined();
    const share = user.threads.find(t => t.id === first.id)!.modalCost;
    expect(share).toEqual({ usd: 0.04, basis: "allocated" });
    expect(user.threads.find(t => t.id === second.id)?.modalCost?.usd).toBe(0.01);
    const chat = await costs.report({ threadId: first.id }, now);
    expect(chat.users).toBeUndefined();
    expect(chat.totals.modalCost).toEqual(share);
    expect(chat.threads).toHaveLength(1);
    expect(chat.totals.recordedTurns).toBe(2);
    expect(chat.totals.vm?.activeMs).toBe(40_000);
    expect(chat.daily.map(day => day.modalCost?.usd)).toEqual([0.01, 0.03]);
    expect(JSON.stringify(chat)).not.toContain("Archived sibling");
    const filtered = await costs.report({ threadId: second.id, days: 1 }, now);
    expect(filtered.totals.modalCost?.usd).toBe(0.01);
    expect(load.mock.calls.at(-1)?.[0]).toEqual([today]);
    const quiet = await costs.report({ userId: 2, days: 2 }, now);
    expect(quiet.unassignedModalCostUsd).toBe(0.02);
    expect(quiet.totals.modalCost?.usd).toBeCloseTo(0.12, 9);
    expect(quiet.threads[0]?.modalCost?.usd).toBe(0.10);
  });

  it("keeps VM shares on the inference day when delivery finishes after midnight", async () => {
    const a = await thread(), b = await thread(1, "Sibling");
    const deploymentId = config.SANDBOX_DEPLOYMENT_ID, appName = config.MODAL_APP_NAME;
    await repos.modalWorkspaces.bindVolume(await repos.modalWorkspaces.reserveVolume(deploymentId, 1, appName), "vo-1");
    const midnight = Date.UTC(2026, 11, 24);
    const usage = JSON.stringify({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0,
      vm: { starts: 0, operations: 1, activeMs: 1000 } });
    await usageTurn(a.id, { timestamp: midnight - 20_000, usage });
    await usageTurn(b.id, { timestamp: midnight - 10_000, usage });
    await database.db.execute(sql`update turn_runs set finished_at = ${midnight + 1000} where thread_id = ${b.id}`);
    const costs = new UsageRepository(database.db, 99, new UsagePricing(fetchPrices), { appName, deploymentId,
      load: async days => new Map(days.map(day => [day, new Map(day < midnight ? [["vo-1", 0.08]] : [])])) });
    const now = midnight + 2000;
    for (const threadId of [a.id, b.id]) {
      const chat = await costs.report({ threadId }, now);
      expect(chat.totals.modalCost).toEqual({ usd: 0.04, basis: "allocated" });
      expect(chat.daily[0]?.modalCost).toEqual(chat.totals.modalCost);
    }
    const user = await costs.report({ userId: 1 }, now);
    expect(user.totals.modalCost).toEqual({ usd: 0.08, basis: "reported" });
    expect(user.daily[0]?.vm?.activeMs).toBe(2000);
    const today = await costs.report({ threadId: b.id, days: 1 }, now);
    expect(today.totals.modalCost).toBeUndefined();
    expect(today.totals.vm).toBeUndefined();
    expect(today.totals.totalTokens).toBe(15);
  });

  it("includes sandbox charges before workspace verification in all-time reports", async () => {
    const chat = await thread();
    const deploymentId = config.SANDBOX_DEPLOYMENT_ID, appName = config.MODAL_APP_NAME;
    const started = Date.UTC(2026, 11, 22);
    await database.db.execute(sql`update threads set created_at = ${started + 5000} where id = ${chat.id}`);
    await repos.modalWorkspaces.bindVolume(await repos.modalWorkspaces.reserveVolume(deploymentId, 1, appName), "vo-1");
    await repos.modalWorkspaces.reserve({ deploymentId, userId: 1, threadId: chat.id });
    const costs = new UsageRepository(database.db, 99, new UsagePricing(fetchPrices), { appName, deploymentId,
      load: async days => new Map(days.map(day => [day, new Map(day === started ? [["vo-1", 0.02]] : [])])) });
    for (const scope of [{ days: 7 }, { days: 0 }, { userId: 1 }]) {
      const report = await costs.report(scope, started + 2 * 86_400_000);
      expect(report.totals.modalCost).toEqual({ usd: 0.02, basis: "reported" });
      expect(report.unassignedModalCostUsd).toBe(0.02);
    }
  });

  it("uses the sandbox request rate once for active time with missing costs, preserving unknown history", async () => {
    const first = await thread(), old = await thread(1, "No telemetry");
    const deploymentId = config.SANDBOX_DEPLOYMENT_ID, appName = config.MODAL_APP_NAME;
    const volume = await repos.modalWorkspaces.reserveVolume(deploymentId, 1, appName);
    await repos.modalWorkspaces.bindVolume(volume, "vo-1");
    const activity = { starts: 1, operations: 4, activeMs: 3_600_000 };
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, calls: [], vm: activity };
    await usageTurn(first.id, { usage: JSON.stringify(usage) });
    await usageTurn(old.id);
    await thread(2);
    const costs = new ConversationRepository(database.db, repos, 99, new UsagePricing(fetchPrices),
      { appName, deploymentId, load: async () => new Map() });
    const report = await costs.usageReport({ userId: 1, days: 7 });
    expect(report.modalCostsIncomplete).toBe(true);
    expect(report.totals.modalCost?.basis).toBe("estimated");
    expect(report.totals.modalCost?.usd).toBeCloseTo(0.0207405, 10);
    expect(report.threads.find(t => t.id === first.id)?.modalCost).toEqual(report.totals.modalCost);
    expect(report.threads.find(t => t.id === old.id)?.modalCost).toBeUndefined();
    expect(report.threads.find(t => t.id === first.id)?.estimatedCostUsd).toBe(0);
    const all = await costs.usageReport({ days: 7 });
    expect(all.users?.[0]).toMatchObject({ id: 1, modalCostsIncomplete: true, modalCost: report.totals.modalCost });
    expect(all.users?.[1]?.modalCostsIncomplete).toBeUndefined();
    const estimate = usageEstimate(all.users![0]!);
    expect(estimate.partial).toBe(true);
    expect(estimate.usd).toBeCloseTo(0.0207405 + 0.00365, 9);
  });

  it("ranks each admin user's model settings within the period and keeps unpriced and idle accounts distinct", async () => {
    const first = await thread(), second = await thread(1, "Another thread"), unknown = await thread(2);
    await repos.users.ensure({ tgId: 3, firstName: "Quiet" });
    await usageTurn((await thread(99)).id);
    const priced = (inputTokens: number, fastMode: boolean) => {
      const call = { provider: "openai-codex", model: "gpt-test", fastMode,
        inputTokens, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
      return JSON.stringify({ ...call, calls: [call] });
    };
    await usageTurn(first.id, { usage: priced(800, true) });
    await usageTurn(second.id, { usage: priced(700, true) });
    await usageTurn(first.id, { usage: priced(1000, false) });
    await usageTurn(first.id, { timestamp: Date.now() - 10 * 86_400_000, usage: priced(3000, false) });
    await usageTurn(unknown.id, { model: "unpriced" });
    await repos.users.setLang(1, "uk");
    await repos.users.toggleStream(1);
    await repos.users.setMemoryEnabled(1, false);
    const overview = await (await request("/api/usage?days=7")).json() as WebUsageReport;
    expect(overview.users).toMatchObject([
      { id: 1, username: "alice", settings: { language: "uk", memoryEnabled: false, streaming: false }, totalTokens: 2530,
        topModel: { model: "gpt-test", fastMode: true, totalTokens: 1520 } },
      { id: 3, name: "Quiet", totalTokens: 0, estimatedCostUsd: 0, topModel: null },
      { id: 2, estimatedCostUsd: null, unpricedTurns: 1, topModel: { model: "unpriced", unknownFastModeCalls: 1 } },
    ]);
    expect(overview.users?.[0]?.estimatedCostUsd).toBeCloseTo(0.0053, 9);
    expect(usageEstimate(overview.users![1]!)).toEqual({ usd: 0, partial: false });
    expect(usageEstimate(overview.users![2]!)).toEqual({ usd: null, partial: true });
    const all = await repository.usageReport({ days: 0 });
    expect(all.users?.[0]?.topModel).toMatchObject({ model: "gpt-test", fastMode: false, totalTokens: 4020 });
  });

  it("aggregates usage by UTC day, model and thread, including archived and failed work", async () => {
    const first = await thread();
    const second = await thread(2, "Archived");
    await repos.threads.archive(second.id);
    await usageTurn(first.id);
    await usageTurn(first.id, { timestamp: Date.now() - 9 * 86_400_000 });
    await usageTurn(second.id, { status: "failed", result: false });
    const bot = await thread(99);
    await usageTurn(bot.id);
    const response = await request("/api/usage?days=7");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const report = await response.json() as WebUsageReport;
    expect(report.totals).toMatchObject({ inputTokens: 2_000, outputTokens: 200, cacheReadTokens: 4_000, cacheWriteTokens: 200,
      totalTokens: 6_400, recordedTurns: 2, missingUsageTurns: 0, unpricedTurns: 0 });
    expect(report.totals.estimatedCostUsd).toBeCloseTo(0.0073);
    expect(report.daily).toHaveLength(7);
    expect(report.daily.at(-1)?.recordedTurns).toBe(2);
    expect(report.daily.slice(0, -1).every(day => day.totalTokens === 0)).toBe(true);
    expect(report.daily.slice(0, -1).every(day => day.estimatedCostUsd === 0)).toBe(true);
    expect(report.threads).toHaveLength(2);
    expect(report.threads.find(t => t.id === second.id)?.archived).toBe(true);
    expect(report.models).toHaveLength(1);
    expect((await repository.usageReport({ days: 0 })).totals.recordedTurns).toBe(3);
    expect((await repository.usageReport({ userId: 1, days: 0 })).totals.recordedTurns).toBe(2);
  });

  it("refreshes prices across users, archived chats and past replies and keeps them on failure", async () => {
    const first = await thread();
    const second = await thread(2, "Archived");
    await usageTurn(first.id);
    const reply = await usageTurn(second.id, { timestamp: Date.now() - 100 * 86_400_000 });
    await repos.threads.archive(second.id);
    const initial = await repository.usageReport({ userId: 1, days: 7 });
    expect(initial.totals.estimatedCostUsd).toBeCloseTo(0.00365, 6);
    fetchPrices.mockResolvedValueOnce(Response.json({
      "gpt-test": { input_cost_per_token: 4e-6, output_cost_per_token: 10e-6,
        cache_read_input_token_cost: 0.2e-6, cache_creation_input_token_cost: 2.5e-6 },
    }));
    const refresh = () => request("/api/admin/usage/refresh-prices", { method: "POST" });
    const response = await refresh();
    expect(response.status).toBe(200);
    const report = await repository.usageReport({ days: 0 });
    expect(await response.json()).toEqual({ fetchedAt: report.pricing.fetchedAt });
    expect(report.threads).toHaveLength(2);
    for (const item of report.threads) expect(item.estimatedCostUsd).toBeCloseTo(0.00565, 6);
    const history = await repository.history(second.id);
    expect(history.messages.find(m => m.id === reply?.id)?.usage?.estimatedCostUsd).toBeCloseTo(0.00565, 6);
    fetchPrices.mockRejectedValueOnce(new Error("offline"));
    expect((await refresh()).status).toBe(502);
    expect((await repository.usageReport({ days: 0 })).totals).toEqual(report.totals);
    expect(fetchPrices).toHaveBeenCalledTimes(3);
  });

  it("keeps fork costs separate and attaches usage to the correct inherited and own messages", async () => {
    const parent = await thread();
    const inherited = (await usageTurn(parent.id))!;
    const child = await repos.threads.create({ userId: 1, title: "Fork", topicId: null, parentThreadId: parent.id, forkPointMessageId: inherited.id });
    await usageTurn(parent.id);
    const own = (await usageTurn(child.id))!;
    const report = await repository.usageReport({ threadId: child.id, days: 0 });
    expect(report.totals).toMatchObject({ recordedTurns: 1, totalTokens: 3_200 });
    expect(report.threads.map(t => t.id)).toEqual([child.id]);
    const history = await repository.history(child.id);
    const replies = history.messages.filter(m => m.role === "assistant");
    expect(replies.map(m => m.id)).toEqual([inherited.id, own.id]);
    expect(replies.every(m => m.usage?.totalTokens === 3_200)).toBe(true);
    expect((await repository.usageReport({ days: 0 })).totals.recordedTurns).toBe(3);
  });

  it("includes the selected user's identity without requiring the users list", async () => {
    await thread(42);
    const response = await request("/api/usage?user=42&days=30");
    expect(response.status).toBe(200);
    const report = await response.json() as WebUsageReport;
    expect(report.user).toEqual({ id: 42, name: "Person 42", username: null });
    expect(report.totals.recordedTurns).toBe(0);
    expect((await repository.usageReport({ days: 30 })).user).toBeNull();
    expect((await request("/api/usage?user=99")).status).toBe(404);
    expect((await request("/api/usage?user=404")).status).toBe(404);
  });

  it("includes every saved cache read across calls, models, turns and message details", async () => {
    const first = await thread();
    const primary = { provider: "openai-codex", model: "gpt-test", inputTokens: 250, outputTokens: 50, cacheReadTokens: 8_000, cacheWriteTokens: 0,
      fastMode: true, requestedServiceTier: "priority", serviceTier: "default", cacheReadReported: true, cacheWriteReported: false };
    const fallback = { provider: "openrouter", model: "openai/gpt-test", inputTokens: 100, outputTokens: 25, cacheReadTokens: 3_000, cacheWriteTokens: 0,
      fastMode: false, cacheReadReported: true, cacheWriteReported: true };
    const usage = JSON.stringify({ inputTokens: 350, outputTokens: 75, cacheReadTokens: 11_000, cacheWriteTokens: 0, calls: [primary, fallback] });
    const reply = await usageTurn(first.id, { usage });
    await usageTurn(first.id, { usage });
    const report = await repository.usageReport({ threadId: first.id, days: 0 });
    expect(report.totals.cacheReadTokens).toBe(22_000);
    expect(report.threads[0]?.cacheReadTokens).toBe(22_000);
    expect(report.daily.reduce((sum, day) => sum + day.cacheReadTokens, 0)).toBe(22_000);
    expect(report.models.find(model => model.provider === "openai-codex")?.cacheReadTokens).toBe(16_000);
    expect(report.models.find(model => model.provider === "openrouter")?.cacheReadTokens).toBe(6_000);
    expect(report.totals).toMatchObject({ fastModeCalls: 2, standardModeCalls: 2, unknownFastModeCalls: 0,
      cacheReadReportedCalls: 4, cacheWriteReportedCalls: 2, cacheWriteUnreportedCalls: 2, aggregateUsageEntries: 0 });
    expect(report.threads[0]?.fastModeCalls).toBe(2);
    expect(report.daily.reduce((sum, day) => sum + day.fastModeCalls, 0)).toBe(2);
    const history = await repository.history(first.id);
    expect(history.messages.find(message => message.id === reply!.id)?.usage?.cacheReadTokens).toBe(11_000);
    expect(history.messages.find(message => message.id === reply!.id)?.usage?.calls?.[0]).toMatchObject({ fastMode: true, requestedServiceTier: "priority", serviceTier: "default" });
  });

  it("uses the same recent Codex prefix for a single reply and a report across a UTC cutoff", async () => {
    const target = await thread();
    const unrelated = await thread();
    const midnight = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000;
    const usage = (inputTokens: number, cacheReadTokens: number) => {
      const counts = { inputTokens, cacheReadTokens, outputTokens: 100, cacheWriteTokens: 0 };
      return JSON.stringify({ ...counts, calls: [{ ...counts, provider: "openai-codex", model: "gpt-6.3-astra",
        cacheReadReported: true, cacheWriteReported: true, source: "assistant" }] });
    };
    await usageTurn(target.id, { timestamp: midnight - 5_000, usage: usage(2_000, 8_000) });
    await usageTurn(unrelated.id, { timestamp: midnight - 1_000, usage: usage(2_000, 9_000) });
    const reply = await usageTurn(target.id, { timestamp: midnight, usage: usage(11_000, 0) });
    await usageTurn(target.id, { timestamp: midnight + 5_000, usage: usage(2_000, 10_000) });
    await usageTurn(target.id, { timestamp: midnight + 30 * 60_000 + 5_000, usage: usage(2_000, 12_000) });
    const repo = new UsageRepository(database.db, 99, new UsagePricing(async () => Response.json({
      "gpt-6.3-astra": { input_cost_per_token: 8e-6, output_cost_per_token: 40e-6,
        cache_read_input_token_cost: 0.4e-6, cache_creation_input_token_cost: 10e-6 },
    })));
    const single = (await repo.messages([reply!.id])).get(reply!.id)!;
    expect(single).toMatchObject({ estimatedCacheReadTokens: 8_000, estimatedCacheWriteTokens: 2_000, totalTokens: 11_100 });
    const report = await repo.report({ threadId: target.id, days: 1 }, midnight + 3_600_000);
    for (const bucket of [report.totals, report.daily[0], report.threads[0], report.models[0]]) {
      expect(bucket).toMatchObject({ recordedTurns: 3, estimatedCacheReadTokens: 8_000, estimatedCacheWriteTokens: 2_000 });
      expect(bucket!.estimatedCostUsd).toBeCloseTo(single.estimatedCostUsd! + 0.0488, 9);
    }
    const prior = await repo.report({ threadId: target.id, days: 1 }, midnight);
    expect(prior.totals).toMatchObject({ recordedTurns: 1, estimatedCacheReadTokens: 0, estimatedCacheWriteTokens: 0 });
  });

  it("reports incomplete coverage without treating missing usage or unknown prices as zero", async () => {
    const first = await thread();
    await repos.messages.insert({ threadId: first.id, role: "assistant", textPlain: "Old reply", content: {} });
    await usageTurn(first.id, { usage: "broken" });
    await usageTurn(first.id, { model: "unknown" });
    await usageTurn(first.id);
    const report = await repository.usageReport({ days: 0 });
    expect(report.totals).toMatchObject({ recordedTurns: 2, missingUsageTurns: 2, unpricedTurns: 1, totalTokens: 6_400 });
    expect(report.totals.estimatedCostUsd).toBeCloseTo(0.00365);
    expect(usageEstimate(report.users![0]!)).toEqual({ usd: report.totals.estimatedCostUsd, partial: true });
    expect(report.models.find(m => m.model === "unknown")?.estimatedCostUsd).toBeNull();
    expect((await repository.history(first.id)).messages.find(m => m.text === "Old reply")?.usage).toBeNull();
  });

  it("keeps thread totals independent of the 50-message history page", async () => {
    const first = await thread();
    for (let i = 0; i < 30; i++) await usageTurn(first.id);
    expect((await repository.history(first.id)).messages).toHaveLength(50);
    expect((await repository.usageReport({ threadId: first.id, days: 0 })).totals.recordedTurns).toBe(30);
  });

  it("shows an old thread's complete activity without trailing idle months", async () => {
    const first = await thread();
    const started = Date.UTC(2020, 0, 5, 12);
    await usageTurn(first.id, { timestamp: started });
    await usageTurn(first.id, { timestamp: started + 2 * 86_400_000 });
    const response = await request(`/api/usage?thread=${first.id}&days=0`);
    expect(response.status).toBe(200);
    const report = await response.json() as WebUsageReport;
    expect(report.totals).toMatchObject({ recordedTurns: 2, totalTokens: 6_400 });
    expect(report.daily.map(day => day.date)).toEqual(["2020-01-05", "2020-01-06", "2020-01-07"]);
    expect(report.daily[1]).toMatchObject({ totalTokens: 0, estimatedCostUsd: 0 });
    // The overview still respects its selected reporting period.
    const overview = await repository.usageReport({ days: 7 });
    expect(overview.daily).toHaveLength(7);
    expect(overview.totals.recordedTurns).toBe(0);
  });

  it("pages both usage sources without losing totals or retaining years of daily buckets", async () => {
    const first = await thread();
    for (let id = 2; id <= 20; id++) await repos.users.ensure({ tgId: id });
    const now = Date.now();
    const users = await database.db.query<{ id: number }>(sql`
      insert into messages(thread_id, role, kind, content_json, text_plain, created_at) values
        ${sql.join(Array.from({ length: 501 }, () => sql`(${first.id}, 'user', 'text', '{}', 'Prompt', ${now})`), sql`, `)}
      returning id
    `);
    await database.db.execute(sql`
      insert into messages(thread_id, role, kind, content_json, text_plain, created_at) values
        ${sql.join(users.map(() => sql`(${first.id}, 'assistant', 'text', '{}', 'Untracked reply', ${now})`), sql`, `)}
    `);
    const usage = JSON.stringify({ inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 2_000, cacheWriteTokens: 100 });
    await database.db.execute(sql`
      insert into turn_runs(user_id, thread_id, user_message_id, chat_id, locale, status,
        provider, model, usage_json, accepted_at, started_at, finished_at, updated_at) values
      ${sql.join(users.sort((a, b) => a.id - b.id).map((user, i) => {
        // Deliberately use timestamps out of ID order, including activity outside the graph.
        const timestamp = i % 2 ? now - 400 * 86_400_000 : now;
        return sql`(1, ${first.id}, ${user.id}, 1, 'en', 'succeeded', 'openai-codex', 'gpt-test', ${usage},
          ${timestamp}, ${timestamp}, ${timestamp}, ${timestamp})`;
      }), sql`, `)}
    `);
    const pageSizes: number[] = [];
    const transact = database.db.transaction;
    const transaction = vi.spyOn(database.db, "transaction").mockImplementation(callback => transact(tx => callback({
      ...tx,
      query: async <T extends object>(statement: SQL): Promise<T[]> => {
        const rows = await tx.query<T>(statement);
        pageSizes.push(rows.length);
        return rows;
      },
    })));
    const report = await repository.usageReport({ days: 0 });
    transaction.mockRestore();
    // Two pages per source and a single account lookup, regardless of the number of people.
    expect(pageSizes).toEqual([500, 1, 500, 1, 20]);
    expect(report.users).toHaveLength(20);
    expect(report.users?.[0]).toMatchObject({ id: 1, missingUsageTurns: 501, totalTokens: 501 * 3_200 });
    expect(report.totals).toMatchObject({ recordedTurns: 501, missingUsageTurns: 501, totalTokens: 501 * 3_200 });
    expect(report.totals.estimatedCostUsd).toBeCloseTo(501 * 0.00365);
    expect(report.models).toHaveLength(1);
    expect(report.models[0]?.recordedTurns).toBe(501);
    expect(report.threads[0]?.totalTokens).toBe(501 * 3_200);
    expect(report.dailyTruncated).toBe(true);
    expect(report.daily).toHaveLength(365);
    expect(report.daily.reduce((sum, day) => sum + day.recordedTurns, 0)).toBe(251);
    expect(report.daily.at(-1)?.missingUsageTurns).toBe(501);
  });

  it("keeps one snapshot when a queued turn finishes between the report scans", async () => {
    const first = await thread();
    await usageTurn(first.id, { status: "queued", result: false, timestamp: 1 });
    const reply = await repos.messages.insert({ threadId: first.id, role: "assistant", content: {}, textPlain: "Reply" });
    let scanned!: () => void, resume!: () => void;
    const firstScan = new Promise<void>(resolve => { scanned = resolve; });
    const paused = new Promise<void>(resolve => { resume = resolve; });
    let reads = 0;
    const observe = (executor: SqlExecutor): SqlExecutor => ({
      ...executor,
      query: async <T extends object>(statement: SQL): Promise<T[]> => {
        const rows = await executor.query<T>(statement);
        if (++reads === 1) { scanned(); await paused; }
        return rows;
      },
      transaction: callback => executor.transaction(tx => callback(observe(tx))),
    });
    const usage = new UsageRepository(observe(database.db), 99, new UsagePricing(async () => Response.json({
      "gpt-test": { input_cost_per_token: 2 / 1e6, output_cost_per_token: 10 / 1e6,
        cache_read_input_token_cost: 0.2 / 1e6, cache_creation_input_token_cost: 2.5 / 1e6 },
    })));
    const pending = usage.report({ days: 0 });
    await firstScan;
    const delivery = database.db.execute(sql`update turn_runs set status = 'succeeded', result_message_id = ${reply.id}
      where thread_id = ${first.id}`);
    resume();
    const during = await pending;
    await delivery;
    expect(during.totals).toMatchObject({ recordedTurns: 0, missingUsageTurns: 1 });
    const after = await usage.report({ days: 0 });
    expect(after.totals).toMatchObject({ recordedTurns: 1, missingUsageTurns: 0, totalTokens: 3_200 });
    expect(after.totals.estimatedCostUsd).toBeCloseTo(0.00365);
  });

  it("does not hold a database transaction while downloading pricing", async () => {
    const first = await thread();
    await usageTurn(first.id);
    let downloading!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { downloading = resolve; });
    const paused = new Promise<void>(resolve => { release = resolve; });
    const pricing = new UsagePricing(async () => {
      downloading(); await paused;
      return Response.json({ "gpt-test": { input_cost_per_token: 1, output_cost_per_token: 1 } });
    });
    const transaction = vi.spyOn(database.db, "transaction");
    const pending = new UsageRepository(database.db, 99, pricing).report({ days: 0 });
    await started;
    try {
      expect(transaction).not.toHaveBeenCalled();
      await database.db.execute(sql`update threads set title = 'Still writable' where id = ${first.id}`);
    } finally { release(); }
    await pending;
    transaction.mockRestore();
  });

  it("validates usage filters and preserves hidden-user and method restrictions", async () => {
    const first = await thread();
    await thread(2);
    const bot = await thread(99);
    for (const query of ["days=-1", "days=8", "days=NaN", "days=", "user=0", "thread=1.5"]) expect((await request(`/api/usage?${query}`)).status).toBe(400);
    for (const query of ["user=99", `thread=${bot.id}`, `user=2&thread=${first.id}`, `thread=${fixtureUuid(9999)}`]) expect((await request(`/api/usage?${query}`)).status).toBe(404);
    expect((await request("/api/usage", { method: "POST" })).status).toBe(405);
    const head = await request("/api/usage", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("reports how long each reply took from the start of generation", async () => {
    const first = await thread();
    const startedAt = Date.now() - 12_000;
    const reply = await usageTurn(first.id, { timestamp: startedAt });
    await repos.messages.insert({ threadId: first.id, role: "assistant", content: {}, textPlain: "Reply without a turn" });
    const history = await repository.history(first.id);
    const saved = history.messages.find(item => item.id === reply!.id)!;
    expect(saved.durationMs).toBe(saved.createdAt - startedAt);
    expect(saved.durationMs).toBeGreaterThanOrEqual(12_000);
    expect(history.messages.find(item => item.text === "Reply without a turn")?.durationMs).toBeUndefined();
    expect(history.messages.filter(item => item.role === "user").every(item => item.durationMs === undefined)).toBe(true);
  });

  it("shows current thread activity through queue, generation, delivery, cancellation and completion", async () => {
    const first = await thread();
    expect((await repository.history(first.id)).thread.activity).toBeNull();
    const startedAt = Date.now() - 5_000;
    await usageTurn(first.id, { status: "queued", result: false, timestamp: startedAt });
    expect((await repository.history(first.id)).thread.activity).toEqual({ state: "queued", queuedTurns: 1, startedAt: null });
    await database.db.execute(sql`update turn_runs set status = 'running', lease_expires_at = ${Date.now() + 60_000}
      where thread_id = ${first.id}`);
    await usageTurn(first.id, { status: "queued", result: false });
    const inherited = await message(first.id);
    const fork = await repos.threads.create({ userId: 1, title: "Fork", topicId: null,
      parentThreadId: first.id, forkPointMessageId: inherited.id });
    expect((await repository.history(fork.id)).thread.activity).toBeNull();
    const assertActivity = async (state: string) => {
      const history = await (await request(`/api/threads/${first.id}/messages`)).json() as WebHistory;
      expect(history.thread.activity).toEqual({ state, queuedTurns: 1, startedAt });
      expect((await repository.threads(1, 0)).items.find(t => t.id === first.id)?.activity).toEqual(history.thread.activity);
    };
    await assertActivity("generating");
    await database.db.execute(sql`update turn_runs set cancel_requested_at = ${Date.now()} where thread_id = ${first.id} and status = 'running'`);
    await assertActivity("stopping");
    await database.db.execute(sql`update turn_runs set status = 'awaiting_delivery', cancel_requested_at = null
      where thread_id = ${first.id} and status = 'running'`);
    await assertActivity("delivering");
    await database.db.execute(sql`update turn_runs set lease_expires_at = 1 where thread_id = ${first.id} and status = 'awaiting_delivery'`);
    await assertActivity("interrupted");
    await database.db.execute(sql`update turn_runs set status = 'succeeded' where thread_id = ${first.id}`);
    expect((await repository.history(first.id)).thread.activity).toBeNull();
    expect((await repository.threads(1, 0)).items.find(t => t.id === first.id)?.activity).toBeNull();
  });

  it("counts a cancelled reply once when cancellation wins its delivery transition", async () => {
    const first = await thread();
    await usageTurn(first.id, { status: "running", result: false });
    const reply = await repos.messages.insert({ threadId: first.id, role: "assistant", content: {}, textPlain: "Unsent reply" });
    const run = (await repos.turnRuns.listForThread(first.id))[0]!;
    await database.db.execute(sql`update turn_runs set cancel_requested_at = ${Date.now()} where id = ${run.id}`);
    expect(await repos.turnRuns.markAwaitingDelivery(run.id, { resultMessageId: reply.id })).toBe(false);
    await repos.turnRuns.markCancelled(run.id);
    const report = await repository.usageReport({ threadId: first.id, days: 0 });
    expect(report.totals).toMatchObject({ recordedTurns: 1, missingUsageTurns: 0, unpricedTurns: 0, totalTokens: 3_200 });
    expect(report.totals.estimatedCostUsd).toBeCloseTo(0.00365);
    expect((await repository.history(first.id)).messages.find(m => m.id === reply.id)?.usage?.recordedTurns).toBe(1);
    expect((await repos.turnRuns.listForThread(first.id))[0]).toMatchObject({ status: "cancelled", result_message_id: reply.id, delivery_status: "pending" });
  });

  it("aborts a usage scan between pages and releases its database snapshot", async () => {
    const first = await thread();
    await usageTurn(first.id);
    const abort = new AbortController();
    const transact = database.db.transaction;
    let reads = 0;
    const transaction = vi.spyOn(database.db, "transaction").mockImplementation(callback => transact(tx => callback({
      ...tx,
      query: async <T extends object>(statement: SQL): Promise<T[]> => {
        const rows = await tx.query<T>(statement);
        if (++reads === 1) setTimeout(() => abort.abort(new Error("Client disconnected")), 0);
        return rows;
      },
    })));
    try {
      await expect(repository.usageReport({ days: 0 }, abort.signal)).rejects.toThrow("Client disconnected");
      expect(reads).toBe(1);
      await database.db.execute(sql`update threads set title = 'Writable after abort' where id = ${first.id}`);
    } finally { transaction.mockRestore(); }
    expect((await repository.usageReport({ days: 0 })).totals.recordedTurns).toBe(1);
  });

  it("passes a disconnected HTTP client's abort signal to usage reporting", async () => {
    let entered!: () => void, cancelled!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const stopped = new Promise<void>(resolve => { cancelled = resolve; });
    const report = vi.spyOn(repository, "usageReport").mockImplementation(async (_scope, signal) => {
      expect(signal).toBeDefined();
      entered();
      await new Promise<void>((_resolve, reject) => signal!.addEventListener("abort", () => {
        cancelled(); reject(signal!.reason);
      }, { once: true }));
      throw new Error("Unexpected completion");
    });
    const abort = new AbortController();
    const pending = request("/api/usage", { signal: abort.signal }).catch(error => error);
    try {
      await started;
      abort.abort();
      await stopped;
      await pending;
      await api.drain();
    } finally { report.mockRestore(); }
  });

  it("uses saved identity, literal search, stable recent activity ordering, and pages", async () => {
    const first = await thread();
    const second = await thread(2);
    const old = await message(first.id);
    const recent = await message(second.id);
    await database.db.execute(sql`update threads set created_at = 1`);
    await database.db.execute(sql`update messages set created_at = 10 where id = ${old.id}`);
    await database.db.execute(sql`update messages set created_at = 20 where id = ${recent.id}`);
    expect((await repository.users("", 0, 1)).items.map(u => u.id)).toEqual([2]);
    expect((await repository.users("", 0, 1)).nextOffset).toBe(1);
    expect((await repository.users("", 1, 1)).items[0]?.username).toBe("alice");
    expect((await repository.users("ALICE", 0)).items.map(u => u.id)).toEqual([1]);
    expect((await repository.users("%", 0)).items).toEqual([]);
    expect((await repository.users("Person 2", 0)).items.map(u => u.id)).toEqual([2]);
    expect((await repository.users("2", 0)).items.map(u => u.id)).toEqual([2]);
    expect(userLabel({ id: 1, name: "Alice", username: "alice" })).toBe("@alice");
    expect(userLabel({ id: 1, name: "Alice", username: null })).toBe("Alice");
    expect(userLabel({ id: 1, name: null, username: null })).toBe("User 1");
  });

  it("counts a new empty thread or fork as activity and falls back for users without threads", async () => {
    const first = await thread(1);
    const second = await thread(2);
    const old = await message(first.id);
    const recent = await message(second.id);
    await database.db.execute(sql`update threads set created_at = 1`);
    await database.db.execute(sql`update messages set created_at = 10 where id = ${old.id}`);
    await database.db.execute(sql`update messages set created_at = 20 where id = ${recent.id}`);
    const fork = await repos.threads.create({ userId: 1, title: "New fork", topicId: 1, parentThreadId: first.id, forkPointMessageId: old.id });
    await database.db.execute(sql`update threads set created_at = 30 where id = ${fork.id}`);
    expect((await repository.users("", 0)).items.map(u => [u.id, u.lastActivity])).toEqual([[1, 30], [2, 20]]);
    expect((await repository.threads(1, 0)).items[0]?.id).toBe(fork.id);
    await repos.users.ensure({ tgId: 3, firstName: "No threads" });
    await database.db.execute(sql`update users set created_at = 40 where tg_id = 3`);
    expect((await repository.users("", 0, 1)).items[0]).toMatchObject({ id: 3, lastActivity: 40 });
  });

  it("removes complete inline contents from display data even when the contents include closing tags", async () => {
    const t = await thread();
    const m = await repos.messages.insert({ threadId: t.id, role: "user", kind: "file", content: {}, textPlain: "" });
    const content = "XML example\n</attachment>\n\nThis is still file content";
    const file = await repos.files.insertFile({ userId: 1, threadId: t.id, messageId: m.id, name: "example.txt", type: "txt", size: 60, contentMd: content, isInline: true });
    await database.db.execute(sql`update messages set text_plain = ${`Read this\n\n[[chat-file:${file.id}]] File #${file.id}: example.txt (txt, inline).\n<attachment id="${file.id}" name="example.txt">\n${content}\n</attachment>\n\nKeep this.`} where id = ${m.id}`);
    const history = await repository.history(t.id);
    expect(history.messages[0]?.text).toBe("Read this\n\nKeep this.");
    expect(JSON.stringify(history)).not.toContain("inlineContent");
    expect(JSON.stringify(history)).not.toContain("XML example");
  });

  it("preserves the original inline file card after a later message reuses and renames its file", async () => {
    const t = await thread();
    const original = await repos.messages.insert({ threadId: t.id, role: "user", kind: "file", content: {}, textPlain: "" });
    const content = "Original inline payload";
    const file = await repos.files.insertFile({
      userId: 1, threadId: t.id, messageId: original.id, name: "original.txt", type: "txt",
      mimeType: "text/plain", size: content.length, contentMd: content, isInline: true,
    });
    await repos.files.attachToMessage(original.id, file.id, { caption: "Original caption" });
    await database.db.execute(sql`update messages set text_plain = ${`Original caption\n\n[[chat-file:${file.id}]] File #${file.id}: original.txt (txt, inline).\n<attachment id="${file.id}" name="original.txt">\n${content}\n</attachment>`} where id = ${original.id}`);
    const expectedOriginal = {
      id: original.id, text: "Original caption",
      attachments: [{ id: file.id, name: "original.txt", caption: "Original caption" }],
    };
    expect((await repository.history(t.id)).messages).toMatchObject([expectedOriginal]);

    const reused = await repos.messages.insert({
      threadId: t.id, role: "user", kind: "file", content: {},
      textPlain: `Later caption\n\n[[chat-file:${file.id}]] File #${file.id}: later-name.txt (txt, inline).\n<attachment id="${file.id}" name="later-name.txt">\n${content}\n</attachment>`,
    });
    await repos.files.attachToMessage(reused.id, file.id, { displayName: "later-name.txt", caption: "Later caption" });

    const history = await repository.history(t.id);
    expect(history.messages).toMatchObject([
      expectedOriginal,
      { id: reused.id, text: "Later caption", attachments: [{ id: file.id, name: "later-name.txt", caption: "Later caption" }] },
    ]);
    expect(JSON.stringify(history)).not.toContain("[[chat-file:");
    expect(JSON.stringify(history)).not.toContain("<attachment");
    expect(JSON.stringify(history)).not.toContain(content);
    expect((await repository.history(t.id, reused.id)).messages).toMatchObject([expectedOriginal]);
  });

  it("searches Unicode names regardless of case before paginating", async () => {
    for (const [tgId, firstName] of [[1, "Дмитрий"], [2, "ДМИТРИЙ"], [3, "Élodie"], [4, "100%_\\\\"], [5, "İΣΟΣ"]] as const) {
      await repos.users.ensure({ tgId, firstName });
    }
    for (const query of ["Дмитрий", "дмитрий", "ДМИТРИЙ"]) {
      expect((await repository.users(query, 0, 1)).items.map(u => u.id)).toEqual([2]);
      expect((await repository.users(query, 1, 1)).items.map(u => u.id)).toEqual([1]);
    }
    expect((await repository.users("ÉLODIE", 0)).items.map(u => u.id)).toEqual([3]);
    expect((await repository.users("%_\\\\", 0)).items.map(u => u.id)).toEqual([4]);
    for (const query of ["İΣΟΣ", "i̇σος"]) {
      expect((await repository.users(query, 0)).items.map(u => u.id)).toEqual([5]);
    }
    await repos.users.ensure({ tgId: 5, firstName: "Renamed", username: "НОВОЕ" });
    expect((await repository.users("i̇σος", 0)).items).toEqual([]);
    expect((await repository.users("новое", 0)).items.map(u => u.id)).toEqual([5]);
  });

  it("hides existing bot records from lists, search, and direct history access", async () => {
    const botThread = await thread(99);
    await thread(1);
    expect((await repository.users("", 0)).items.map(u => u.id)).toEqual([1]);
    for (const query of ["99", "Person 99"]) expect((await repository.users(query, 0)).items).toEqual([]);
    expect((await request("/api/users/99/threads")).status).toBe(404);
    expect((await request(`/api/threads/${botThread.id}/messages`)).status).toBe(404);
    expect(await repos.users.get(99)).toBeDefined();
  });

  it("requires explicit manual sandbox consent and tries non-sandbox copies first", async () => {
    const t = await thread();
    const m = await message(t.id);
    const file = await attachment(t.id, m.id, 5);
    const modal = vi.fn(async (_source, _signal, _max, policy) => {
      if (!policy.allowSandboxStart) throw new SandboxConsentRequired();
      return Buffer.from("hello");
    });
    resolver.registry.register({ transport: "modal", connectionKey: "default", fetch: modal });
    await repos.files.rememberSource(file.id, { transport: "modal", connectionKey: "default", remoteKey: "sandbox", locator: {} });
    const url = `/api/threads/${t.id}/files/${file.id}`;
    const pending = await request(`${url}?mode=auto`);
    expect(pending.status).toBe(409);
    expect(await pending.json()).toMatchObject({ code: "sandbox_consent_required" });
    expect((await request(`${url}?mode=download`)).status).toBe(409);
    expect((await request(`${url}?mode=auto&sandbox=start`)).status).toBe(400);
    expect((await request(`${url}?sandbox=no`)).status).toBe(400);
    const consentUrl = `${url}?mode=download&sandbox=start`;
    const consentHeaders = { "X-Conversation-Sandbox-Consent": "start", "Sec-Fetch-Site": "same-origin" };
    expect((await request(consentUrl)).status).toBe(400);
    expect((await request(consentUrl, { method: "HEAD" })).status).toBe(400);
    expect((await request(consentUrl, { method: "OPTIONS", headers: { Origin: "https://attacker.test", "Access-Control-Request-Headers": "X-Conversation-Sandbox-Consent" } })).status).toBe(405);
    for (const headers of [{}, { "Sec-Fetch-Site": "same-origin" }, { ...consentHeaders, "Sec-Fetch-Site": "cross-site" }, { ...consentHeaders, "Sec-Fetch-Site": "same-site" }] as Record<string, string>[]) {
      expect((await request(consentUrl, { method: "POST", headers })).status).toBe(403);
    }
    expect(modal.mock.calls.every(call => !call[3].allowSandboxStart)).toBe(true);
    expect(await (await request(consentUrl, { method: "POST", headers: consentHeaders })).text()).toBe("hello");
    expect(modal.mock.calls.at(-1)?.[3]).toEqual({ allowSandboxStart: true, stopAfterRead: true });
    modal.mockClear();
    resolver.registry.register({ transport: "test", connectionKey: "default", fetch: async () => Buffer.from("hello") });
    expect(await (await request(`${url}?mode=auto`)).text()).toBe("hello");
    expect(modal).not.toHaveBeenCalled();
  });

  it("includes archived threads, paginates history, and refreshes the latest message", async () => {
    const t = await thread();
    await repos.threads.archive(t.id);
    const ids: number[] = [];
    for (let i = 0; i < 55; i++) ids.push((await message(t.id, `Message ${i}`)).id);
    expect((await repository.threads(1, 0)).items[0]?.archived).toBe(true);
    const latest = await repository.history(t.id);
    expect(latest.messages.map(m => m.id)).toEqual(ids.slice(5));
    expect((await repository.history(t.id, latest.olderCursor!)).messages.map(m => m.id)).toEqual(ids.slice(0, 5));
    await repos.messages.setThinking(ids.at(-1)!, "Saved thinking");
    expect((await repository.history(t.id, undefined, ids.at(-1))).messages[0]?.thinking).toBe("Saved thinking");
    const serialized = JSON.stringify(latest);
    expect(serialized).not.toContain("content_json");
    expect(serialized).not.toContain("pi_session");
  });

  it("honors nested fork cutoffs and preserves shared attachment names/captions", async () => {
    const parent = await thread();
    const first = await message(parent.id, "Inherited");
    const second = await message(parent.id, "Later parent message");
    const child = await repos.threads.create({ userId: 1, topicId: 2, title: "Child", parentThreadId: parent.id, forkPointMessageId: second.id });
    const own = await message(child.id, "Child message");
    const grandchild = await repos.threads.create({ userId: 1, topicId: 3, title: "Grandchild", parentThreadId: child.id, forkPointMessageId: first.id });
    const grandOwn = await message(grandchild.id, "Grandchild message");
    const file = await attachment(parent.id, first.id, 5);
    await repos.files.attachToMessage(own.id, file.id, { displayName: "shared.txt", caption: "Shared caption" });
    const hiddenFile = await attachment(parent.id, second.id, 5);
    const visible = await repository.history(grandchild.id);
    expect(visible.messages.map(m => m.id)).toEqual([first.id, grandOwn.id]);
    expect((await repository.history(child.id)).messages.at(-1)?.attachments[0]).toMatchObject({ id: file.id, name: "shared.txt", caption: "Shared caption" });
    expect((await repository.file(child.id, file.id)).name).toBe("shared.txt");
    expect((await repository.file(grandchild.id, file.id)).name).toBe("notes.txt");
    expect((await request(`/api/threads/${grandchild.id}/files/${hiddenFile.id}`)).status).toBe(404);
    const stranger = await thread(2);
    expect((await request(`/api/threads/${stranger.id}/files/${file.id}`)).status).toBe(404);
  });

  it("downloads canonical files reused by another user only through visible associations", async () => {
    const owner = await thread(1);
    const original = await message(owner.id);
    const file = await attachment(owner.id, original.id, 5);
    const other = await thread(2);
    const before = await message(other.id);
    const reused = await message(other.id);
    await repos.files.attachToMessage(reused.id, file.id, { displayName: "reused.txt" });
    resolver.registry.register({ transport: "test", connectionKey: "default", fetch: async () => Buffer.from("hello") });
    expect((await repository.history(other.id)).messages.at(-1)?.attachments[0]?.id).toBe(file.id);
    expect(await (await request(`/api/threads/${other.id}/files/${file.id}`)).text()).toBe("hello");
    const fork = await repos.threads.create({ userId: 2, title: "Before reuse", topicId: 1, parentThreadId: other.id, forkPointMessageId: before.id });
    expect((await request(`/api/threads/${fork.id}/files/${file.id}`)).status).toBe(404);
    const unrelated = await thread(3);
    expect((await request(`/api/threads/${unrelated.id}/files/${file.id}`)).status).toBe(404);
  });

  it("orders attachments by creation time with UUIDs breaking timestamp ties", async () => {
    const t = await thread();
    const m = await message(t.id);
    const files = [await attachment(t.id, m.id, 5), await attachment(t.id, m.id, 5), await attachment(t.id, m.id, 5)]
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const older = files[2]!;
    await database.db.execute(sql`update files set created_at = case when id = ${older.id} then 10 else 20 end`);
    const history = await repository.history(t.id);
    expect(history.messages[0]?.attachments.map(file => file.id)).toEqual([older.id, files[0]!.id, files[1]!.id]);
  });

  it("projects shared history metadata without losing each recipient message's names or captions", async () => {
    const owner = await thread(1);
    const original = await message(owner.id);
    const image = await repos.files.insertFile({
      userId: 1, threadId: owner.id, messageId: original.id, type: "image", name: "owner-private-image.png",
      mimeType: "image/png", size: 5, summary: "owner-private-generation-prompt", isInline: true,
    });
    const document = await repos.files.insertFile({
      userId: 1, threadId: owner.id, messageId: original.id, type: "txt", name: "owner-private-project.txt",
      mimeType: "text/plain", size: 5, isInline: true,
    });
    await database.db.execute(sql`update files set created_at = case when id = ${image.id} then 1 else 2 end`);
    const recipient = await thread(2);
    const first = await message(recipient.id, "My first caption");
    await repos.files.attachToMessage(first.id, image.id, { displayName: "my-first-image.png", caption: "My first caption" });
    await repos.files.attachToMessage(first.id, document.id, { caption: "My document caption" });
    const second = await repos.messages.insert({
      threadId: recipient.id, role: "user", kind: "file", content: {}, textPlain: "An unrecognized image card",
    });
    await repos.files.attachToMessage(second.id, image.id, { displayName: "my-second-image.png", caption: "My second caption" });
    await repos.files.attachToMessage(second.id, document.id, { displayName: "my-later-document.txt" });
    const card = await repos.messages.insert({
      threadId: recipient.id, role: "user", kind: "file", content: { caption: "My saved caption" },
      textPlain: `My saved caption\n\n[[chat-file:${image.id}]] [image #${image.id}: My saved image description]`,
    });
    await repos.files.attachToMessage(card.id, image.id, { displayName: "my-card-image.png", caption: "My saved caption" });

    const history = await repository.history(recipient.id);
    expect(history.messages).toMatchObject([
      { id: first.id, text: "My first caption", attachments: [
        { id: image.id, name: "my-first-image.png", caption: "My first caption", description: null },
        { id: document.id, name: `attachment-${document.id}.txt`, caption: "My document caption" },
      ] },
      { id: second.id, text: "An unrecognized image card", attachments: [
        { id: image.id, name: "my-second-image.png", caption: "My second caption", description: null },
        { id: document.id, name: "my-later-document.txt", caption: null },
      ] },
      { id: card.id, text: "My saved caption", attachments: [
        { id: image.id, name: "my-card-image.png", caption: "My saved caption", description: "My saved image description" },
      ] },
    ]);
    expect(JSON.stringify(history)).not.toContain("owner-private");
    expect((await repository.history(owner.id)).messages[0]?.attachments).toMatchObject([
      { id: image.id, name: "owner-private-image.png", description: "owner-private-generation-prompt" },
      { id: document.id, name: "owner-private-project.txt" },
    ]);
    expect(await repos.files.get(image.id)).toMatchObject({ name: "owner-private-image.png", summary: "owner-private-generation-prompt" });
    expect(await repos.files.get(document.id)).toMatchObject({ name: "owner-private-project.txt" });
  });

  it("projects history metadata by fork scope even when canonical messages are outside the page", async () => {
    const parent = await thread();
    const first = await message(parent.id);
    const visible = await repos.files.insertFile({
      userId: 1, threadId: parent.id, messageId: first.id, type: "image", name: "visible.png",
      size: 5, summary: "Visible image description", isInline: true,
    });
    const later = await message(parent.id);
    const hidden = await repos.files.insertFile({
      userId: 1, threadId: parent.id, messageId: later.id, type: "image", name: "private-after-fork.png",
      size: 5, summary: "Private description after fork", isInline: true,
    });
    await database.db.execute(sql`update files set created_at = case when id = ${visible.id} then 1 else 2 end`);
    await repos.files.attachToMessage(later.id, visible.id, { displayName: "private-after-fork-rename.png" });
    await repos.files.attachToMessage(later.id, hidden.id, { displayName: "private-after-fork-display.png" });
    const child = await repos.threads.create({ userId: 1, topicId: 1, title: "Child", parentThreadId: parent.id, forkPointMessageId: later.id });
    const grandchild = await repos.threads.create({ userId: 1, topicId: 2, title: "Grandchild", parentThreadId: child.id, forkPointMessageId: first.id });
    const own = await message(grandchild.id, "Reused images");
    await repos.files.attachToMessage(own.id, visible.id);
    await repos.files.attachToMessage(own.id, hidden.id, { caption: "My caption" });

    const refreshed = await repository.history(grandchild.id, undefined, own.id);
    expect(refreshed.messages).toMatchObject([{ id: own.id, attachments: [
      { id: visible.id, name: "visible.png", description: "Visible image description" },
      { id: hidden.id, name: `attachment-${hidden.id}.png`, caption: "My caption", description: null },
    ] }]);
    expect(JSON.stringify(refreshed)).not.toContain("private-after-fork");
    expect(JSON.stringify(refreshed)).not.toContain("Private description after fork");
    expect((await repository.history(grandchild.id, own.id)).messages).toMatchObject([{ id: first.id, attachments: [
      { id: visible.id, name: "visible.png", description: "Visible image description" },
    ] }]);
  });

  it("reuses a saved preview after the turn reaches the image limit", async () => {
    const t = await thread();
    const bridge = new ThreadBridge({ db: database, repos, config, logger: createLogger(config), user: (await repos.users.get(1))!, thread: t });
    await bridge.beginTurn({ chatId: 1, api: {} as Api, resolveFile: async () => { throw new Error("unexpected"); } });
    const signal = new AbortController().signal;
    const preview = async (size: number) => {
      const pixels = await new Bun.Image(TEST_PNG).resize(size, size).png().buffer();
      return bridge.toolImages!.fromContent("render_pdf_pages", [
        { type: "inputImage", imageUrl: "data:image/png;base64," + pixels.toString("base64") },
      ], signal);
    };
    const first = await preview(1);
    for (let size = 2; size <= 24; size++) await preview(size);
    expect(repos.messages.liveToolImages.size).toBe(24);
    expect(await preview(25)).toEqual([]);
    expect(await preview(1)).toEqual(first);
    expect(repos.messages.liveToolImages.size).toBe(24);
    await bridge.endTurn();
  });

  it("scopes live and saved tool images to their own chat and visible forks without attaching them", async () => {
    const t = await thread();
    const unrelated = await thread(2);
    const before = await message(t.id);
    const bridge = new ThreadBridge({ db: database, repos, config, logger: createLogger(config), user: (await repos.users.get(1))!, thread: t });
    const signal = new AbortController().signal;
    const pixels = await new Bun.Image(TEST_PNG).resize(480, 360).png().buffer();
    const content = [{ type: "inputImage" as const, imageUrl: "data:image/png;base64," + pixels.toString("base64") }];
    const source = { transport: "test", connectionKey: "default", remoteKey: "plot", locator: {} };
    const file = await repos.files.insertFile({ threadId: t.id, messageId: before.id, userId: 1,
      type: "image", name: "plot.png", mimeType: "image/png", size: pixels.length, isInline: true });
    await repos.files.rememberSource(file.id, source);
    const resolveFile = vi.fn(async () => ({ bytes: pixels, size: pixels.length, contentSha256: sha256Hex(pixels), mimeType: "image/png", source }));
    await bridge.beginTurn({ userMessageId: before.id, chatId: 1, api: {} as Api, resolveFile });
    const images = bridge.toolImages!;
    const activity = new ToolActivityCollector();
    const loaded = await callTool(bridge.buildInput(), { tool: "load_message", callId: "1",
      arguments: { message_id: before.id, file_ids: [file.id] } }, signal, event => activity.onEvent(event), images);
    expect(loaded.success).toBe(true);
    const ids = activity.snapshot()!.calls[0]!.imageIds!;
    expect(ids).toHaveLength(1);
    expect(await images.fromPath(`/home/user/telegram-files/${file.id}--plot.png`, signal)).toEqual(ids);
    expect(await images.fromPath(`/home/user/telegram-files/${file.id}--other.png`, signal)).toEqual([]);
    expect(resolveFile).toHaveBeenCalledOnce();
    expect(await images.fromContent("render_pdf_pages", content, signal)).toEqual(ids);
    expect(await images.fromContent("render_office_preview", content, signal)).toEqual(ids);
    expect(await images.fromContent("browser_snapshot", content, signal)).toEqual([]);
    expect(await images.fromContent("load_message", [{ type: "inputImage", imageUrl: "data:image/png;base64,notAnImage" }], signal)).toEqual([]);
    expect(await images.fromPath("/home/user/workspace/../../.codex/auth.json", signal)).toEqual([]);
    const url = (threadId: string) => `/api/threads/${threadId}/tool-images/${ids[0]}`;
    const live = await request(url(t.id) + "/thumbnail");
    expect(live.headers.get("content-type")).toBe("image/webp");
    expect(live.headers.get("cache-control")).toBe("no-store");
    expect(await new Bun.Image(await live.bytes()).metadata()).toMatchObject({ width: 240, height: 180 });
    expect((await request(url(unrelated.id) + "/thumbnail")).status).toBe(404);

    const reply = await repos.messages.insert({ threadId: t.id, role: "assistant", textPlain: "Chart",
      content: { toolActivity: activity.snapshot() }, toolImageIds: [...ids, ...ids] });
    await bridge.endTurn();
    expect(repos.messages.liveToolImages.size).toBe(0);
    const result = (await repository.history(t.id)).messages.at(-1)!;
    expect(result.toolActivity?.calls[0]?.imageIds).toEqual(ids);
    expect(result.attachments).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("base64");
    const fork = async (at: number) => repos.threads.create({ userId: 1, topicId: null, title: "Fork", parentThreadId: t.id, forkPointMessageId: at });
    expect((await request(url((await fork(before.id)).id) + "/full")).status).toBe(404);
    const full = await request(url((await fork(reply.id)).id) + "/full");
    expect(await new Bun.Image(await full.bytes()).metadata()).toMatchObject({ width: 480, height: 360 });
    expect((await request(url(t.id) + "/invalid")).status).toBe(400);
    expect((await request(url(unrelated.id) + "/full")).status).toBe(404);
  });

  it("gates automatic downloads, passes byte limits, and forces active content to downloads", async () => {
    const t = await thread();
    const m = await message(t.id);
    const small = await attachment(t.id, m.id, 5);
    const large = await attachment(t.id, m.id, config.WEB_AUTOLOAD_MAX_BYTES + 1);
    const unknown = await attachment(t.id, m.id, -1);
    const missingSize = await attachment(t.id, m.id, 0);
    const fetch = vi.fn(async () => Buffer.from("hello"));
    resolver.registry.register({ transport: "test", connectionKey: "default", fetch });
    expect((await request(`/api/threads/${t.id}/files/${large.id}?mode=auto`)).status).toBe(413);
    expect((await request(`/api/threads/${t.id}/files/${unknown.id}?mode=auto`)).status).toBe(413);
    expect((await request(`/api/threads/${t.id}/files/${missingSize.id}?mode=auto`)).status).toBe(413);
    expect((await repository.history(t.id)).messages[0]?.attachments.find(f => f.id === missingSize.id)?.size).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    const response = await request(`/api/threads/${t.id}/files/${small.id}?mode=auto`);
    expect(await response.text()).toBe("hello");
    expect(fetch.mock.calls[0]).toHaveLength(4);
    expect((fetch.mock.calls[0] as unknown[])[2]).toBe(config.WEB_AUTOLOAD_MAX_BYTES);
    fetch.mockResolvedValue(Buffer.alloc(large.size));
    expect((await request(`/api/threads/${t.id}/files/${large.id}?mode=download`)).status).toBe(200);
    fetch.mockResolvedValue(Buffer.alloc(0));
    expect((await request(`/api/threads/${t.id}/files/${missingSize.id}?mode=download`)).status).toBe(200);
    const svgBytes = Buffer.from('<svg onload="alert(1)"></svg>');
    const svg = await attachment(t.id, m.id, svgBytes.length, "image/svg+xml");
    fetch.mockResolvedValue(svgBytes);
    const active = await request(`/api/threads/${t.id}/files/${svg.id}?mode=auto`);
    expect(active.headers.get("content-type")).toBe("application/octet-stream");
    expect(active.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(active.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it.each(["ogg", "mp3"] as const)("serves detected %s audio for automatic playback", async format => {
    const t = await thread();
    const m = await message(t.id);
    const bytes = audioFixture(format);
    const file = await attachment(t.id, m.id, bytes.length, "audio/ogg");
    resolver.registry.register({ transport: "test", connectionKey: "default", fetch: async () => bytes });
    const response = await request(`/api/threads/${t.id}/files/${file.id}?mode=auto`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")?.split(";")[0]).toBe(format === "ogg" ? "audio/ogg" : "audio/mpeg");
    expect(response.headers.get("content-disposition")).toMatch(/^inline/);
    expect(response.headers.get("content-security-policy")).toContain("media-src 'self' blob:");
  });

  it("reads full saved audio transcripts only at their visible message", async () => {
    const t = await thread();
    const m = await repos.messages.insert({ threadId: t.id, role: "user", kind: "file", content: {}, textPlain: "" });
    const file = await repos.files.insertFile({ userId: 1, threadId: t.id, messageId: m.id, type: "audio", name: "voice.ogg", mimeType: "audio/ogg", size: 500, isInline: false });
    const id = await repos.audioTranscripts.insert({ userId: 1, threadId: t.id, messageId: m.id, fileId: file.id }, { text: "Full saved speech", model: "test" });
    const text = `Preview\n\n[[chat-file:${file.id}]] [Audio transcript preview; full transcript saved (9000 characters). Read more with transcribe_audio(${JSON.stringify({ transcript_id: id, offset: 8000 })}).]`;
    await database.db.execute(sql`update messages set text_plain = ${text} where id = ${m.id}`);
    expect((await repository.history(t.id)).messages[0]?.attachments[0]?.transcription).toBe("Full saved speech");
    const earlier = await repos.messages.insert({ threadId: t.id, role: "user", kind: "file", content: {}, textPlain: text });
    await repos.files.attachToMessage(earlier.id, file.id);
    expect((await repository.history(t.id)).messages[1]?.attachments[0]).toMatchObject({ transcription: "Preview", transcriptionTruncated: true });
  });

  it("rejects malformed requests, hides resolver errors, and respects shutdown", async () => {
    expect((await request("/api/users?offset=-1")).status).toBe(400);
    expect((await request("/api/threads/1e3/messages")).status).toBe(400);
    expect((await request(`/api/threads/${fixtureUuid(1)}/messages?before=2&after=3`)).status).toBe(400);
    expect((await request("/api/users", { method: "POST" })).status).toBe(405);
    expect((await request("/.env")).status).toBe(404);
    const t = await thread();
    const m = await message(t.id);
    const file = await attachment(t.id, m.id, 10);
    const response = await request(`/api/threads/${t.id}/files/${file.id}`);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("hidden");
    controller.abort();
    expect((await request("/api/users")).status).toBe(503);
    expect(await startWebServer({ db: database.db, config: { ...config, WEB_ENABLED: false }, access, repository, fileResolver: resolver, logger: createLogger(config), assetsDirectory: "/missing" })).toBeUndefined();
  });
});

it("parses the website flag without treating false as truthy and validates limits", () => {
  const env = { BOT_TOKEN: "test", OPENROUTER_API_KEY: "test", TAVILY_API_KEY: "test", MODAL_TOKEN_ID: "ak-test", MODAL_TOKEN_SECRET: "as-test", MODAL_IMAGE_ID: "im-test" };
  expect(loadConfig(env).WEB_ENABLED).toBe(false);
  expect(loadConfig({ ...env, WEB_ENABLED: "false" }).WEB_ENABLED).toBe(false);
  expect(loadConfig({ ...env, WEB_ENABLED: "true", WEB_TELEGRAM_CLIENT_ID: "1", WEB_TELEGRAM_CLIENT_SECRET: "test", WEB_PUBLIC_URL: "https://chat.example" }).WEB_ENABLED).toBe(true);
  expect(() => loadConfig({ ...env, WEB_PORT: "65536" })).toThrow();
  expect(() => loadConfig({ ...env, WEB_AUTOLOAD_MAX_BYTES: "-1" })).toThrow();
});

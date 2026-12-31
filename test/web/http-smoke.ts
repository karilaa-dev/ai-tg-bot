import { AccessControl } from "../../src/access/control.js";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { sql } from "drizzle-orm";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { loadTestConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { FileResolver } from "../../src/files/resolver.js";
import { MAX_FILE_BYTES } from "../../src/files/limits.js";
import { sha256Hex } from "../../src/files/hash.js";
import { ConversationRepository, WebNotFound } from "../../src/web/repository.js";
import { startWebServer } from "../../src/web/server.js";
import { audioFixture } from "../helpers/audio.js";
import type { WebHistory } from "../../src/web/types.js";
import { UsagePricing } from "../../src/web/usage-pricing.js";
import { createCodexLoginPreview } from "./codex-preview.js";
import { fakeTelegramLogin, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";
import { DatabaseMemoryStore } from "../../src/memory/optmem/databaseStore.js";

const browser = process.argv.includes("--browser");
const preview = browser || process.argv.includes("--preview");
assert.ok(process.versions.bun, "The HTTP smoke test must run under Bun");
const temp = await mkdtemp(path.join(os.tmpdir(), "conversation-browser-"));
const ADMIN_ID = 1001;
// Browsers keep the session cookie on plain HTTP only when the public URL is loopback HTTP too.
const config = loadTestConfig({ WEB_ENABLED: true, ...telegramLoginConfig, ...(preview ? { WEB_PUBLIC_URL: "http://127.0.0.1" } : {}),
  ...(browser ? { WEB_AUTOLOAD_MAX_BYTES: 8192 } : {}),
  WEB_ADMIN_USER_IDS: [ADMIN_ID], WEB_PORT: preview && !browser ? 3005 : 0, WEB_HOST: preview && !browser ? "0.0.0.0" : "127.0.0.1" });
const db = createDatabase(config);
await db.initialize();
const repos = createRepos(db.db, db.search);
const resolver = new FileResolver(repos.files);
const payloads = new Map<string, Buffer>();
resolver.registry.register({ transport: "fixture", connectionKey: "default", fetch: async source => { if (preview && source.mimeType === "image/png") await new Promise(resolve => setTimeout(resolve, 2500)); return payloads.get(source.remoteKey)!; } });
const user = await repos.users.ensure({ tgId: ADMIN_ID, firstName: "Alice Morgan", username: "alice_m" });
const memory = new DatabaseMemoryStore(db.db, user.tg_id);
await memory.initialize();
await memory.append(Array.from({ length: 51 }, (_, index) => ["2026-10-10", index === 0
  ? "Prefers quiet mountain trails and vegetarian meals."
  : `Travel note ${index}: bring a waterproof layer for the autumn trip.`] as const));
await repos.users.setMemoryEnabled(user.tg_id, false);
await repos.users.ensure({ tgId: 1002, firstName: "Дмитрий", username: "dmitry" });
await repos.users.ensure({ tgId: 1003, firstName: "Sam Rivera" });
const thread = await repos.threads.create({ userId: user.tg_id, title: "Planning the autumn trip", topicId: null });
const archived = await repos.threads.create({ userId: user.tg_id, title: "Notes from the weekend", topicId: 2 });
await repos.threads.archive(archived.id);
for (let i = 0; i < 54; i++) await repos.messages.insert({ threadId: thread.id, role: i % 2 ? "assistant" : "user", textPlain: `Earlier message ${i + 1}`, content: {} });
await repos.messages.insert({ threadId: thread.id, role: "user", textPlain: "Can you put together a short packing list for a week in the mountains?", content: {} });
const response = await repos.messages.insert({ threadId: thread.id, role: "assistant", thinking: "Tool calls: 3 · Reasoning blocks: 1\n\n" + "Organize the list by weather, walking, and travel essentials.\n\n".repeat(30) + "- 📖 Reading file: 2\n- 💻 Running bash: 1", textPlain: "Here's a starting point for a week away.\n\n- Waterproof jacket and warm layers\n- Comfortable walking shoes\n- Water bottle and a small daypack\n- Travel documents and a first-aid kit\n\nI've attached the list so you can add your own items.\n\n```json\n{\n  \"destination\": \"mountains\",\n  \"duration\": \"7 days\"\n}\n```", content: {} });
// Synthetic usage makes the local preview and HTTP smoke exercise analytics too.
const savedMessages = await repos.messages.listThread(thread.id);
const now = Date.now();
const billingDays = new Set<number>();
for (let i = 1; i < savedMessages.length; i += 2) {
  const userMessage = savedMessages[i - 1]!;
  const assistant = savedMessages[i]!;
  const timestamp = now - Math.floor((savedMessages.length - i) / 8) * 86_400_000;
  billingDays.add(Math.floor(timestamp / 86_400_000) * 86_400_000);
  const call = { provider: "openai-codex", model: "gpt-6-astra", inputTokens: 1200 + i * 30, outputTokens: 400 + i * 20,
    cacheReadTokens: i * 22_000, cacheWriteTokens: i % 3 === 1 ? 2_129 : 0, reasoningTokens: i * 10,
    ...(i > 9 ? { fastMode: i % 3 === 0, requestedServiceTier: i % 3 === 0 ? "priority" : "default",
      serviceTier: i % 5 === 0 ? "default" : i % 3 === 0 ? "priority" : "default",
      cacheReadReported: true, cacheWriteReported: i % 3 !== 2, source: "assistant" } : {}),
  };
  await db.db.execute(sql`
    insert into turn_runs(user_id, thread_id, user_message_id, chat_id, locale, status, result_message_id,
      provider, model, usage_json, accepted_at, started_at, finished_at, updated_at)
    values (${user.tg_id}, ${thread.id}, ${userMessage.id}, ${user.tg_id}, 'en', 'succeeded', ${assistant.id},
      ${call.provider}, ${call.model}, ${JSON.stringify({ ...call, calls: [call], vm: { starts: i === 1 ? 1 : 0, operations: 1, activeMs: 2000 } })}, ${timestamp}, ${timestamp}, ${timestamp}, ${timestamp})
  `);
}
const packingList = Buffer.from("Waterproof jacket\nWalking shoes\nWater bottle\n");
const file = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, messageId: response.id, type: "txt", name: "packing-list.txt", mimeType: "text/plain", size: packingList.length, isInline: true });
payloads.set(String(file.id), packingList);
await repos.files.rememberSource(file.id, { transport: "fixture", connectionKey: "default", remoteKey: String(file.id), locator: {} });
const large = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, messageId: response.id, type: "other", name: "route-map.zip", mimeType: "application/zip", size: 6 * 1024 * 1024, isInline: false });
payloads.set(String(large.id), Buffer.alloc(6 * 1024 * 1024));
await repos.files.rememberSource(large.id, { transport: "fixture", connectionKey: "default", remoteKey: String(large.id), locator: {} });
if (!preview) await writeFile(path.join(temp, "index.html"), "<!doctype html><title>Smoke test</title>");
await repos.users.ensure({ tgId: 999, firstName: "Archive Test Bot", username: "archive_test_bot" });
if (preview) {
  const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=", "base64");
  const imageMessage = await repos.messages.insert({ threadId: thread.id, role: "user", kind: "image", textPlain: "Here is the route preview.", content: { caption: "Here is the route preview." } });
  const pictureFile = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, messageId: imageMessage.id, type: "image", name: "route-preview.png", mimeType: "image/png", size: picture.length, contentSha256: sha256Hex(picture), summary: "A saved preview of the walking route.", isInline: true });
  payloads.set(String(pictureFile.id), picture);
  await repos.files.rememberSource(pictureFile.id, { transport: "fixture", connectionKey: "default", remoteKey: String(pictureFile.id), locator: {}, mimeType: "image/png" });
  await db.db.execute(sql`update messages set text_plain = ${`Here is the route preview.\n\n[[chat-file:${pictureFile.id}]] [image #${pictureFile.id}: A saved preview of the walking route.]`} where id = ${imageMessage.id}`);
  const audioMessage = await repos.messages.insert({ threadId: thread.id, role: "user", kind: "file", textPlain: "", content: {} });
  const voice = audioFixture("ogg");
  const voiceFile = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, messageId: audioMessage.id, type: "audio", name: "telegram-voice-message.ogg", mimeType: "audio/ogg", size: voice.length, isInline: false });
  payloads.set(String(voiceFile.id), voice);
  await repos.files.rememberSource(voiceFile.id, { transport: "fixture", connectionKey: "default", remoteKey: String(voiceFile.id), locator: {}, mimeType: "audio/ogg" });
  await db.db.execute(sql`update messages set text_plain = ${`Let's take the lakeside route tomorrow.\n\n[[chat-file:${voiceFile.id}]] [Audio message transcribed above]`},
    content_json = ${JSON.stringify({ files: [{ id: voiceFile.id, telegramVoice: true }] })} where id = ${audioMessage.id}`);

  const album = await repos.messages.insert({ threadId: thread.id, role: "assistant", textPlain: "Route photos and a short clip.", content: {} });
  // One second of the FFmpeg testsrc2 pattern, encoded as VP8 at 64x48, 4 fps.
  const video = Buffer.from(await Bun.file("test/fixtures/video/pattern.webm").arrayBuffer());
  const clips = new Map([["route.webm", video]]);
  if (browser) {
    const pattern = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=360x640:rate=10:duration=1"];
    clips.set("portrait.webm", execFileSync("ffmpeg", [...pattern, "-c:v", "libvpx", "-threads", "1", "-f", "webm", "pipe:1"]));
    clips.set("trail-sounds.ogg", execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=24000:cl=mono:d=4", "-c:a", "libopus", "-b:a", "10k", "-f", "ogg", "pipe:1",
    ]));
    clips.set("audio-only.webm", execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "sine=duration=0.2", "-c:a", "libopus", "-f", "webm", "pipe:1",
    ]));
    const mov = path.join(temp, "portrait.mov");
    execFileSync("ffmpeg", [...pattern, "-frames:v", "1", "-c:v", "rawvideo", "-threads:v", "1", "-pix_fmt", "rgb24", mov]);
    clips.set("portrait.mov", Buffer.from(await Bun.file(mov).arrayBuffer()));
  }
  for (const name of ["trail.png", "hut.png", "ridge.png", "lake.png", "valley.png", ...clips.keys()]) {
    const image = name.endsWith(".png");
    const bytes = clips.get(name) ?? picture;
    const item = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, messageId: album.id, type: image ? "image" : "other",
      name, mimeType: image ? "image/png" : "application/octet-stream", size: bytes.length, contentSha256: sha256Hex(bytes), isInline: false });
    payloads.set(item.id, bytes);
    await repos.files.rememberSource(item.id, { transport: "fixture", connectionKey: "default", remoteKey: item.id, locator: {} });
  }
}
const pricing = new UsagePricing(async () => Response.json({ "gpt-6-astra": {
  input_cost_per_token: 10 / 1e6, output_cost_per_token: 50 / 1e6, cache_read_input_token_cost: 1 / 1e6,
} }));
const telegram = await fakeTelegramLogin();
// In the preview, "Sign in with Telegram" goes to a local page that approves Alice straight away.
const consent = preview ? telegram.serveAuthorizePage(ADMIN_ID, (): URL => new URL(`http://127.0.0.1:${web.url.port}`)) : undefined;
const access = new AccessControl(db.db);
await access.initialize();
const chat = signInOnlyChat("archive_test_bot");
const deploymentId = config.SANDBOX_DEPLOYMENT_ID, appName = config.MODAL_APP_NAME;
await repos.modalWorkspaces.bindVolume(await repos.modalWorkspaces.reserveVolume(deploymentId, user.tg_id, appName), "vo-test");
const repository = new ConversationRepository(db.db, repos, 999, pricing, {
  deploymentId, appName, load: async days => new Map(days.map(day => [day, new Map(billingDays.has(day) ? [["vo-test", 0.002]] : [])])),
}, {
  usageOwners: () => new Set([1002]),
  async usage() {
    return { id: "minecraft-fixture", sessions: [{ started: now - 90_000_000, ended: now - 86_400_000 }], turns: [] };
  },
});
chat.service.avatar = async () => null;
chat.service.settings = async () => ({ language: "en", timeZone: "UTC", timezoneOffsetMinutes: 0, streaming: true, cloudActivity: false, memoryEnabled: true });
chat.service.threads = async () => ({ items: [], nextOffset: null });
chat.service.schedules = async () => ({ items: [] });
chat.service.requireThread = async (userId, threadId) => {
  if ((await repos.threads.get(threadId))?.user_id !== userId) throw new WebNotFound();
};
chat.service.history = async (_userId, threadId, before, after) => ({
  ...await repository.history(threadId, before, after), autoLoadMaxBytes: config.WEB_AUTOLOAD_MAX_BYTES, maxFileBytes: MAX_FILE_BYTES,
});
const options = { db: db.db, access, development: preview && process.argv.includes("--web-dev"), config, repository, fileResolver: resolver, logger: createLogger(config), assetsDirectory: preview ? process.env.WEB_SMOKE_ASSETS ?? "dist/web" : temp, codexLogin: preview ? createCodexLoginPreview() : undefined,
  chat, telegramAuth: { ...telegram.dependencies, authorizeUrl: consent?.authorizeUrl } };
const web = (await startWebServer(options))!;
if (preview) {
  config.WEB_PUBLIC_URL = `http://127.0.0.1:${web.url.port}`;
  console.log(`Preview: ${config.WEB_PUBLIC_URL}/admin?user=${user.tg_id}&thread=${thread.id}`);
  const stop = async () => { await web.stop(); await consent?.stop(); await db.destroy(); await rm(temp, { recursive: true, force: true }); process.exit(0); };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
} else {
  const cookie = await telegram.signIn(web.url, ADMIN_ID);
  const authenticatedFetch = (url: URL, init?: RequestInit) => fetch(url, {
    ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Cookie: cookie, "X-Admin-Request": "1" },
  });
  try {
    assert.equal((await authenticatedFetch(web.url)).status, 200);
    const historyResponse = await authenticatedFetch(new URL(`/api/threads/${thread.id}/messages`, web.url));
    assert.equal(historyResponse.headers.get("cache-control"), "no-store");
    const history = await historyResponse.json() as WebHistory;
    assert.equal(history.messages.length, 50);
    assert.equal(history.user.username, "alice_m");
    assert.equal(history.messages.find(message => message.id === response.id)?.usage?.modelCalls, 1);
    const usage = await (await authenticatedFetch(new URL(`/api/usage?thread=${thread.id}&days=0`, web.url))).json();
    assert.equal(usage.totals.recordedTurns, 28);
    assert.ok(usage.totals.estimatedCostUsd > 0);
    assert.deepEqual(usage.totals.modalCost, { usd: 0.014, basis: "allocated" });
    assert.equal((await authenticatedFetch(new URL(`/api/threads/${thread.id}/files/${large.id}?mode=auto`, web.url))).status, 413);
    assert.equal((await authenticatedFetch(new URL(`/api/threads/${thread.id}/files/${large.id}?mode=download`, web.url))).status, 200);
    assert.equal((await authenticatedFetch(new URL("/.env", web.url))).status, 404);
    assert.equal((await authenticatedFetch(new URL("/api/users", web.url), { method: "POST" })).status, 405);
    await assert.rejects(startWebServer({ ...options, config: { ...config, WEB_PORT: Number(web.url.port) } }));
    await web.stop();
    const rebound = createServer();
    rebound.listen(Number(web.url.port), "127.0.0.1");
    await once(rebound, "listening");
    await new Promise<void>((resolve, reject) => rebound.close(error => error ? reject(error) : resolve()));
    assert.equal(await startWebServer({ ...options, config: { ...config, WEB_ENABLED: false } }), undefined);
    console.log("Bun HTTP smoke passed: assets, history, downloads, bind failure, shutdown, disabled mode");
  } finally {
    await web.stop();
    await db.destroy();
    await rm(temp, { recursive: true, force: true });
  }
}

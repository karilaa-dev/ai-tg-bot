import { AccessControl } from "../../src/access/control.js";
import { fixtureUuid } from "./uuid-fixtures.js";
import { copyFile, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { sha256Hex } from "../../src/files/hash.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { loadTestConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { FileResolver } from "../../src/files/resolver.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { startWebServer } from "../../src/web/server.js";
import { deferred } from "../helpers/async.js";
import { fakeTelegramLogin, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";
import { SandboxConsentRequired } from "../../src/files/source.js";

const telegram = fakeTelegramLogin();

let database: AppDatabase;
let access: AccessControl;
let assetsDirectory: string;
let web: Awaited<ReturnType<typeof startWebServer>>;
let resolver: FileResolver;
let fileUrl: URL;
let cookie: string;
let repository: ConversationRepository;
const request = (url: URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Cookie", cookie);
  headers.set("X-Admin-Request", "1");
  return fetch(url, { ...init, headers });
};

beforeEach(async () => {
  const config = loadTestConfig({ WEB_ENABLED: true, ...telegramLoginConfig, WEB_ADMIN_USER_IDS: [1], WEB_HOST: "127.0.0.1", WEB_PORT: 0 });
  database = createDatabase(config);
  await database.initialize();
    access = new AccessControl(database.db);
    await access.initialize();
  const repos = createRepos(database.db, database.search);
  await repos.users.ensure({ tgId: 1, firstName: "Alice" });
  const thread = await repos.threads.create({ userId: 1, topicId: null, title: "Test" });
  const message = await repos.messages.insert({ threadId: thread.id, role: "user", textPlain: "Hello", content: {} });
  const file = await repos.files.insertFile({ userId: 1, threadId: thread.id, messageId: message.id, type: "txt", name: "test.txt", size: 5, contentSha256: sha256Hex("hello"), mimeType: "text/plain", isInline: true });
  await repos.files.rememberSource(file.id, { transport: "fixture", connectionKey: "default", remoteKey: "file", locator: {} });
  resolver = new FileResolver(repos.files);
  assetsDirectory = await mkdtemp(path.join(tmpdir(), "bun-web-test-"));
  await Promise.all([
    writeFile(path.join(assetsDirectory, "index.html"), "<!doctype html><title>Archive</title>"),
    writeFile(path.join(assetsDirectory, "admin.html"), "<title>Admin viewer</title>"),
    writeFile(path.join(assetsDirectory, "chat.webmanifest"), '{"start_url":"/chat/"}'),
    writeFile(path.join(assetsDirectory, "service-worker.js"), "// Chat worker"),
    writeFile(path.join(assetsDirectory, "app.js"), "window.loaded = true;"),
    writeFile(path.join(assetsDirectory, "style.css"), "body { color: blue; }"),
    writeFile(path.join(assetsDirectory, "index-123abc45.js"), "window.hashed = true;"),
    // Route chunks as the split production build names them.
    writeFile(path.join(assetsDirectory, "chat-app-9a0ntrzm.js"), "export const chat = true;"),
    writeFile(path.join(assetsDirectory, "admin-app-7eafyjbe.js"), "export const admin = true;"),
    writeFile(path.join(assetsDirectory, "index-123abc45.css"), "body { color: red; }"),
    writeFile(path.join(assetsDirectory, "index-123abc45.html"), "<!doctype html><title>Uncached</title>"),
    writeFile(path.join(assetsDirectory, "index-123abc45.js.map"), "source code"),
    writeFile(path.join(assetsDirectory, "private.txt"), "not an asset"),
    copyFile(new URL("../../assets/logo.jpg", import.meta.url), path.join(assetsDirectory, "logo.jpg")),
    copyFile(new URL("../../assets/logo.jpg", import.meta.url), path.join(assetsDirectory, "logo-123abc45.jpg")),
  ]);
  await symlink(path.join(assetsDirectory, "private.txt"), path.join(assetsDirectory, "symlink.js"));
  repository = new ConversationRepository(database.db, repos);
  const login = await telegram;
  const chat = signInOnlyChat();
  chat.service.requireThread = async (userId, threadId) => {
    expect(userId).toBe(1);
    expect(threadId).toBe(thread.id);
  };
  await access.allow(1);
  web = await startWebServer({ db: database.db, config, access, repository, fileResolver: resolver, logger: createLogger(config), assetsDirectory, chat, telegramAuth: login.dependencies });
  cookie = await login.signIn(web!.url, 1);
  fileUrl = new URL(`/api/threads/${thread.id}/files/${file.id}?mode=auto`, web!.url);
});

afterEach(async () => {
  await web?.stop();
  await database.destroy();
  await rm(assetsDirectory, { recursive: true, force: true });
});

it("serves packaged assets with browser-compatible types and handles HEAD without downloading", async () => {
  expect((await fetch(web!.url)).status).toBe(200);
  expect((await fetch(new URL("/app.js", web!.url))).status).toBe(200);
  expect((await fetch(new URL("/logo.jpg", web!.url))).status).toBe(200);
  for (const [asset, mime] of [["/", "text/html"], ["/app.js", "text/javascript"], ["/style.css", "text/css"], ["/logo.jpg", "image/jpeg"]]) {
    const url = new URL(asset!, web!.url);
    const response = await request(url);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(mime);
    expect(response.headers.get("cache-control")).toBe("no-cache");
    const bytes = await response.arrayBuffer();
    expect(bytes.byteLength).toBe(Number(response.headers.get("content-length")));
    const head = await request(url, { method: "HEAD" });
    expect(await head.text()).toBe("");
    expect(head.headers.get("content-length")).toBe(String(bytes.byteLength));
  }
  expect((await request(new URL("/private.txt", web!.url))).status).toBe(404);
  expect((await request(new URL("/symlink.js", web!.url))).status).toBe(404);
  expect((await request(fileUrl, { method: "HEAD" })).status).toBe(200);
  expect((await request(new URL("/api/users", web!.url), { method: "POST", body: "ignored" })).status).toBe(405);
  const script = new URL("/app.js", web!.url);
  const etag = (await request(script)).headers.get("etag")!;
  const conditional = { headers: { "If-None-Match": etag } };
  expect((await request(script, conditional)).status).toBe(304);
  await writeFile(path.join(assetsDirectory, "app.js"), "window.edited = true;");
  const rebuilt = await request(script, conditional);
  expect(rebuilt.status).toBe(200);
  expect(rebuilt.headers.get("etag")).not.toBe(etag);
  expect(await rebuilt.text()).toBe("window.edited = true;");
});

it("serves split route chunks as immutable JavaScript and revalidates the page itself", async () => {
  for (const chunk of ["/chat-app-9a0ntrzm.js", "/admin-app-7eafyjbe.js", "/index-123abc45.js"]) {
    const response = await request(new URL(chunk, web!.url));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("set-cookie")).toBeNull();
  }
  for (const [route, type] of [["/", "text/html"], ["/chat/", "text/html"], ["/admin", "text/html"],
    ["/chat.webmanifest", "application/manifest+json"], ["/chat/service-worker.js", "text/javascript"]] as const) {
    const url = new URL(route, web!.url);
    const current = await request(url);
    expect(current.headers.get("content-type")).toContain(type);
    expect(current.headers.get("cache-control")).toBe("no-cache");
    expect((await request(url, { headers: { "If-None-Match": current.headers.get("etag")! } })).status).toBe(304);
    if (route === "/admin") expect(await current.text()).toContain("Admin viewer");
  }
  expect((await request(new URL("/chat-app-unknown1.js", web!.url))).status).toBe(404);
});

it("serves the exact chat shell as inert text for the worker, including its security policy", async () => {
  const plain = new URL("/chat/shell.txt", web!.url);
  const shell = await fetch(plain);
  const page = await fetch(new URL("/chat/", web!.url));
  expect(shell.status).toBe(200);
  expect(shell.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(shell.headers.get("x-content-type-options")).toBe("nosniff");
  expect(shell.headers.get("content-security-policy")).toBe(page.headers.get("content-security-policy"));
  expect(shell.headers.get("cache-control")).toBe("no-cache");
  expect(shell.headers.has("set-cookie")).toBe(false);
  expect(await shell.bytes()).toEqual(await page.bytes());
  const head = await fetch(plain, { method: "HEAD" });
  expect(head.headers.get("content-type")).toBe(shell.headers.get("content-type"));
  expect(head.headers.get("content-length")).toBe(shell.headers.get("content-length"));
  expect(await head.text()).toBe("");
  expect((await fetch(plain, { headers: { "If-None-Match": shell.headers.get("etag")! } })).status).toBe(304);
});

it("canonicalizes the admin URL so relative assets resolve at the website root", async () => {
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(new URL(`/admin/?user=1&thread=${fixtureUuid(2)}`, web!.url), { method, redirect: "manual" });
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(`/admin?user=1&thread=${fixtureUuid(2)}`);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
    const chat = await fetch(new URL("/chat?view=settings", web!.url), { method, redirect: "manual" });
    expect(chat.status).toBe(308);
    expect(chat.headers.get("Location")).toBe("/chat/?view=settings");
  }
  expect((await fetch(new URL("/admin", web!.url))).status).toBe(200);
});

it("stops the Codex login worker exactly once when the website stops", async () => {
  const state = { credentialStatus: "missing" as const, login: { status: "idle" as const } };
  const stop = vi.fn(async () => {});
  const config = loadTestConfig({ WEB_ENABLED: true, ...telegramLoginConfig, WEB_ADMIN_USER_IDS: [1], WEB_HOST: "127.0.0.1", WEB_PORT: 0 });
  const other = await startWebServer({ db: database.db, config, access, repository, fileResolver: resolver, logger: createLogger(config), assetsDirectory,
    codexLogin: { status: async () => state, start: async () => state, cancel: async () => state, stop } });
  await Promise.all([other!.stop(), other!.stop()]);
  expect(stop).toHaveBeenCalledOnce();
});

it("caches hashed bundles indefinitely and keeps API responses and errors private", async () => {
  for (const asset of ["/index-123abc45.js", "/index-123abc45.css", "/logo-123abc45.jpg"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await request(new URL(asset, web!.url), { method });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    }
  }
  for (const url of [new URL("/api/users", web!.url), new URL("/missing", web!.url)]) {
    expect((await request(url)).headers.get("cache-control")).toBe("no-store");
  }
  expect((await request(new URL("/index-123abc45.js.map", web!.url))).status).toBe(404);
  expect((await request(new URL("/src/web/client/app.tsx", web!.url))).status).toBe(404);
  expect((await request(new URL("/index-123abc45.js", web!.url), { method: "POST" })).status).toBe(405);
});

it("revalidates cached attachment bytes after authorization in chat and admin", async () => {
  const load = vi.fn(async () => Buffer.from("hello"));
  resolver.registry.register({ transport: "fixture", connectionKey: "default", fetch: load });
  for (const url of [fileUrl, new URL(fileUrl.href.replace("/api/threads/", "/api/chat/threads/"))]) {
    const headers = { "X-Chat-User": "1" };
    const first = await request(url, { headers });
    expect(await first.text()).toBe("hello");
    expect(first.headers.get("cache-control")).toBe("private, no-cache, must-revalidate");
    expect(first.headers.get("vary")).toContain("Cookie");
    const conditional = { ...headers, "If-None-Match": first.headers.get("etag")! };
    const repeat = await request(url, { headers: { ...conditional, "If-None-Match": `"other", W/${conditional["If-None-Match"]}` } });
    expect(repeat.status).toBe(304);
    expect(await repeat.text()).toBe("");
    expect((await request(url, { method: "HEAD", headers: { ...headers, "If-None-Match": "*" } })).status).toBe(304);
    const expired = await fetch(url, { headers: conditional });
    expect(expired.status).toBe(401);
    expect(expired.headers.get("cache-control")).toBe("no-store");
  }
  expect(load).toHaveBeenCalledTimes(2);
});

function waitForCancellation() {
  const started = deferred<AbortSignal>();
  const aborted = deferred<void>();
  const cleanup = deferred<void>();
  resolver.registry.register({ transport: "fixture", connectionKey: "default", fetch: (_source, signal) => new Promise((_resolve, reject) => {
    signal!.addEventListener("abort", () => {
      aborted.resolve();
      void cleanup.promise.then(() => reject(signal!.reason));
    }, { once: true });
    started.resolve(signal!);
  }) });
  return { started, aborted, cleanup };
}

it("accepts explicit sandbox POSTs through the HTTP adapter and rejects cross-site requests", async () => {
  let approved = 0;
  resolver.registry.register({ transport: "fixture", connectionKey: "default", fetch: async (_source, _signal, _max, policy) => {
    if (!policy?.allowSandboxStart) throw new SandboxConsentRequired();
    approved++;
    return Buffer.from("hello");
  } });
  const consentUrl = new URL(fileUrl);
  consentUrl.search = "?mode=download&sandbox=start";
  expect((await request(fileUrl)).status).toBe(409);
  expect((await request(consentUrl)).status).toBe(400);
  const preflight = await request(consentUrl, { method: "OPTIONS", headers: { Origin: "https://attacker.test" } });
  expect(preflight.status).toBe(405);
  expect(preflight.headers.has("Access-Control-Allow-Origin")).toBe(false);
  for (const headers of [{ Origin: "https://attacker.test" }, { "X-Conversation-Sandbox-Consent": "start", "Sec-Fetch-Site": "cross-site" }] as Record<string, string>[]) {
    expect((await request(consentUrl, { method: "POST", headers })).status).toBe(403);
  }
  expect(approved).toBe(0);
  // Fetch Metadata is unavailable on some HTTP origins; the non-simple header still prevents CSRF.
  for (const headers of [{ "X-Conversation-Sandbox-Consent": "start" }, { "X-Conversation-Sandbox-Consent": "start", "Sec-Fetch-Site": "same-origin" }] as Record<string, string>[]) {
    expect(await (await request(consentUrl, { method: "POST", headers })).text()).toBe("hello");
  }
  expect(approved).toBe(2);
});

it("cancels attachment retrieval when the browser disconnects", async () => {
  const pending = waitForCancellation();
  const browser = new AbortController();
  const download = request(fileUrl, { signal: browser.signal }).catch(error => error);
  try {
    const signal = await pending.started.promise;
    browser.abort();
    await pending.aborted.promise;
    expect(signal.aborted).toBe(true);
    expect(await download).toBeInstanceOf(Error);
  } finally { pending.cleanup.resolve(); }
});

it("waits for cancelled download cleanup before shutdown completes and allows repeated stop calls", async () => {
  const pending = waitForCancellation();
  const download = request(fileUrl).catch(error => error);
  try {
    await pending.started.promise;
    let stopped = false;
    const stopping = web!.stop().then(() => { stopped = true; });
    await pending.aborted.promise;
    await setImmediate();
    expect(stopped).toBe(false);
    pending.cleanup.resolve();
    await stopping;
    expect(stopped).toBe(true);
    expect(await download).toBeInstanceOf(Error);
    await web!.stop();
  } finally { pending.cleanup.resolve(); }
});

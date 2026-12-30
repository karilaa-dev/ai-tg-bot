import { sql } from "drizzle-orm";
import { AccessControl } from "../../src/access/control.js";
import { ConversationError } from "../../src/application/errors.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { fixtureUuid } from "./uuid-fixtures.js";
import { serve, type Server } from "bun";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { loadTestConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import type { FileResolver } from "../../src/files/resolver.js";
import { WebNotFound, type ConversationRepository } from "../../src/web/repository.js";
import type { ChatService, ChatThread, ToyHistory } from "../../src/web/chat-types.js";
import { createWebRoutes, startWebServer, type WebServerOptions } from "../../src/web/server.js";
import { maxChatBodyBytes } from "../../src/web/chat-upload.js";
import { ChatRateLimit } from "../../src/web/chat-auth.js";
import { WebHttpError } from "../../src/web/auth.js";
import { WebSessionStore } from "../../src/web/session-store.js";
import { ChatSocket } from "../helpers/telegram-login.js";
import { audioFixture } from "../helpers/audio.js";
import { detectAudioType } from "../../src/audio/transcription.js";

const originalFetch = globalThis.fetch;
const publicOrigin = "https://chat.example";
let server: Server<undefined>;
let controller: AbortController;
let api: ReturnType<typeof createWebRoutes>;
let options: WebServerOptions;
let access: AccessControl;
let db: AppDatabase;
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwk: Awaited<ReturnType<typeof exportJWK>>;
let nonce = "";
let identity = 42;
const profile = (id: number) => ({ id, name: `User ${id}`, username: null });
const thread = (id: string): ChatThread => ({ id, userId: id === fixtureUuid(1) ? 42 : 84, origin: "web", topicId: null, title: `Thread ${id}`, archived: false, parentThreadId: null, forkPointMessageId: null, activity: null, lastActivity: 1, unread: false, lastMessageId: null });
let chat: ChatService;
const fileLookup = vi.fn();
const resolver = vi.fn();
const mutation = { "X-Chat-Request": "1", "X-Chat-User": "42", "Content-Type": "application/json", Origin: publicOrigin, "Sec-Fetch-Site": "same-origin" };
const request = (path: string, init?: RequestInit) => originalFetch(new URL(path, server.url), { redirect: "manual", ...init });
const cookies = (response: Response, kind: string) => response.headers.getSetCookie().find(value => value.startsWith(kind))!.split(";")[0]!;
async function login(userId = 42) {
  const start = await request("/api/auth/telegram/start");
  const location = new URL(start.headers.get("Location")!);
  nonce = location.searchParams.get("nonce")!;
  identity = userId;
  const response = await request(`/api/auth/telegram/callback?code=sample&state=${location.searchParams.get("state")}`, { headers: { Cookie: cookies(start, "__Host-ai_tg_bot_chat_login=") } });
  expect(response.status).toBe(303);
  return cookies(response, "__Host-ai_tg_bot_chat_session=");
}

beforeAll(async () => {
  keys = await generateKeyPair("RS256");
  jwk = { ...await exportJWK(keys.publicKey), kid: "test", alg: "RS256" };
});
beforeEach(async () => {
  fileLookup.mockReset(); resolver.mockReset();
  const config = loadTestConfig({ WEB_ENABLED: true, WEB_TELEGRAM_CLIENT_ID: "123", WEB_TELEGRAM_CLIENT_SECRET: "dedicated-secret", WEB_PUBLIC_URL: publicOrigin, WEB_PORT: 0 });
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://oauth.telegram.org/.well-known/jwks.json") return Response.json({ keys: [jwk] });
    if (url === "https://oauth.telegram.org/token") return Response.json({ id_token: await new SignJWT({ id: identity, nonce }).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer("https://oauth.telegram.org").setAudience("123").setSubject("opaque-subject").setIssuedAt().setExpirationTime("5m").sign(keys.privateKey) });
    return originalFetch(input, init);
  });
  chat = {
    schedules: vi.fn(async () => ({ items: [] })), createSchedule: vi.fn(), updateSchedule: vi.fn(), deleteSchedule: vi.fn(),
    profile: vi.fn(async id => { if (![42, 84].includes(id)) throw new WebNotFound(); return profile(id); }),
    requireThread: vi.fn(async (userId, threadId) => { if (![fixtureUuid(1), fixtureUuid(2)].includes(threadId) || thread(threadId).userId !== userId) throw new WebNotFound(); }),
    markRead: vi.fn(async (_userId, _threadId, messageId) => ({ readMessageId: messageId, unread: false })),
    threads: vi.fn(async userId => ({ items: [thread(fixtureUuid(userId === 42 ? 1 : 2))], nextOffset: null })),
    history: vi.fn(async (userId, threadId) => ({ thread: thread(threadId), user: { ...profile(userId), lastActivity: 1, threadCount: 1 }, chain: [], messages: [], olderCursor: null, newerCursor: null, autoLoadMaxBytes: 0, maxFileBytes: 0 })),
    createThread: vi.fn(async () => thread(fixtureUuid(1))),
    send: vi.fn(async () => ({ turnId: 3, messageId: 4, queued: false })),
    stop: vi.fn(async () => {}), fork: vi.fn(async () => thread(fixtureUuid(1))), compact: vi.fn(async () => ({ messageId: 1 })),
    settings: vi.fn<ChatService["settings"]>(async () => ({ language: "en", timeZone: null, timezoneOffsetMinutes: null, streaming: true, cloudActivity: false, memoryEnabled: true })),
    updateSettings: vi.fn(async (_id, patch) => ({ language: "en", timeZone: null, timezoneOffsetMinutes: null, streaming: true, cloudActivity: false, memoryEnabled: true, ...patch })),
    memories: vi.fn(), deleteMemory: vi.fn(), usage: vi.fn(),
    avatar: vi.fn<ChatService["avatar"]>(async () => null),
  };
  db = createDatabase(config);
  await db.initialize();
  access = new AccessControl(db.db);
  await access.initialize();
  for (const id of [42, 84]) await access.allow(id);
  options = { db: db.db, config, access, chat: { service: chat, botUsername: "test_bot" }, repository: { file: fileLookup } as unknown as ConversationRepository, fileResolver: { resolveFile: resolver } as unknown as FileResolver, logger: createLogger(config) };
  controller = new AbortController();
  api = createWebRoutes(options, controller.signal);
  server = serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: maxChatBodyBytes(options.config.WEB_FILE_MAX_BYTES), routes: api.routes, fetch: api.fetch });
});
afterEach(async () => {
  controller.abort();
  await server.stop(true);
  await api.drain();
  await db.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("checks the signed-in owner before reading any tool image bytes", async () => {
  const lookup = vi.fn(async () => Buffer.from("fixture"));
  options.repository.toolImage = lookup;
  const url = (n: number) => `/api/chat/threads/${fixtureUuid(n)}/tool-images/${fixtureUuid(9)}/thumbnail`;
  expect((await request(url(1))).status).toBe(401);
  const headers = { Cookie: await login(), "X-Chat-User": "42" };
  expect((await request(url(2), { headers })).status).toBe(404);
  expect(lookup).not.toHaveBeenCalled();
  expect((await request(url(1), { headers })).status).toBe(200);
  expect(lookup).toHaveBeenCalledWith(fixtureUuid(1), fixtureUuid(9), "thumbnail");
});

it("refuses every private route before identity and keeps admin routes from ordinary accounts", async () => {
  expect(await (await request("/api/chat/session")).json()).toEqual({ authenticated: false, loginAvailable: true, passkeyAvailable: true });
  for (const path of ["/api/chat/toybox/threads", "/api/chat/toybox/kashka/threads", "/api/chat/threads", "/api/chat/settings", "/api/chat/memories", "/api/chat/usage", `/api/chat/threads/${fixtureUuid(1)}/messages`, `/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(1)}`]) {
    expect((await request(path)).status).toBe(401);
  }
  expect(chat.profile).not.toHaveBeenCalled();
  const cookie = await login();
  const session = await request("/api/chat/session", { headers: { Cookie: cookie } });
  expect(await session.json()).toEqual({ authenticated: true, user: profile(42), botUsername: "test_bot", maxFileBytes: options.config.WEB_FILE_MAX_BYTES, admin: false, passkeyAvailable: true });
  expect(session.headers.get("Cache-Control")).toBe("no-store");
  expect(session.headers.get("Set-Cookie")).toContain(`${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000; Secure`);
  for (const path of ["/api/users", "/api/usage", "/api/admin/codex", `/api/threads/${fixtureUuid(1)}/files/${fixtureUuid(1)}`]) expect((await request(path, { headers: { Cookie: cookie } })).status).toBe(403);
  expect((await request("/api/auth/login", { method: "POST", headers: { "X-Admin-Request": "1", "Content-Type": "application/json" }, body: '{"token":"anything"}' })).status).toBe(405);
});

it("binds the browser stream to the owner, enforces revocation, and rejects untrusted origins or commands", async () => {
  const path = `/api/chat/threads/${fixtureUuid(1)}/browser/42`;
  const control = vi.fn(async () => {});
  const openView = vi.fn<NonNullable<WebServerOptions["browserRuntime"]>["openView"]>(async (_, stream) => {
    stream.frame(Buffer.from("frame"));
    return control;
  });
  const thumbnail = vi.fn(async () => Buffer.from("preview").toString("base64"));
  options.browserRuntime = { openView, thumbnail };
  options.config.WEB_ADMIN_USER_IDS = [84];
  const cookie = await login();
  const adminCookie = await login(84);
  expect((await request(path)).status).toBe(401);
  const preview = await request(path, { headers: { ...mutation, Cookie: cookie } });
  expect(await preview.text()).toBe("preview");
  expect(openView).not.toHaveBeenCalled();

  const live = serve({ hostname: "127.0.0.1", port: 0, websocket: api.browser.websocket, fetch: api.browser.upgrade });
  const open = { type: "open", userId: 42, threadId: fixtureUuid(1), messageId: 42, width: 800, height: 600 };
  const target = crypto.randomUUID();
  const connect = (commands: unknown[], Origin = publicOrigin, Cookie = cookie) => new Promise<string[]>(resolve => {
    const socket = new ChatSocket(live.url.href.replace("http:", "ws:"), { headers: { Origin, Cookie } });
    socket.binaryType = "arraybuffer";
    const messages: string[] = [];
    socket.onopen = () => { for (const command of commands) socket.send(JSON.stringify(command)); };
    socket.onmessage = ({ data }) => messages.push(typeof data === "string" ? data : Buffer.from(data).toString());
    socket.onerror = () => resolve(["rejected"]);
    socket.onclose = () => resolve(messages);
  });
  try {
    expect(await connect([open], "https://other.example")).toEqual(["rejected"]);
    expect(await connect([open], publicOrigin, "")).toEqual(["rejected"]);
    expect(await connect([{ ...open, userId: 84 }])).toEqual([]);
    expect(await connect([{ ...open, userId: 84 }], publicOrigin, adminCookie)).toEqual([]);
    expect(await connect([{ ...open, url: "https://other.example" }])).toEqual([]);
    expect(openView).not.toHaveBeenCalled();
    const input = { type: "input", target, actions: [{ type: "back" }] };
    expect(await connect([open, input, { ...input, actions: [{ type: "evaluate", text: "script" }] }])).toEqual(["frame", "ok"]);
    expect(control).toHaveBeenCalledExactlyOnceWith(input);
    expect(await connect([open, { ...input, actions: [{ type: "navigate", url: "file:///etc" }] }])).toEqual(["frame"]);
    control.mockRejectedValueOnce(new Error("secret user input"));
    expect(await connect([open, input])).toEqual(["frame"]);
    await access.revoke(42);
    await access.revoke(84);
    expect(await connect([open])).toEqual(["rejected"]);
    expect(await connect([{ ...open, userId: 84, threadId: fixtureUuid(2) }], publicOrigin, adminCookie)).toEqual(["rejected"]);
  } finally { await live.stop(true); }
});

it("serves the frontend at both / and /admin when started with OAuth alone", async () => {
  const assetsDirectory = await mkdtemp(path.join(tmpdir(), "chat-server-"));
  await writeFile(path.join(assetsDirectory, "index.html"), "<!doctype html><title>Chat frontend</title>");
  const web = await startWebServer({ ...options, config: { ...options.config, WEB_HOST: "127.0.0.1" }, assetsDirectory });
  try {
    expect(web).toBeDefined();
    for (const pathname of ["/", "/admin", "/admin/"]) {
      const result = await originalFetch(new URL(pathname, web!.url));
      expect(result.status).toBe(200);
      expect(result.headers.get("Content-Type")).toContain("text/html");
      expect(await result.text()).toContain("Chat frontend");
    }
  } finally { await web?.stop(); await rm(assetsDirectory, { recursive: true, force: true }); }
});

it("opens admin routes to the listed Telegram account with the same session cookie", async () => {
  options.config.WEB_ADMIN_USER_IDS = [84];
  const admin = await login(84);
  expect(await (await request("/api/chat/session", { headers: { Cookie: admin } })).json()).toMatchObject({ user: { id: 84 }, admin: true });
  const repository = options.repository as unknown as { users: (...args: unknown[]) => unknown };
  repository.users = vi.fn(async () => ({ items: [], nextOffset: null }));
  expect((await request("/api/users", { headers: { Cookie: admin } })).status).toBe(200);
  expect((await request("/api/chat/threads", { headers: { Cookie: admin, "X-Chat-User": "84" } })).status).toBe(200);
  expect((await request("/api/users", { headers: { Cookie: await login(42) } })).status).toBe(403);
  await request("/api/chat/session", { method: "DELETE", headers: { ...mutation, "X-Chat-User": "84", Cookie: admin } });
  expect((await request("/api/users", { headers: { Cookie: admin } })).status).toBe(401);
});

it("keeps the original recording for a custom transcription model without creating a chat or returning metadata", async () => {
  options.config.OPENROUTER_TRANSCRIPTION_MODEL = "vendor/custom-stt";
  const Cookie = await login();
  const headers = { ...mutation, Cookie, "Content-Type": "audio/webm;codecs=opus" };
  const bytes = audioFixture("webm");
  const provider = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ text: "  Hello there  ", usage: { seconds: 2 } }));
  vi.stubGlobal("fetch", provider);
  const result = await request("/api/chat/transcribe", { method: "POST", headers, body: new Uint8Array(bytes) });
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  expect(await result.json()).toEqual({ text: "Hello there" });
  expect(provider).toHaveBeenCalledOnce();
  const [url, init] = provider.mock.calls[0]!;
  expect(url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
  expect(JSON.parse(String(init.body))).toEqual({
    model: options.config.OPENROUTER_TRANSCRIPTION_MODEL, input_audio: { format: "webm", data: bytes.toString("base64") },
  });
  expect(chat.createThread).not.toHaveBeenCalled();
  expect(chat.send).not.toHaveBeenCalled();
});

it.skipIf(!Bun.which("ffmpeg")).each([
  ["webm", "audio/webm;codecs=opus"], ["ogg", "audio/ogg;codecs=opus"], ["m4a", "audio/mp4"],
] as const)("converts %s dictation to MP3 before the first MAI request", async (format, type) => {
  const Cookie = await login();
  const provider = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ text: "Speech", usage: { seconds: 2 } }));
  vi.stubGlobal("fetch", provider);
  const result = await request("/api/chat/transcribe", {
    method: "POST", headers: { ...mutation, Cookie, "Content-Type": type }, body: new Uint8Array(audioFixture(format)),
  });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ text: "Speech" });
  expect(provider).toHaveBeenCalledOnce();
  const body = JSON.parse(String(provider.mock.calls[0]![1].body));
  expect(body).toMatchObject({ model: "microsoft/mai-transcribe-2.5", input_audio: { format: "mp3" } });
  await expect(detectAudioType(Buffer.from(body.input_audio.data, "base64"))).resolves.toMatchObject({ format: "mp3" });
  expect(chat.createThread).not.toHaveBeenCalled();
  expect(chat.send).not.toHaveBeenCalled();
});

it.skipIf(!Bun.which("ffmpeg"))("rejects a WebM header without audio packets before contacting the provider", async () => {
  const Cookie = await login();
  const provider = vi.fn();
  vi.stubGlobal("fetch", provider);
  const bytes = audioFixture("webm");
  const header = bytes.subarray(0, bytes.indexOf("OpusHead") + 8);
  await expect(detectAudioType(header, "webm")).resolves.toMatchObject({ format: "webm" });
  const result = await request("/api/chat/transcribe", {
    method: "POST", headers: { ...mutation, Cookie, "Content-Type": "audio/webm" }, body: new Uint8Array(header),
  });
  expect(result.status).toBe(415);
  expect(provider).not.toHaveBeenCalled();
});

it("logs the upstream status without exposing private dictation data", async () => {
  const Cookie = await login();
  const warn = vi.spyOn(options.logger, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response("private provider diagnostics", { status: 400 })));
  const result = await request("/api/chat/transcribe", {
    method: "POST", headers: { ...mutation, Cookie, "Content-Type": "audio/wav" }, body: new Uint8Array(audioFixture("wav")),
  });
  expect(result.status).toBe(502);
  expect(await result.text()).not.toContain("private provider diagnostics");
  expect(warn).toHaveBeenCalledWith("web dictation failed", {
    format: "wav", model: options.config.OPENROUTER_TRANSCRIPTION_MODEL, status: 400, error: "Error",
  });
});

it("checks dictation access, format and size before transcription and handles silence", async () => {
  const Cookie = await login();
  const provider = vi.fn(async () => Response.json({ text: " " }));
  vi.stubGlobal("fetch", provider);
  const post = (headers = {}, body = audioFixture("wav")) => request("/api/chat/transcribe", {
    method: "POST", headers: { ...mutation, Cookie, "Content-Type": "audio/wav", ...headers }, body: new Uint8Array(body),
  });
  expect((await post({ Cookie: "" })).status).toBe(401);
  expect((await post({ "X-Chat-User": "84" })).status).toBe(401);
  expect((await post({ "X-Chat-Request": "" })).status).toBe(403);
  expect((await post({ "Content-Type": "text/plain" })).status).toBe(415);
  expect((await post({ "Content-Type": "audio/webm" })).status).toBe(415);
  expect((await post({}, Buffer.from("invalid"))).status).toBe(415);
  expect((await post({}, Buffer.alloc(0))).status).toBe(400);
  options.config.WEB_FILE_MAX_BYTES = audioFixture("wav").length;
  expect((await post({}, Buffer.alloc(options.config.WEB_FILE_MAX_BYTES + 1))).status).toBe(413);
  expect(provider).not.toHaveBeenCalled();
  expect((await post()).status).toBe(422);
  expect(chat.send).not.toHaveBeenCalled();
});

it("serves the signed-in account's Telegram photo and nothing when it has none", async () => {
  const cookie = await login();
  const headers = { Cookie: cookie, "X-Chat-User": "42" };
  expect((await request("/api/chat/avatar")).status).toBe(401);
  expect((await request("/api/chat/avatar", { headers: { Cookie: cookie, "X-Chat-User": "84" } })).status).toBe(401);
  const empty = await request("/api/chat/avatar", { headers });
  expect(empty.status).toBe(204);
  expect(await empty.text()).toBe("");
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  vi.mocked(chat.avatar).mockResolvedValue({ bytes: jpeg, mime: "image/jpeg" });
  const photo = await request("/api/chat/avatar", { headers });
  expect(photo.status).toBe(200);
  expect(photo.headers.get("Content-Type")).toBe("image/jpeg");
  expect(photo.headers.get("Cache-Control")).toBe("private, no-cache, must-revalidate");
  const conditional = { ...headers, "If-None-Match": photo.headers.get("etag")! };
  expect((await request("/api/chat/avatar", { headers: conditional })).status).toBe(304);
  expect((await request("/api/chat/avatar", { headers: { ...conditional, "X-Chat-User": "84" } })).status).toBe(401);
  expect(new Uint8Array(await photo.arrayBuffer())).toEqual(jpeg);
  expect(chat.avatar).toHaveBeenLastCalledWith(42);
});

it("does not issue a session to an unknown or disallowed Telegram identity", async () => {
  for (const userId of [999, 42]) {
    const start = await request("/api/auth/telegram/start");
    const location = new URL(start.headers.get("Location")!);
    nonce = location.searchParams.get("nonce")!;
    identity = userId;
    if (userId === 42) await access.revoke(42);
    else await access.allow(userId);
    const result = await request(`/api/auth/telegram/callback?state=${location.searchParams.get("state")}&code=sample`, { headers: { Cookie: cookies(start, "__Host-ai_tg_bot_chat_login=") } });
    expect(result.status).toBe(303);
    expect(result.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-ai_tg_bot_chat_login=;.*Max-Age=0/)]);
    expect(result.headers.get("Location")).toBe(userId === 999 ? "/?signin=start-bot" : "/?signin=denied");
  }
});

it("keeps only the verified return link on cancelled and expired sign-in", async () => {
  const target = `/chat/?thread=${fixtureUuid(1)}`;
  const start = await request(`/api/auth/telegram/start?return=${encodeURIComponent(target)}`);
  const state = new URL(start.headers.get("Location")!).searchParams.get("state");
  const callback = `/api/auth/telegram/callback?state=${state}&error=access_denied`;
  const cancelled = await request(callback, { headers: { Cookie: cookies(start, "__Host-ai_tg_bot_chat_login=") } });
  expect(cancelled.status).toBe(303);
  expect(cancelled.headers.get("Location")).toBe(target + "&signin=cancelled");
  expect(cancelled.headers.get("Cache-Control")).toBe("no-store");
  const expired = await request(callback);
  expect(expired.status).toBe(303);
  expect(expired.headers.get("Location")).toBe("/chat/?signin=expired");
});

it.each(["profile lookup", "session store", "callback rate limit"])("returns to the verified chat after a %s failure", async failure => {
  const start = await request("/api/auth/telegram/start?return=/chat/");
  const location = new URL(start.headers.get("Location")!);
  nonce = location.searchParams.get("nonce")!;
  const temporary = new Error("Temporary service failure");
  if (failure === "profile lookup") vi.mocked(chat.profile).mockRejectedValueOnce(temporary);
  else if (failure === "session store") vi.spyOn(WebSessionStore.prototype, "create").mockRejectedValueOnce(temporary);
  else vi.spyOn(ChatRateLimit.prototype, "take").mockImplementationOnce(() => { throw new WebHttpError(429, "Too many requests."); });
  const result = await request(`/api/auth/telegram/callback?state=${location.searchParams.get("state")}&code=sample`,
    { headers: { Cookie: cookies(start, "__Host-ai_tg_bot_chat_login=") } });
  expect(result.status).toBe(303);
  expect(result.headers.get("Location")).toBe("/chat/?signin=try-again");
  expect(result.headers.getSetCookie()).toEqual([expect.stringMatching(/^__Host-ai_tg_bot_chat_login=;.*Max-Age=0/)]);
});

it("rechecks database revocation before any private handler or attachment work", async () => {
  const cookie = await login();
  await access.revoke(42);
  vi.mocked(chat.profile).mockClear();
  for (const pathname of ["/api/chat/threads", `/api/chat/threads/${fixtureUuid(1)}/messages`, `/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(1)}`, "/api/chat/settings"]) {
    expect((await request(pathname, { headers: { Cookie: cookie, "X-Chat-User": "42" } })).status).toBe(401);
  }
  expect((await request(`/api/chat/threads/${fixtureUuid(1)}/messages`, { method: "POST", headers: { ...mutation, Cookie: cookie }, body: '{"text":"denied","requestId":"0123456789abcdef"}' })).status).toBe(401);
  expect(chat.profile).not.toHaveBeenCalled();
  expect(chat.send).not.toHaveBeenCalled();
  expect(fileLookup).not.toHaveBeenCalled();
  expect(resolver).not.toHaveBeenCalled();
});

it("preserves domain errors and treats a missing profile as signed out", async () => {
  const cookie = await login();
  vi.mocked(chat.threads).mockRejectedValue(new ConversationError(409, "Conversation changed."));
  const result = await request("/api/chat/threads", { headers: { Cookie: cookie, "X-Chat-User": "42" } });
  expect(result.status).toBe(409);
  expect(await result.json()).toEqual({ error: "Conversation changed." });
  vi.mocked(chat.profile).mockRejectedValue(new ConversationError(404, "Unknown user."));
  expect(await (await request("/api/chat/session", { headers: { Cookie: cookie } })).json()).toMatchObject({ authenticated: false });
});

it("uses the session identity for lists, settings, memories and usage and rejects caller identity fields", async () => {
  const cookie = await login(84);
  const headers = { ...mutation, Cookie: cookie, "X-Chat-User": "84" };
  await request("/api/chat/threads?userId=42&offset=3", { headers });
  expect(chat.threads).toHaveBeenCalledWith(84, 3, "");
  await request("/api/chat/settings?user=42", { headers });
  expect(chat.settings).toHaveBeenCalledWith(84);
  await request("/api/chat/memories?user=42&offset=4", { headers });
  expect(chat.memories).toHaveBeenCalledWith(84, 4);
  await request("/api/chat/usage?user=42&days=7", { headers });
  expect(chat.usage).toHaveBeenCalledWith(84, 7, expect.any(AbortSignal));
  expect((await request("/api/chat/settings", { method: "PATCH", headers, body: '{"userId":42,"language":"ru"}' })).status).toBe(400);
  expect(chat.updateSettings).not.toHaveBeenCalled();
  expect((await request("/api/chat/settings", { method: "PATCH", headers, body: '{"language":"ru","streaming":false}' })).status).toBe(200);
  expect(chat.updateSettings).toHaveBeenCalledWith(84, { language: "ru", streaming: false });
  expect((await request("/api/chat/settings", { method: "PATCH", headers, body: '{"cloudActivity":true}' })).status).toBe(200);
  expect(chat.updateSettings).toHaveBeenCalledWith(84, { cloudActivity: true });
  expect((await request("/api/chat/settings", { method: "PATCH", headers, body: '{"cloudActivity":"yes"}' })).status).toBe(400);
  expect((await request("/api/chat/settings", { method: "PATCH", headers, body: '{"language":"uk"}' })).status).toBe(200);
  expect(chat.updateSettings).toHaveBeenCalledWith(84, { language: "uk" });
});

it("bounds search and deletes zero-based memory IDs only for the verified account", async () => {
  const cookie = await login(84);
  const headers = { ...mutation, Cookie: cookie, "X-Chat-User": "84" };
  expect((await request("/api/chat/threads?q=%20hello%20&offset=50", { headers })).status).toBe(200);
  expect(chat.threads).toHaveBeenCalledWith(84, 50, "hello");
  expect((await request(`/api/chat/threads?q=${"x".repeat(201)}`, { headers })).status).toBe(400);
  const deleted = await request("/api/chat/memories/0?userId=42", { method: "DELETE", headers });
  expect(deleted.status).toBe(200);
  expect(await deleted.json()).toEqual({ deleted: true });
  expect(chat.deleteMemory).toHaveBeenCalledExactlyOnceWith(84, 0);
  expect((await request("/api/chat/memories/0", { method: "DELETE", headers: { ...headers, "X-Chat-User": "42" } })).status).toBe(401);
  expect((await request("/api/chat/memories/0", { method: "DELETE", headers: { ...headers, Origin: "https://evil.example" } })).status).toBe(403);
  expect((await request("/api/chat/memories/-1", { method: "DELETE", headers })).status).toBe(400);
  expect(chat.deleteMemory).toHaveBeenCalledTimes(1);
});

it("accepts compaction with the saved action ID for polling", async () => {
  const cookie = await login();
  const response = await request(`/api/chat/threads/${fixtureUuid(1)}/compact`, {
    method: "POST", headers: { ...mutation, Cookie: cookie },
  });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ messageId: 1 });
  expect(chat.compact).toHaveBeenCalledWith(42, fixtureUuid(1));
});

it("rejects another user's thread on every read, mutation and download before resolving files", async () => {
  const a = await login(42);
  const b = await login(84);
  const headers = { ...mutation, Cookie: a };
  for (const [path, method, body] of [
    ["messages", "GET", undefined], ["messages", "POST", '{"text":"attack","requestId":"a"}'],
    ["stop", "POST", undefined], ["fork", "POST", "{}"], ["compact", "POST", undefined],
    ["read", "POST", '{"messageId":1}'],
    ["files/10", "GET", undefined], ["files/10?mode=download&sandbox=start", "POST", undefined],
  ] as const) {
    expect((await request(`/api/chat/threads/${fixtureUuid(2)}/${path}`, { method, headers, body })).status).toBe(404);
  }
  for (const fn of [chat.history, chat.send, chat.stop, chat.fork, chat.compact, chat.markRead, fileLookup, resolver]) expect(fn).not.toHaveBeenCalled();
  expect((await request(`/api/chat/threads/${fixtureUuid(1)}/messages`, { headers })).status).toBe(200);
  expect((await request(`/api/chat/threads/${fixtureUuid(2)}/messages`, { headers: { Cookie: b, "X-Chat-User": "84" } })).status).toBe(200);
  expect((await request(`/api/chat/threads/${fixtureUuid(1)}/messages`, { headers: { Cookie: b, "X-Chat-User": "84" } })).status).toBe(404);
});

it("rejects malformed thread and file UUIDs before looking up private data", async () => {
  const headers = { ...mutation, Cookie: await login() };
  for (const id of ["1", "not-a-uuid", "00000000-0000-4000-8000-00000000000g"]) {
    for (const method of ["GET", "HEAD"]) {
      expect((await request(`/api/chat/threads/${id}/messages`, { method, headers })).status).toBe(400);
      expect((await request(`/api/chat/threads/${id}/files/${fixtureUuid(10)}`, { method, headers })).status).toBe(400);
    }
    expect((await request(`/api/chat/threads/${id}/read`, { method: "POST", headers, body: '{"messageId":1}' })).status).toBe(400);
  }
  expect(chat.requireThread).not.toHaveBeenCalled();
  expect(chat.history).not.toHaveBeenCalled();
  expect(chat.markRead).not.toHaveBeenCalled();
  for (const id of ["1", "not-a-uuid", "00000000-0000-4000-8000-00000000000g"]) {
    for (const method of ["GET", "HEAD"]) {
      expect((await request(`/api/chat/threads/${fixtureUuid(1)}/files/${id}`, { method, headers })).status).toBe(400);
    }
    expect((await request(`/api/chat/threads/${fixtureUuid(1)}/files/${id}?mode=download&sandbox=start`, {
      method: "POST", headers: { ...headers, "X-Conversation-Sandbox-Consent": "start" },
    })).status).toBe(400);
  }
  expect(fileLookup).not.toHaveBeenCalled();
  expect(resolver).not.toHaveBeenCalled();
});

it("reuses safe file retrieval only for the owner and keeps sandbox consent checks", async () => {
  const cookie = await login();
  const headers = { ...mutation, Cookie: cookie };
  fileLookup.mockResolvedValue({ id: fixtureUuid(10), size: 5, name: "note.txt", mime_type: "text/plain", type: "document" });
  resolver.mockResolvedValue({ bytes: Buffer.from("hello"), size: 5 });
  const download = await request(`/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(10)}`, { headers });
  expect(download.status).toBe(200);
  expect(await download.text()).toBe("hello");
  expect(download.headers.get("Content-Disposition")).toContain("attachment");
  expect(fileLookup).toHaveBeenCalledWith(fixtureUuid(1), fixtureUuid(10));
  const denied = await request(`/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(10)}`, {
    headers: { Cookie: await login(84), "X-Chat-User": "84", "If-None-Match": download.headers.get("etag")! },
  });
  expect(denied.status).toBe(404);
  expect(denied.headers.get("cache-control")).toBe("no-store");
  expect(fileLookup).toHaveBeenCalledTimes(1);
  resolver.mockClear();
  expect((await request(`/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(10)}?mode=download&sandbox=start`, { headers })).status).toBe(400);
  expect((await request(`/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(10)}?mode=download&sandbox=start`, { method: "POST", headers })).status).toBe(403);
  expect(resolver).not.toHaveBeenCalled();
  const allowed = await request(`/api/chat/threads/${fixtureUuid(1)}/files/${fixtureUuid(10)}?mode=download&sandbox=start`, { method: "POST", headers: { ...headers, "X-Conversation-Sandbox-Consent": "start" } });
  expect(allowed.status).toBe(200);
  expect(allowed.headers.get("Cache-Control")).toBe("no-store");
  expect(allowed.headers.has("etag")).toBe(false);
  expect(resolver.mock.calls[0]?.[3]).toEqual({ allowSandboxStart: true, stopAfterRead: true });
});

it("requires custom same-origin CSRF headers and rejects CORS preflight", async () => {
  const cookie = await login();
  const rejectedHeaders: Record<string, string>[] = [{ "X-Chat-Request": "" }, { Origin: "https://evil.example" }, { Origin: "null" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }, { Origin: "https://evil.example", "X-Forwarded-Host": "evil.example" }];
  for (const extra of rejectedHeaders) {
    for (const [path, method] of [["/api/chat/threads", "POST"], ["/api/chat/settings", "PATCH"], ["/api/chat/session", "DELETE"]]) {
      expect((await request(path!, { method, headers: { ...mutation, Cookie: cookie, ...extra }, body: "{}" })).status).toBe(403);
    }
  }
  expect((await request("/api/chat/threads", { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Headers": "X-Chat-Request" } })).status).toBe(405);
  expect(chat.createThread).not.toHaveBeenCalled();
  expect(chat.updateSettings).not.toHaveBeenCalled();
  const logout = await request("/api/chat/session", { method: "DELETE", headers: { ...mutation, Cookie: cookie } });
  expect(logout.status).toBe(200);
  expect(logout.headers.get("Clear-Site-Data")).toBe('"cache"');
  expect((await request("/api/chat/threads", { headers: { Cookie: cookie } })).status).toBe(401);
});

it("parses bounded JSON and multipart uploads and rejects malformed input", async () => {
  const cookie = await login();
  const headers = { ...mutation, Cookie: cookie };
  const path = `/api/chat/threads/${fixtureUuid(1)}/messages`;
  expect((await request(path, { method: "POST", headers, body: '{"text":"hello","requestId":"request_retry_123"}' })).status).toBe(202);
  expect(chat.send).toHaveBeenLastCalledWith(42, fixtureUuid(1), { text: "hello", requestId: "request_retry_123" });
  const form = new FormData(); form.set("text", "file message"); form.set("requestId", "request_upload_1"); form.append("files", new File(["hello"], "note.txt", { type: "text/plain" }));
  expect((await request(path, { method: "POST", headers: { "X-Chat-Request": "1", "X-Chat-User": "42", Origin: publicOrigin, Cookie: cookie }, body: form })).status).toBe(202);
  expect(chat.send).toHaveBeenLastCalledWith(42, fixtureUuid(1), { text: "file message", requestId: "request_upload_1", files: [expect.objectContaining({ name: "note.txt", size: 5, type: expect.stringContaining("text/plain") })] });
  for (const body of ["{", "null", '{"text":"","requestId":"a"}', '{"text":"hello","requestId":"../bad"}', '{"text":"hello","requestId":"a","userId":84}', JSON.stringify({ text: "x".repeat(32_001), requestId: "a" })]) {
    expect((await request(path, { method: "POST", headers, body })).status).toBe(400);
  }
  expect((await request(path, { method: "POST", headers, body: "x".repeat(256 * 1024 + 1) })).status).toBe(413);
  expect((await request(`/api/chat/threads/${fixtureUuid(1)}/messages?before=1&after=2`, { headers })).status).toBe(400);
  expect((await request("/api/chat/threads?offset=-1", { headers })).status).toBe(400);
  expect((await request("/api/chat/usage?days=31", { headers })).status).toBe(400);
});

it("rate-limits user mutations independently and ignores spoofed forwarded addresses", async () => {
  const cookie = await login();
  for (let i = 0; i < 30; i++) expect((await request("/api/chat/threads", { method: "POST", headers: { ...mutation, Cookie: cookie, "X-Forwarded-For": `192.0.2.${i}` }, body: "{}" })).status).toBe(201);
  const limited = await request("/api/chat/threads", { method: "POST", headers: { ...mutation, Cookie: cookie }, body: "{}" });
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBeTruthy();
  const second = await login(84);
  expect((await request("/api/chat/threads", { method: "POST", headers: { ...mutation, Cookie: second, "X-Chat-User": "84" }, body: "{}" })).status).toBe(201);
});

it("protects and bounds read acknowledgements before passing a verified message cursor", async () => {
  const cookie = await login();
  const headers = { ...mutation, Cookie: cookie };
  const path = `/api/chat/threads/${fixtureUuid(1)}/read`;
  expect((await request(path, { method: "POST", headers: mutation, body: '{"messageId":7}' })).status).toBe(401);
  expect((await request(path, { method: "POST", headers: { ...headers, Origin: "https://evil.example" }, body: '{"messageId":7}' })).status).toBe(403);
  expect((await request(path, { method: "POST", headers: { ...headers, "X-Chat-Request": "" }, body: '{"messageId":7}' })).status).toBe(403);
  expect((await request(path, { method: "POST", headers: { ...headers, "X-Chat-User": "84" }, body: '{"messageId":7}' })).status).toBe(401);
  for (const body of ["{}", "null", '{"messageId":0}', '{"messageId":-1}', '{"messageId":1.5}', '{"messageId":"7"}', '{"messageId":9007199254740992}', '{"messageId":7,"userId":84}']) {
    expect((await request(path, { method: "POST", headers, body })).status).toBe(400);
  }
  expect((await request(path, { method: "POST", headers, body: "x".repeat(256 * 1024 + 1) })).status).toBe(413);
  expect(chat.markRead).not.toHaveBeenCalled();
  const result = await request(path, { method: "POST", headers, body: '{"messageId":7}' });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ readMessageId: 7, unread: false });
  expect(chat.markRead).toHaveBeenCalledExactlyOnceWith(42, fixtureUuid(1), 7);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
});

it("rate-limits read acknowledgements per verified account", async () => {
  const cookie = await login();
  const headers = { ...mutation, Cookie: cookie };
  for (let i = 0; i < 30; i++) expect((await request(`/api/chat/threads/${fixtureUuid(1)}/read`, { method: "POST", headers, body: '{"messageId":7}' })).status).toBe(200);
  expect((await request(`/api/chat/threads/${fixtureUuid(1)}/read`, { method: "POST", headers, body: '{"messageId":7}' })).status).toBe(429);
  expect(chat.markRead).toHaveBeenCalledTimes(30);
});

it("holds a user's upload slot through ingestion while admitting another user's upload", async () => {
  const a = await login(42);
  const b = await login(84);
  let release = () => {};
  let entered = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  chat.send = vi.fn(async userId => {
    if (userId === 42) { entered(); await held; }
    return { turnId: 1, messageId: 1, queued: false };
  });
  const send = (cookie: string, threadId: string, requestId: string) => upload(cookie, cookie === a ? 42 : 84, threadId, requestId);
  const first = send(a, fixtureUuid(1), "request_first_123");
  try {
    await started;
    const rejected = await send(a, fixtureUuid(1), "request_second_12");
    expect(rejected.status).toBe(429);
    expect(rejected.headers.get("Retry-After")).toBe("1");
    expect((await send(b, fixtureUuid(2), "request_other_123")).status).toBe(202);
  } finally { release(); }
  expect((await first).status).toBe(202);
  expect((await send(a, fixtureUuid(1), "request_after_123")).status).toBe(202);
});

function upload(cookie: string, userId: number, threadId: string, requestId: string) {
  const form = new FormData();
  form.set("text", "with a file");
  form.set("requestId", requestId);
  form.append("files", new File(["bytes"], "note.txt", { type: "text/plain" }));
  return request(`/api/chat/threads/${threadId}/messages`, { method: "POST",
    headers: { "X-Chat-Request": "1", "X-Chat-User": String(userId), Origin: publicOrigin, "Sec-Fetch-Site": "same-origin", Cookie: cookie }, body: form });
}

function sendText(cookie: string, userId: number, threadId: string, requestId: string, contentType = "application/json") {
  return request(`/api/chat/threads/${threadId}/messages`, { method: "POST",
    headers: { ...mutation, "Content-Type": contentType, "X-Chat-User": String(userId), Cookie: cookie }, body: JSON.stringify({ text: "plain text", requestId }) });
}

it("accepts text while uploads hold every upload slot, and still bounds uploads", async () => {
  const owners = [42, 84, 126, 168];
  for (const id of [126, 168]) await access.allow(id);
  const third = fixtureUuid(3);
  const threads: Record<number, string> = { 42: fixtureUuid(1), 84: fixtureUuid(2), 126: fixtureUuid(4), 168: fixtureUuid(5) };
  chat.profile = vi.fn(async id => { if (!owners.includes(id)) throw new WebNotFound(); return profile(id); });
  chat.requireThread = vi.fn(async (userId, threadId) => {
    if (threads[userId] !== threadId && !(userId === 42 && threadId === third)) throw new WebNotFound();
  });
  const cookies: Record<number, string> = {};
  for (const id of owners) cookies[id] = await login(id);
  const releases: Array<() => void> = [];
  let entered = 0;
  const allHeld = new Promise<void>(resolve => {
    chat.send = vi.fn(async (_userId, _threadId, input) => {
      if ("files" in input && input.files?.length && entered < 3) {
        entered += 1;
        if (entered === 3) resolve();
        await new Promise<void>(done => releases.push(done));
      }
      return { turnId: 1, messageId: 1, queued: false };
    });
  });
  const uploads = [42, 84, 126].map((id, index) => upload(cookies[id]!, id, threads[id]!, `request_upload_${index}0000`));
  try {
    await allHeld;
    // The same user writes in another of their conversations while their upload is still held.
    expect((await sendText(cookies[42]!, 42, third, "request_text_same_user")).status).toBe(202);
    expect((await sendText(cookies[42]!, 42, threads[42]!, "request_text_same_thread", "Application/JSON; charset=utf-8")).status).toBe(202);
    // Another user is not blocked by three active uploads.
    expect((await sendText(cookies[168]!, 168, threads[168]!, "request_text_other_user")).status).toBe(202);
    // Uploads remain bounded per user and globally.
    expect((await upload(cookies[42]!, 42, third, "request_upload_again")).status).toBe(429);
    const fourth = await upload(cookies[168]!, 168, threads[168]!, "request_upload_fourth");
    expect(fourth.status).toBe(503);
    // Text keeps its JSON validation and size limits.
    expect((await request(`/api/chat/threads/${third}/messages`, { method: "POST", headers: { ...mutation, Cookie: cookies[42]! }, body: "{" })).status).toBe(400);
    expect((await request(`/api/chat/threads/${third}/messages`, { method: "POST", headers: { ...mutation, Cookie: cookies[42]! }, body: "x".repeat(256 * 1024 + 1) })).status).toBe(413);
  } finally { for (const release of releases) release(); }
  for (const response of await Promise.all(uploads)) expect(response.status).toBe(202);
  expect((await upload(cookies[168]!, 168, threads[168]!, "request_upload_later")).status).toBe(202);
});

it("releases an upload slot after a malformed upload or a failed acceptance", async () => {
  const cookie = await login(42);
  const headers = { "X-Chat-Request": "1", "X-Chat-User": "42", Origin: publicOrigin, "Sec-Fetch-Site": "same-origin", Cookie: cookie };
  const malformed = await request(`/api/chat/threads/${fixtureUuid(1)}/messages`, { method: "POST",
    headers: { ...headers, "Content-Type": "multipart/form-data; boundary=missing" }, body: "not multipart" });
  expect(malformed.status).toBe(400);
  chat.send = vi.fn().mockRejectedValueOnce(new ConversationError(409, "Fork this archived conversation to continue it."))
    .mockResolvedValue({ turnId: 1, messageId: 1, queued: false });
  expect((await upload(cookie, 42, fixtureUuid(1), "request_upload_fail")).status).toBe(409);
  expect((await upload(cookie, 42, fixtureUuid(1), "request_upload_next")).status).toBe(202);
});

it("answers an unchanged history poll with an empty 304 only after authorization", async () => {
  const cookie = await login();
  const headers = { ...mutation, Cookie: cookie };
  const path = `/api/chat/threads/${fixtureUuid(1)}/messages?after=5`;
  const first = await request(path, { headers });
  expect(first.status).toBe(200);
  const etag = first.headers.get("ETag")!;
  expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
  const body = await first.json() as { thread: { id: string } };
  expect(body.thread.id).toBe(fixtureUuid(1));

  const same = await request(path, { headers: { ...headers, "If-None-Match": etag } });
  expect(same.status).toBe(304);
  expect(await same.text()).toBe("");
  expect(same.headers.get("ETag")).toBe(etag);
  expect(same.headers.get("Cache-Control")).toBe("no-store");
  // Authorization and the account assertion still run before any 304.
  expect((await request(path, { headers: { ...mutation, "If-None-Match": etag } })).status).toBe(401);
  expect((await request(path, { headers: { ...headers, "X-Chat-User": "84", "If-None-Match": etag } })).status).toBe(401);
  expect((await request(`/api/chat/threads/${fixtureUuid(2)}/messages?after=5`, { headers: { ...headers, "If-None-Match": etag } })).status).toBe(404);
  // Any change to the projected history, such as an edited message, is a new body and tag.
  chat.history = vi.fn(async (userId, threadId) => ({ thread: thread(threadId), user: { ...profile(userId), lastActivity: 2, threadCount: 1 }, chain: [],
    messages: [], olderCursor: null, newerCursor: null, autoLoadMaxBytes: 0, maxFileBytes: 0 }));
  const changed = await request(path, { headers: { ...headers, "If-None-Match": etag } });
  expect(changed.status).toBe(200);
  expect(changed.headers.get("ETag")).not.toBe(etag);
  expect(((await changed.json()) as { user: { lastActivity: number } }).user.lastActivity).toBe(2);
});

it("shares the read budget with authenticated session profile queries", async () => {
  const cookie = await login();
  const headers = { Cookie: cookie, "X-Chat-User": "42" };
  for (let i = 0; i < 240; i++) expect((await request("/api/chat/session", { headers })).status).toBe(200);
  const before = vi.mocked(chat.profile).mock.calls.length;
  expect((await request("/api/chat/session", { headers })).status).toBe(429);
  expect((await request("/api/chat/threads", { headers })).status).toBe(429);
  expect(vi.mocked(chat.profile).mock.calls.length).toBe(before);
});

it("rejects stale-tab account assertions before reading, mutating, downloading or revoking another session", async () => {
  await login(42);
  const b = await login(84);
  vi.mocked(chat.profile).mockClear();
  for (const expected of ["42", "", "084"]) {
    const headers = { ...mutation, Cookie: b, "X-Chat-User": expected };
    for (const [url, method] of [
      ["/api/chat/threads", "GET"], ["/api/chat/threads", "POST"],
      ["/api/chat/settings", "PATCH"], [`/api/chat/threads/${fixtureUuid(2)}/files/${fixtureUuid(1)}`, "GET"],
      ["/api/chat/session", "DELETE"],
    ]) {
      const result = await request(url!, { method, headers, ...(method === "POST" || method === "PATCH" ? { body: "{}" } : {}) });
      expect(result.status).toBe(401);
      expect(result.headers.get("Set-Cookie")).toBeNull();
    }
  }
  for (const fn of [chat.profile, chat.threads, chat.createThread, chat.updateSettings, fileLookup]) expect(fn).not.toHaveBeenCalled();
  expect(await (await request("/api/chat/session", { headers: { Cookie: b } })).json()).toMatchObject({ authenticated: true, user: { id: 84 } });
  expect((await request("/api/chat/threads", { headers: { Cookie: b, "X-Chat-User": "84" } })).status).toBe(200);
  expect(chat.threads).toHaveBeenCalledWith(84, 0, "");
});

it("authenticates schedule endpoints, binds ownership to the session, and validates cadence on create and edit", async () => {
  const id = fixtureUuid(90);
  const input = { threadId: fixtureUuid(1), title: "Forecast", prompt: "Check the forecast", intervalMinutes: 60, nextRunAt: Date.now() + 3_600_000 };
  const saved = { ...input, id, enabled: true, lastRunAt: null, lastTurnId: null, createdAt: Date.now(), updatedAt: Date.now() };
  vi.mocked(chat.createSchedule).mockResolvedValue(saved);
  vi.mocked(chat.updateSchedule).mockResolvedValue({ ...saved, enabled: false });
  expect((await request("/api/chat/schedules")).status).toBe(401);
  expect((await request(`/api/chat/schedules/${id}`, { method: "DELETE", headers: mutation })).status).toBe(401);
  const cookie = await login();
  const headers = { ...mutation, Cookie: cookie };
  expect((await request("/api/chat/schedules", { headers })).status).toBe(200);
  expect(chat.schedules).toHaveBeenCalledWith(42);
  for (const body of [{ ...input, intervalMinutes: 0 }, { ...input, userId: 84 }, { ...input, nextRunAt: "tomorrow" }]) {
    expect((await request("/api/chat/schedules", { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(400);
  }
  expect(chat.createSchedule).not.toHaveBeenCalled();
  expect((await request("/api/chat/schedules", { method: "POST", headers, body: JSON.stringify(input) })).status).toBe(201);
  expect(chat.createSchedule).toHaveBeenCalledWith(42, input);
  expect((await request(`/api/chat/schedules/${id}`, { method: "PATCH", headers, body: JSON.stringify({ intervalMinutes: 0 }) })).status).toBe(400);
  expect((await request(`/api/chat/schedules/${id}`, { method: "PATCH", headers, body: JSON.stringify({ enabled: false }) })).status).toBe(200);
  expect(chat.updateSchedule).toHaveBeenCalledWith(42, id, { enabled: false });
  const { "X-Chat-Request": _csrf, ...noMarker } = headers;
  expect((await request(`/api/chat/schedules/${id}`, { method: "DELETE", headers: noMarker })).status).toBe(403);
  expect(chat.deleteSchedule).not.toHaveBeenCalled();
  expect((await request(`/api/chat/schedules/${id}`, { method: "DELETE", headers })).status).toBe(200);
  expect(chat.deleteSchedule).toHaveBeenCalledWith(42, id);
});

it("pages all of the account’s Toybox summaries in activity order without sharing transcripts between toys", async () => {
  const path = "/api/chat/toybox/threads";
  const kashka = "/api/chat/toybox/kashka/threads";
  const headers = { ...mutation, Cookie: await login() };
  await db.db.execute(sql`insert into users (tg_id, created_at) values (42, 1), (84, 1)`);
  const threads = Array.from({ length: 51 }, (_, index) => ({
    id: fixtureUuid(index + 1), toy: index % 2 ? "kashka" : "another",
    title: `Thread ${index}`, preview: "Preview", lastActivity: Math.floor(index / 2),
  }));
  const rows = threads.map(item => sql`(${item.id}, 42, ${item.toy}, ${item.title}, ${item.preview}, ${item.lastActivity}, 1, '[]')`);
  await db.db.execute(sql`insert into toybox_threads(id, user_id, toy, title, preview, updated_at, revision, messages)
    values ${sql.join(rows, sql`, `)}, (${fixtureUuid(100)}, 84, 'another', 'Private', 'Private', 999, 1, '[]')`);
  threads.reverse();
  expect(await (await request(path, { headers })).json()).toEqual({ items: threads.slice(0, 50), nextOffset: 50 });
  expect(await (await request(`${path}?offset=50`, { headers })).json()).toEqual({ items: threads.slice(50), nextOffset: null });
  expect(await (await request(kashka, { headers })).json()).toEqual({ items: threads.filter(t => t.toy === "kashka"), nextOffset: null });
  const otherToy = threads[0].id;
  expect((await request(`${kashka}/${otherToy}`, { headers })).status).toBe(404);
  expect((await request(kashka, { method: "POST", headers, body: JSON.stringify({
    text: "Hello", threadId: otherToy, revision: 1, requestId: fixtureUuid(105),
  }) })).status).toBe(404);
});

it("isolates website-only Kashka threads by account and sends just their text history to Chat Completions", async () => {
  const path = "/api/chat/toybox/kashka/threads";
  const headers = { ...mutation, Cookie: await login() };
  const other = { ...mutation, Cookie: await login(84), "X-Chat-User": "84" };
  const send = (body: object, account = headers) => request(path, { method: "POST", headers: account, body: JSON.stringify(body) });
  await db.db.execute(sql`insert into users (tg_id, created_at) values (42, 1), (84, 1)`);
  const first = { text: "Привет!", revision: 0, requestId: fixtureUuid(80) };
  expect((await send(first)).status).toBe(503);
  const calls: { path: string; key: string | null; body: unknown }[] = [];
  let status = 200;
  const model = serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    calls.push({ path: new URL(request.url).pathname, key: request.headers.get("Authorization"), body: await request.json() });
    if (status !== 200) return Response.json({ error: { message: "private upstream details" } }, { status });
    return Response.json({ choices: [{ message: { role: "assistant", content: "Мяу!" } }] });
  } });
  options.config.KASHKA_API_KEY = "cat-only";
  options.config.KASHKA_BASE_URL = new URL("/v1", model.url).href;
  try {
    expect((await send({ text: "Привет!", revision: 0 })).status).toBe(400);
    expect(await (await request(path, { headers })).json()).toEqual({ items: [], nextOffset: null });
    expect((await send({ ...first, tools: [] })).status).toBe(400);
    expect((await send({ ...first, messages: [] })).status).toBe(400);
    expect((await send({ ...first, threadId: fixtureUuid(1) })).status).toBe(400);
    expect((await send({ ...first, revision: 1, threadId: fixtureUuid(1) })).status).toBe(404);
    const created: ToyHistory = await (await send(first)).json();
    const user = { role: "user", content: first.text };
    const cat = { role: "assistant", content: "Мяу!" };
    const params = { model: "kashka", stream: false, max_tokens: 40 };
    expect(calls).toEqual([{ path: "/v1/chat/completions", key: "Bearer cat-only", body: { ...params, messages: [user] } }]);
    expect(created).toMatchObject({ toy: "kashka", title: first.text, messages: [user, cat], revision: 1 });
    expect(await (await send(first)).json()).toEqual(created);
    expect((await send({ ...first, text: "Different" })).status).toBe(409);
    expect(calls).toHaveLength(1);
    const detail = `${path}/${created.id}`;
    const second = { text: "Как дела?", threadId: created.id, revision: 1, requestId: fixtureUuid(84) };
    expect((await request(detail, { headers: other })).status).toBe(404);
    expect((await send(second, other)).status).toBe(404);
    expect(await (await request(path, { headers: other })).json()).toEqual({ items: [], nextOffset: null });
    const replied: ToyHistory = await (await send(second)).json();
    expect(replied.revision).toBe(2);
    expect(calls[1]?.body).toEqual({ ...params, messages: [user, cat, { role: "user", content: second.text }] });
    expect(await (await send(second)).json()).toEqual(replied);
    expect(await (await send({ ...second, revision: 2 })).json()).toEqual(replied);
    expect((await send({ ...second, revision: 2, text: "Changed" })).status).toBe(409);
    expect((await send({ ...second, requestId: fixtureUuid(85) })).status).toBe(409);
    expect(calls).toHaveLength(2);
    expect(await (await request(detail, { headers })).json()).toMatchObject({ messages: [user, cat, { role: "user", content: second.text }, cat], revision: 2 });
    expect(await (await request(path, { headers })).json()).toEqual({ items: [{ id: created.id, toy: "kashka", title: first.text, preview: cat.content, lastActivity: expect.any(Number) }], nextOffset: null });
    expect(chat.createThread).not.toHaveBeenCalled();
    expect(chat.send).not.toHaveBeenCalled();
    expect(chat.history).not.toHaveBeenCalled();
    expect(await db.db.query(sql`select id from threads`)).toEqual([]);
    expect(await db.db.query(sql`select id from messages`)).toEqual([]);

    status = 429;
    const busy = await send({ ...second, revision: 2, requestId: fixtureUuid(86) });
    expect(busy.status).toBe(429);
    expect(await busy.text()).not.toContain("private upstream details");
    expect(await (await request(detail, { headers })).json()).toMatchObject({ revision: 2 });

    status = 200;
    const third = { ...second, text: "Again", requestId: fixtureUuid(88), revision: 2 };
    const [left, right] = await Promise.all([send(third), send(third)]);
    expect([left.status, right.status]).toEqual([200, 200]);
    expect(await left.json()).toEqual(await right.json());
    const count = calls.length;
    expect(await (await send({ ...second, revision: 3 })).json()).toMatchObject({ revision: 3, id: created.id });
    expect(calls).toHaveLength(count);
    const otherStart: ToyHistory = await (await send(first, other)).json();
    expect(otherStart.revision).toBe(1);
    expect(otherStart.id).not.toBe(created.id);
    const race = { ...first, requestId: fixtureUuid(81) };
    const [a, b] = await Promise.all([send(race), send(race)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await a.json()).toEqual(await b.json());
    const long = "я".repeat(20_000);
    const separate: ToyHistory = await (await send({ text: long, revision: 0, requestId: fixtureUuid(82) })).json();
    expect(calls.at(-1)?.body).toEqual({ ...params, messages: [{ role: "user", content: long }] });
    const continued: ToyHistory = await (await send({ text: long, revision: 1, threadId: separate.id, requestId: fixtureUuid(87) })).json();
    expect(calls.at(-1)?.body).toEqual({ ...params, messages: [{ role: "user", content: long }] });
    expect(continued.messages).toHaveLength(4);
    expect((await send({ text: "あ".repeat(30_000), revision: 0, requestId: fixtureUuid(83) })).status).toBe(413);
  } finally { await model.stop(true); }
});

it("voices only the owner's current Kashka answer with the fixed Fish Audio voice", async () => {
  const id = fixtureUuid(45);
  const headers = { ...mutation, Cookie: await login() };
  const other = { ...mutation, Cookie: await login(84), "X-Chat-User": "84" };
  const path = `/api/chat/toybox/kashka/threads/${id}/speech`;
  const speak = (body: object, account = headers) => request(path, { method: "POST", headers: account, body: JSON.stringify(body) });
  const messages = [{ role: "user", content: "Привет!" }, { role: "assistant", content: "Мяу!" }];
  await db.db.execute(sql`insert into users(tg_id, created_at) values (42, 1)`);
  await db.db.execute(sql`insert into toybox_threads(id, user_id, toy, title, preview, updated_at, revision, messages)
    values (${id}, 42, 'kashka', 'Title', 'Preview', 1, 1, ${JSON.stringify(messages)})`);
  const bytes = audioFixture("mp3");
  const provider = vi.fn(async (_url: string, _init: RequestInit) => new Response(new Uint8Array(bytes)));
  vi.stubGlobal("fetch", provider);
  expect((await speak({ revision: 1 }, other)).status).toBe(404);
  expect((await speak({ revision: 2 })).status).toBe(409);
  expect((await speak({ revision: 1, text: "Injected" })).status).toBe(400);
  expect(provider).not.toHaveBeenCalled();
  const result = await speak({ revision: 1 });
  expect(result.status).toBe(200);
  expect(result.headers.get("Content-Type")).toBe("audio/mpeg");
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  expect(Buffer.from(await result.arrayBuffer())).toEqual(bytes);
  expect(provider).toHaveBeenCalledOnce();
  const [url, init] = provider.mock.calls[0]!;
  expect(url).toBe("https://openrouter.ai/api/v1/audio/speech");
  expect(JSON.parse(String(init.body))).toEqual({
    model: "fish-audio/s3-pro:free", voice: "f913e92ff5f74fba83173087198a4ec7", input: "Мяу!",
    response_format: "mp3", provider: { only: ["fish-audio"] },
  });
  provider.mockRejectedValueOnce(new Error("private upstream error"));
  const failure = await speak({ revision: 1 });
  expect(failure.status).toBe(502);
  expect(await failure.text()).not.toContain("private upstream error");
  expect(await (await request(path.replace("/speech", ""), { headers })).json()).toMatchObject({ messages, revision: 1 });
});

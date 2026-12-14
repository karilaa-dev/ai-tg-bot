import { serve, type Server } from "bun";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessControl } from "../../src/access/control.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import type { FileResolver } from "../../src/files/resolver.js";
import type { ChatPasskeyPrompt, ChatPasskeys, ChatSession } from "../../src/web/chat-types.js";
import { maxChatBodyBytes } from "../../src/web/chat-upload.js";
import { MAX_PASSKEYS, passkeyRelyingParty } from "../../src/web/passkeys.js";
import { WebPasskeyStore } from "../../src/web/passkey-store.js";
import { WebNotFound, type ConversationRepository } from "../../src/web/repository.js";
import type { AdminSession } from "../../src/web/admin-types.js";
import { createWebRoutes } from "../../src/web/server.js";
import { fakeTelegramLogin, sessionCookie, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";
import { fillPasskeys, SoftAuthenticator } from "../helpers/webauthn.js";

const origin = telegramLoginConfig.WEB_PUBLIC_URL;
/** A configured admin who never used the bot, so the chat has no profile for them. */
const ADMIN = 7;
let db: AppDatabase;
let access: AccessControl;
let server: Server<undefined>;
let controller: AbortController;
let telegram: Awaited<ReturnType<typeof fakeTelegramLogin>>;

beforeEach(async () => {
  const config = loadTestConfig({ WEB_ENABLED: true, ...telegramLoginConfig, WEB_ADMIN_USER_IDS: [ADMIN], WEB_PORT: 0 });
  db = createDatabase(config);
  await db.initialize();
  access = new AccessControl(db.db);
  await access.initialize();
  for (const id of [42, 84]) await access.allow(id);
  telegram = await fakeTelegramLogin();
  const chat = signInOnlyChat();
  const profile = chat.service.profile.bind(chat.service);
  chat.service.profile = async (id: number) => { if (id === ADMIN) throw new WebNotFound(); return await profile(id); };
  controller = new AbortController();
  const api = createWebRoutes({
    db: db.db, config, access, chat, logger: createLogger(config), telegramAuth: telegram.dependencies,
    repository: {} as ConversationRepository, fileResolver: {} as FileResolver,
  }, controller.signal);
  server = serve({ hostname: "127.0.0.1", port: 0, maxRequestBodySize: maxChatBodyBytes(config.WEB_FILE_MAX_BYTES), routes: api.routes, fetch: api.fetch });
});
afterEach(async () => {
  controller.abort();
  await server.stop(true);
  await db.destroy();
});

const call = (path: string, init: RequestInit & { cookie?: string; user?: number; json?: unknown } = {}) => {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("Cookie", init.cookie);
  if (init.user !== undefined) headers.set("X-Chat-User", String(init.user));
  if (init.method && init.method !== "GET") { headers.set("X-Chat-Request", "1"); headers.set("Origin", origin); headers.set("Sec-Fetch-Site", "same-origin"); }
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  return fetch(new URL(path, server.url), { ...init, headers, body: init.json === undefined ? init.body : JSON.stringify(init.json), redirect: "manual" });
};
/** The admin dashboard's requests: its own CSRF marker and the account it was loaded for. */
const adminCall = (path: string, init: RequestInit & { cookie: string; user?: number; json?: unknown }) => {
  const headers = new Headers(init.headers);
  headers.set("Cookie", init.cookie);
  if (init.user !== undefined) headers.set("X-Admin-User", String(init.user));
  if (init.method && init.method !== "GET") { headers.set("X-Admin-Request", "1"); headers.set("Sec-Fetch-Site", "same-origin"); }
  if (init.json !== undefined) headers.set("Content-Type", "application/json");
  return fetch(new URL(path, server.url), { ...init, headers, body: init.json === undefined ? init.body : JSON.stringify(init.json), redirect: "manual" });
};
const signIn = async (userId = 42) => ({ cookie: await telegram.signIn(server.url, userId), user: userId });
type Account = Awaited<ReturnType<typeof signIn>>;
const passkeys = async (account: Account) => await (await call("/api/chat/passkeys", account)).json() as ChatPasskeys;

const claimOffer = async (account: Account) => await (await call("/api/chat/passkey-prompt", { ...account, method: "POST" })).json() as ChatPasskeyPrompt;
const promptState = async (userId: number) => (await db.db.query<{ enrollment_prompt: string }>(sql`select enrollment_prompt from web_passkey_accounts where user_id = ${userId}`))[0]?.enrollment_prompt;

async function enroll(account: Account, authenticator: SoftAuthenticator) {
  const options = await (await call("/api/chat/passkeys/options", { ...account, method: "POST", json: {} })).json();
  const response = await call("/api/chat/passkeys", { ...account, method: "POST", json: { credential: authenticator.register(options) } });
  return { options, response };
}
async function passkeyLogin(authenticator: SoftAuthenticator, choose: Parameters<SoftAuthenticator["authenticate"]>[1] = {}) {
  const options = await (await call("/api/auth/passkey/options", { method: "POST", json: {} })).json();
  const credential = authenticator.authenticate(options, choose);
  const response = await call("/api/auth/passkey/verify", { method: "POST", json: { credential } });
  return { options, credential, response };
}

it("enrolls a discoverable passkey bound to the canonical origin and signs in with it", async () => {
  const account = await signIn();
  expect(await passkeys(account)).toMatchObject({ rpId: "chat.example", passkeys: [], prompt: true, limit: 20 });
  const authenticator = new SoftAuthenticator(origin);
  const { options, response } = await enroll(account, authenticator);
  expect(options).toMatchObject({
    rp: { id: "chat.example" }, attestation: "none", excludeCredentials: [],
    authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" },
  });
  // No attachment: a security key, phone or password manager can answer as well as this device.
  expect(options.authenticatorSelection.authenticatorAttachment).toBeUndefined();
  expect(options.user.name).toBe("Telegram 42");
  // The WebAuthn user handle is random, not the Telegram ID.
  expect(Buffer.from(options.user.id, "base64url")).toHaveLength(32);
  expect(response.status).toBe(201);
  const list = await response.json() as ChatPasskeys;
  expect(list).toMatchObject({ prompt: false, userId: options.user.id, passkeys: [{ id: expect.any(String), name: "", provider: "Google Password Manager", synced: true, lastUsedAt: null }] });

  // A later add from Settings excludes passkeys already saved.
  const settings = await (await call("/api/chat/passkeys/options", { ...account, method: "POST", json: {} })).json();
  expect(settings.excludeCredentials).toEqual([{ id: list.passkeys[0]!.id, type: "public-key", transports: ["internal"] }]);

  const login = await passkeyLogin(authenticator);
  expect(login.options).toMatchObject({ rpId: "chat.example", allowCredentials: [], userVerification: "preferred" });
  expect(login.response.status).toBe(200);
  const cookie = sessionCookie(login.response);
  const session = await (await call("/api/chat/session", { cookie })).json() as ChatSession;
  expect(session).toMatchObject({ authenticated: true, user: { id: 42 }, passkeyAvailable: true });
  expect((await passkeys({ cookie, user: 42 })).passkeys[0]!.lastUsedAt).toEqual(expect.any(Number));
});

it("accepts passkey providers that omit empty client extension results", async () => {
  const account = await signIn();
  const authenticator = new SoftAuthenticator(origin);
  const registration = await (await call("/api/chat/passkeys/options", { ...account, method: "POST", json: {} })).json();
  const registered = await call("/api/chat/passkeys", { ...account, method: "POST",
    json: { credential: { ...authenticator.register(registration), clientExtensionResults: undefined } } });
  expect(registered.status).toBe(201);

  const options = await (await call("/api/auth/passkey/options", { method: "POST", json: {} })).json();
  const credential = { ...authenticator.authenticate(options), clientExtensionResults: undefined };
  const login = await call("/api/auth/passkey/verify", { method: "POST", json: { credential } });
  expect(login.status).toBe(200);
  expect(await (await call("/api/chat/session", { cookie: sessionCookie(login) })).json())
    .toMatchObject({ authenticated: true, user: { id: account.user } });
});

it("rejects replayed challenges, other origins, cloned counters and unknown credentials", async () => {
  const account = await signIn();
  const authenticator = new SoftAuthenticator(origin);
  await enroll(account, authenticator);

  const first = await passkeyLogin(authenticator);
  expect(first.response.status).toBe(200);
  const replay = await call("/api/auth/passkey/verify", { method: "POST", json: { credential: first.credential } });
  expect(replay.status).toBe(400);
  expect(replay.headers.getSetCookie()).toEqual([]);

  expect((await passkeyLogin(authenticator, { origin: "https://chat.example.evil" })).response.status).toBe(401);
  await passkeyLogin(authenticator, { counter: 10 });
  expect((await passkeyLogin(authenticator, { counter: 5 })).response.status).toBe(401);

  const stranger = new SoftAuthenticator(origin);
  stranger.register({ challenge: "unused", rp: { id: "chat.example" }, user: { id: "AAAA" } });
  const unknown = (await passkeyLogin(stranger)).response;
  expect(unknown.status).toBe(404);
  expect((await unknown.json()).error).toMatch(/not registered here/);
});

it("binds registration to the signed-in account and the site's relying party", async () => {
  const alice = await signIn(42);
  const bob = await signIn(84);
  const options = await (await call("/api/chat/passkeys/options", { ...alice, method: "POST", json: {} })).json();
  const authenticator = new SoftAuthenticator(origin);
  expect((await call("/api/chat/passkeys", { ...bob, method: "POST", json: { credential: authenticator.register(options) } })).status).toBe(400);
  const again = await (await call("/api/chat/passkeys/options", { ...alice, method: "POST", json: {} })).json();
  const phished = new SoftAuthenticator("https://evil.example");
  expect((await call("/api/chat/passkeys", { ...alice, method: "POST", json: { credential: phished.register({ ...again, rp: { id: "evil.example" } }) } })).status).toBe(400);
  expect((await passkeys(alice)).passkeys).toEqual([]);
  // Mutations still need the website's CSRF marker.
  const crossSite = await fetch(new URL("/api/auth/passkey/options", server.url), {
    method: "POST", body: "{}", headers: { "Content-Type": "application/json", "X-Chat-Request": "1", Origin: "https://evil.example" },
  });
  expect(crossSite.status).toBe(403);
  expect((await fetch(new URL("/api/auth/passkey/options", server.url), { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } })).status).toBe(403);
});

it("offers each account a passkey exactly once, even when the offer is ignored", async () => {
  const phone = await signIn();
  expect((await passkeys(phone)).prompt).toBe(true);
  // Racing tabs: only one browser gets to show it.
  const claims = await Promise.all([claimOffer(phone), claimOffer(phone), claimOffer(phone)]);
  expect(claims.filter(claim => claim.offer)).toHaveLength(1);
  expect(await promptState(42)).toBe("offered");
  // Ignored, then reloaded or opened on another device: not offered again.
  expect(await claimOffer(phone)).toEqual({ offer: false });
  const laptop = await signIn();
  expect(await claimOffer(laptop)).toEqual({ offer: false });
  expect((await passkeys(laptop)).prompt).toBe(false);
  // Another account still gets its own offer.
  expect(await claimOffer(await signIn(84))).toEqual({ offer: true });
  // A passkey added later from Settings still saves and records the enrollment.
  expect((await enroll(laptop, new SoftAuthenticator(origin))).response.status).toBe(201);
  expect(await promptState(42)).toBe("enrolled");
  expect(await claimOffer(laptop)).toEqual({ offer: false });
});

it("lets a roaming-only account answer the offer with a security key", async () => {
  const account = await signIn();
  expect(await claimOffer(account)).toEqual({ offer: true });
  const key = new SoftAuthenticator(origin, Buffer.alloc(16), true);
  const { response } = await enroll(account, key);
  expect(response.status).toBe(201);
  expect((await response.json() as ChatPasskeys).passkeys).toEqual([expect.objectContaining({ provider: null })]);
  expect(await promptState(42)).toBe("enrolled");
  const login = await passkeyLogin(key);
  expect(login.credential.authenticatorAttachment).toBe("cross-platform");
  expect(login.response.status).toBe(200);
});

it("never offers an account that already has a passkey", async () => {
  const account = await signIn();
  await enroll(account, new SoftAuthenticator(origin));
  // Even if the account row still said pending, a saved passkey answers the offer.
  await db.db.execute(sql`update web_passkey_accounts set enrollment_prompt = 'pending' where user_id = 42`);
  expect(await claimOffer(account)).toEqual({ offer: false });
});

it("keeps the 20-passkey limit when registrations race at the threshold", async () => {
  const account = await signIn();
  await fillPasskeys(new WebPasskeyStore(db.db), 42, MAX_PASSKEYS - 1);
  const authenticators = Array.from({ length: 4 }, () => new SoftAuthenticator(origin));
  const options = await Promise.all(authenticators.map(async () => await (await call("/api/chat/passkeys/options", { ...account, method: "POST", json: {} })).json()));
  // Hold every registration after its early count until all of them have passed it below the
  // limit, so only the store's check at insertion stands between them and a 21st passkey.
  const count = WebPasskeyStore.prototype.count;
  let arrived = 0;
  let open!: () => void;
  const barrier = new Promise<void>(resolve => { open = resolve; });
  const spy = vi.spyOn(WebPasskeyStore.prototype, "count").mockImplementation(async function (this: WebPasskeyStore, userId: number) {
    const value = await count.call(this, userId);
    if (++arrived === authenticators.length) open();
    await barrier;
    return value;
  });
  const responses = await Promise.all(authenticators.map((authenticator, index) =>
    call("/api/chat/passkeys", { ...account, method: "POST", json: { credential: authenticator.register(options[index]) } }))).finally(() => spy.mockRestore());
  expect(arrived).toBe(authenticators.length);
  expect(responses.map(response => response.status).sort()).toEqual([201, 409, 409, 409]);
  for (const response of responses.filter(response => response.status === 409)) expect((await response.json()).error).toMatch(/up to 20 passkeys/);
  expect((await passkeys(account)).passkeys).toHaveLength(MAX_PASSKEYS);
});

it("supports several passkeys, renaming and removal only by their owner", async () => {
  const alice = await signIn(42);
  const bob = await signIn(84);
  const laptop = new SoftAuthenticator(origin);
  const phone = new SoftAuthenticator(origin, Buffer.alloc(16));
  await enroll(alice, laptop);
  await enroll(alice, phone);
  const list = await passkeys(alice);
  expect(list.passkeys.map(passkey => passkey.provider)).toEqual(["Google Password Manager", null]);
  const [first, second] = list.passkeys;

  expect((await call(`/api/chat/passkeys/${first!.id}`, { ...bob, method: "DELETE" })).status).toBe(404);
  expect((await call(`/api/chat/passkeys/${first!.id}`, { ...bob, method: "PATCH", json: { name: "Mine" } })).status).toBe(404);
  expect((await call(`/api/chat/passkeys/${first!.id}`, { ...alice, method: "PATCH", json: { name: "x".repeat(65) } })).status).toBe(400);
  const renamed = await (await call(`/api/chat/passkeys/${first!.id}`, { ...alice, method: "PATCH", json: { name: "  Work laptop " } })).json() as ChatPasskeys;
  expect(renamed.passkeys[0]!.name).toBe("Work laptop");

  const removed = await (await call(`/api/chat/passkeys/${second!.id}`, { ...alice, method: "DELETE" })).json() as ChatPasskeys;
  expect(removed.passkeys.map(passkey => passkey.id)).toEqual([first!.id]);
  expect((await passkeyLogin(phone)).response.status).toBe(404);
  expect((await passkeyLogin(laptop)).response.status).toBe(200);
});

it("applies Telegram's access rules to passkey sign-in", async () => {
  const account = await signIn(42);
  const authenticator = new SoftAuthenticator(origin);
  await enroll(account, authenticator);
  await access.revoke(42);
  const denied = (await passkeyLogin(authenticator)).response;
  expect(denied.status).toBe(403);
  expect(denied.headers.getSetCookie()).toEqual([]);
  await access.allow(42);
  expect((await passkeyLogin(authenticator)).response.status).toBe(200);
});

it("offers passkey sign-in only where WebAuthn can use the public URL", async () => {
  expect(await (await call("/api/chat/session")).json()).toEqual({ authenticated: false, loginAvailable: true, passkeyAvailable: true });
  expect(passkeyRelyingParty("https://chat.example:8443")).toEqual({ rpId: "chat.example", origin: "https://chat.example:8443" });
  expect(passkeyRelyingParty("http://localhost:3000")).toEqual({ rpId: "localhost", origin: "http://localhost:3000" });
  expect(passkeyRelyingParty("http://chat.example")).toBeUndefined();
  expect(passkeyRelyingParty("https://127.0.0.1")).toBeUndefined();
  expect(passkeyRelyingParty("https://[::1]")).toBeUndefined();
  expect(passkeyRelyingParty(undefined)).toBeUndefined();
});

it("lets an admin without a bot profile enroll and manage passkeys without gaining chat access", async () => {
  const admin = await signIn(ADMIN);
  // The Telegram session opens the dashboard but not the chat, which needs a bot profile.
  expect(await (await call("/api/chat/session", { cookie: admin.cookie })).json()).toMatchObject({ authenticated: false });
  expect(await (await adminCall("/api/admin/session", admin)).json()).toEqual({ authenticated: true, userId: ADMIN, admin: true, passkeyAvailable: true } satisfies AdminSession);
  expect((await call("/api/chat/passkeys/options", { ...admin, method: "POST", json: {} })).status).toBe(403);

  // The offer is claimed once per account, here by the dashboard.
  expect(await (await adminCall("/api/admin/passkey-prompt", { ...admin, method: "POST" })).json()).toEqual({ offer: true });
  expect(await (await adminCall("/api/admin/passkey-prompt", { ...admin, method: "POST" })).json()).toEqual({ offer: false });

  const authenticator = new SoftAuthenticator(origin);
  const options = await (await adminCall("/api/admin/passkeys/options", { ...admin, method: "POST", json: {} })).json();
  expect(options.user.name).toBe(`Telegram ${ADMIN}`);
  const saved = await adminCall("/api/admin/passkeys", { ...admin, method: "POST", json: { credential: authenticator.register(options) } });
  expect(saved.status).toBe(201);
  const [passkey] = (await saved.json() as ChatPasskeys).passkeys;
  expect(await promptState(ADMIN)).toBe("enrolled");
  const renamed = await (await adminCall(`/api/admin/passkeys/${passkey!.id}`, { ...admin, method: "PATCH", json: { name: "Desk key" } })).json() as ChatPasskeys;
  expect(renamed.passkeys.map(item => item.name)).toEqual(["Desk key"]);

  // Signing in with it gives the same admin-only session.
  const login = await passkeyLogin(authenticator);
  expect(login.response.status).toBe(200);
  const cookie = sessionCookie(login.response);
  expect(await (await adminCall("/api/admin/session", { cookie })).json()).toMatchObject({ authenticated: true, userId: ADMIN, admin: true });
  expect(await (await call("/api/chat/session", { cookie })).json()).toMatchObject({ authenticated: false });
  expect((await call("/api/chat/threads", { cookie, user: ADMIN })).status).toBe(403);

  expect((await adminCall(`/api/admin/passkeys/${passkey!.id}`, { cookie, user: ADMIN, method: "DELETE" })).status).toBe(200);
  expect((await passkeyLogin(authenticator)).response.status).toBe(404);
});

it("keeps the admin passkey routes for admins, on the account the dashboard was loaded for", async () => {
  const member = await signIn(42);
  for (const [path, method] of [["/api/admin/passkeys", "GET"], ["/api/admin/passkeys/options", "POST"], ["/api/admin/passkey-prompt", "POST"]] as const) {
    expect((await adminCall(path, { ...member, method, json: method === "POST" ? {} : undefined })).status).toBe(403);
  }
  const admin = await signIn(ADMIN);
  // A dashboard still showing another account, or naming none, cannot spend this account's offer or add a passkey.
  for (const user of [42, undefined]) {
    expect((await adminCall("/api/admin/passkey-prompt", { cookie: admin.cookie, user, method: "POST" })).status).toBe(401);
    expect((await adminCall("/api/admin/passkeys/options", { cookie: admin.cookie, user, method: "POST", json: {} })).status).toBe(401);
  }
  expect(await promptState(ADMIN)).toBeUndefined();
  expect(await (await adminCall("/api/admin/passkey-prompt", { ...admin, method: "POST" })).json()).toEqual({ offer: true });
});

it("claims the chat offer only for the account that asked", async () => {
  // The page was loaded for 42; meanwhile 84 signed in on this browser.
  const next = await signIn(84);
  const stale = await call("/api/chat/passkey-prompt", { cookie: next.cookie, user: 42, method: "POST" });
  expect(stale.status).toBe(401);
  expect(await promptState(84)).toBeUndefined();
  expect(await claimOffer(next)).toEqual({ offer: true });
});

describe("migration", () => {
  it("creates the passkey tables idempotently", async () => {
    await db.initialize();
    const tables = await db.db.query<{ name: string }>(sql`select name from sqlite_master where type = 'table' and name like 'web_passkey%'`);
    expect(tables.map(table => table.name).sort()).toEqual(["web_passkey_accounts", "web_passkeys"]);
  });
});

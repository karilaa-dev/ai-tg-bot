import { createHash, randomBytes } from "node:crypto";
import { serve } from "bun";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { AccessControl } from "../../src/access/control.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import { WebChatAuth } from "../../src/web/chat-auth.js";
import { DesktopLogins } from "../../src/web/desktop-login.js";
import { loginReturnPath } from "../../src/web/login-return.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { createWebRoutes } from "../../src/web/server.js";
import { WebSessionStore } from "../../src/web/session-store.js";
import { signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";

const random = () => randomBytes(32).toString("base64url");
const pkce = () => {
  const verifier = random();
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

async function fixture() {
  // Even a website administrator may only use the chat surface from the desktop app.
  const config = loadTestConfig({ ...telegramLoginConfig, WEB_ENABLED: true, WEB_ADMIN_USER_IDS: [42] });
  const db = createDatabase(config);
  onTestFinished(() => db.destroy());
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const access = new AccessControl(db.db);
  await access.initialize();
  await repos.users.ensure({ tgId: 42 });
  await access.allow(42);
  const auth = new WebChatAuth(config, access, new WebSessionStore(db.db));
  const cookie = (await auth.establishSession(new Request(telegramLoginConfig.WEB_PUBLIC_URL), 42)).split(";")[0]!;
  const controller = new AbortController();
  const api = createWebRoutes({
    config, db: db.db, access, repository: new ConversationRepository(db.db, repos),
    logger: createLogger(config), chat: signInOnlyChat(), fileResolver: new FileResolver(repos.files),
  }, controller.signal);
  const server = serve({ hostname: "127.0.0.1", port: 0, routes: api.routes, fetch: api.fetch });
  onTestFinished(async () => { controller.abort(); await server.stop(true); });
  const request = (path: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) =>
    fetch(new URL(path, server.url), { method, headers: {
      "Content-Type": "application/json", "X-Chat-Request": "1", "X-Chat-User": "42", ...headers,
    }, body: body === undefined ? undefined : JSON.stringify(body) });
  const browser = { Cookie: cookie };
  const approve = (challenge: string, headers: Record<string, string> = browser) =>
    request("/api/chat/desktop/approve", "POST", headers, { challenge });
  const exchange = (code: string, verifier: string) => request("/api/auth/desktop/exchange", "POST", {}, { code, verifier });
  return { request, approve, exchange, browser };
}

describe("desktop sign-in", () => {
  it("preserves only a validated loopback return through Telegram sign-in", () => {
    const query = new URLSearchParams({ desktop: "1", challenge: pkce().challenge, state: random(), port: "51932" });
    expect(loginReturnPath("/chat/?" + query + "&next=//example.com")).toBe("/chat/?" + query);
    expect(loginReturnPath("https://example.com/?" + query)).toBe("/");
    for (const extra of ["&desktop=1", "&port=60000", "&challenge=" + random(), "&state=" + random()]) {
      expect(loginReturnPath("/chat/?" + query + extra)).toBe("/chat/");
    }
    for (const bad of ["80", "65536", "51932@example.com", "0", "-1"]) {
      query.set("port", bad);
      expect(loginReturnPath("/chat/?" + query)).toBe("/chat/");
    }
  });

  it("requires proof of possession, expires unused codes and forgets them on shutdown", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10000);
    onTestFinished(() => { now.mockRestore(); });
    const pending = new DesktopLogins();
    const { challenge, verifier } = pkce();
    const issue = () => pending.approve(challenge, 42, "abc").code;
    const wrong = issue();
    expect(() => pending.consume(wrong, random(), "local")).toThrow();
    expect(() => pending.consume(wrong, verifier, "local")).toThrow();
    const late = issue();
    now.mockReturnValue(70000);
    expect(() => pending.consume(late, verifier, "local")).toThrow();
    const next = issue();
    pending.clear();
    expect(() => pending.consume(next, verifier, "local")).toThrow();
  });

  it("binds approval to the authenticated browser and only exchanges it once", async () => {
    const { request, approve, exchange, browser } = await fixture();
    const discovery = await request("/api/auth/desktop");
    expect(await discovery.json()).toEqual({ available: true, pkce: "S256" });
    const { challenge, verifier } = pkce();
    expect((await approve(challenge, {})).status).toBe(401);
    expect((await approve(challenge, { ...browser, "X-Chat-User": "7" })).status).toBe(401);
    expect((await approve(challenge, { ...browser, Origin: "https://example.org" })).status).toBe(403);
    expect((await approve("invalid")).status).toBe(400);
    const approval = await approve(challenge);
    expect(approval.status).toBe(200);
    expect(approval.headers.get("cache-control")).toBe("no-store");
    const { code } = await approval.json() as { code: string };
    const results = await Promise.all([exchange(code, verifier), exchange(code, verifier)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 400]);
    const response = results.find(r => r.ok)!;
    expect(response.headers.get("set-cookie")).toBeNull();
    const { token } = await response.json() as { token: string };
    expect(token).toMatch(/^chat_v1\.[\w-]{43}$/);
    const app = { Authorization: "Bearer " + token };
    const profile = await request("/api/chat/session", "GET", app);
    expect(profile.headers.get("set-cookie")).toBeNull();
    expect(await profile.json()).toMatchObject({ authenticated: true, admin: false, user: { id: 42 } });
    expect((await request("/api/admin/allowed-users", "GET", app)).status).toBe(401);
    expect((await request("/api/admin/allowed-users", "GET", browser)).status).toBe(200);
    expect((await request("/api/chat/passkeys/options", "POST", app, {})).status).toBe(403);
    expect((await request("/api/chat/devices/pair", "POST", app, { protocol: 2 })).status).toBe(403);
    expect((await approve(random(), app)).status).toBe(403);
    const mixed = await request("/api/chat/session", "GET", { ...app, ...browser });
    expect(await mixed.json()).toMatchObject({ authenticated: false });
    const forged = { Cookie: browser.Cookie.split("=")[0] + "=" + token.substring(8) };
    expect((await request("/api/admin/allowed-users", "GET", forged)).status).toBe(401);
    expect((await request("/api/chat/session", "DELETE", { ...app, "X-Chat-User": "7" })).status).toBe(401);
    expect((await request("/api/chat/session", "DELETE", app)).status).toBe(200);
    expect(await (await request("/api/chat/session", "GET", app)).json()).toMatchObject({ authenticated: false });
    expect(await (await request("/api/chat/session", "GET", browser)).json()).toMatchObject({ authenticated: true });
  });

  it("rejects an approval if the source browser signed out before exchange", async () => {
    const { request, approve, exchange, browser } = await fixture();
    const { challenge, verifier } = pkce();
    const { code } = await (await approve(challenge)).json() as { code: string };
    expect((await request("/api/chat/session", "DELETE", browser)).status).toBe(200);
    expect((await exchange(code, verifier)).status).toBe(403);
    expect((await exchange(code, verifier)).status).toBe(400);
  });
});

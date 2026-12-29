/**
 * Passkeys end to end in real Chromium: the real Bun website and database, Telegram replaced by a
 * local consent page, and Chrome's virtual WebAuthn authenticator standing in for the device.
 * Covers the one-time enrollment offer (also with only a security key, when ignored, when the visit
 * starts on Settings, when the claim answers after the visitor moved on, and when the visitor signs out
 * and back in on the same page), Settings management, passkey sign-in, an admin without a bot profile,
 * and an admin dashboard whose account changes in another tab.
 * Run with `bun test/web/passkey-browser-smoke.ts` (bundles the client) or `--production` (dist/web).
 * Set PLAYWRIGHT_CHROMIUM_EXECUTABLE to use an installed Chromium.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { AccessControl } from "../../src/access/control.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createLogger } from "../../src/logger.js";
import type { FileResolver } from "../../src/files/resolver.js";
import { WebNotFound, type ConversationRepository } from "../../src/web/repository.js";
import { startWebServer } from "../../src/web/server.js";
import { fakeTelegramLogin, signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";

assert.ok(process.versions.bun, "The passkey browser smoke test must run under Bun");
const USER = 1001;
const IGNORING = 1002;
const SECURITY_KEY = 1003;
const DIRECT = 1004;
/** A configured admin who never used the bot: the dashboard works, the chat does not. */
const ADMIN_ONLY = 1005;
const DELAYED = 1006;
/** A second admin who signs in over ADMIN_ONLY's open dashboard from another tab. */
const ADMIN_OTHER = 1007;
let consentUser = USER;
const production = process.argv.includes("--production");
const temp = await mkdtemp(path.join(os.tmpdir(), "passkey-browser-"));
// WebAuthn needs a domain, and localhost is the one secure-context domain available over plain HTTP.
const config = loadTestConfig({ WEB_ENABLED: true, ...telegramLoginConfig, WEB_PUBLIC_URL: "http://localhost", WEB_PORT: 0, WEB_HOST: "127.0.0.1", WEB_ADMIN_USER_IDS: [ADMIN_ONLY, ADMIN_OTHER],
  DB_URL: `sqlite:${path.join(temp, "bot.sqlite")}` });
const db = createDatabase(config);
await db.initialize();
const access = new AccessControl(db.db);
await access.initialize();
for (const id of [USER, IGNORING, SECURITY_KEY, DIRECT, DELAYED]) await access.allow(id);
const chat = signInOnlyChat("passkey_test_bot");
const profile = chat.service.profile.bind(chat.service);
chat.service.profile = async (id: number) => { if (id === ADMIN_ONLY || id === ADMIN_OTHER) throw new WebNotFound(); return await profile(id); };
chat.service.avatar = async () => null;
chat.service.settings = async () => ({ language: "en", timeZone: "UTC", timezoneOffsetMinutes: 0, streaming: true, memoryEnabled: true });
chat.service.threads = async () => ({ items: [], nextOffset: null });
chat.service.schedules = async () => ({ items: [] });
chat.service.memories = async (id: number) => ({ items: [], total: 0, nextOffset: null, enabled: true, user: { id, name: null, username: null, lastActivity: 0, threadCount: 0 } });
const telegram = await fakeTelegramLogin();
const consent = telegram.serveAuthorizePage(() => consentUser, () => new URL(config.WEB_PUBLIC_URL!));
const web = (await startWebServer({
  db: db.db, config, access, chat, logger: createLogger({ ...config, LOG_LEVEL: "error" }), development: !production,
  assetsDirectory: process.env.WEB_SMOKE_ASSETS ?? "dist/web",
  // The admin dashboard opens on its people list.
  repository: { users: async () => ({ items: [], nextOffset: null }) } as unknown as ConversationRepository, fileResolver: {} as FileResolver,
  telegramAuth: { ...telegram.dependencies, authorizeUrl: consent.authorizeUrl },
}))!;
config.WEB_PUBLIC_URL = `http://localhost:${web.url.port}`;
const site = config.WEB_PUBLIC_URL;
// PLAYWRIGHT_CHROMIUM_EXECUTABLE runs it with an installed Chromium instead of Playwright's download.
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined });
const errors: string[] = [];

type VirtualCredential = { credentialId: string; isResidentCredential: boolean; rpId: string; privateKey: string; userHandle: string; signCount: number };
/** `roaming` is a USB security key and nothing else, like a desktop without Touch ID or Windows Hello. */
async function device(roaming = false): Promise<{ context: BrowserContext; page: Page; credentials: () => Promise<VirtualCredential[]>; restore: (credential: VirtualCredential) => Promise<void> }> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: "en-US" });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable", { enableUI: false });
  // By default a device with a built-in authenticator that verifies the user, like Touch ID or Windows Hello.
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: roaming ? "usb" : "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  return {
    context, page,
    credentials: async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials as VirtualCredential[],
    restore: async credential => { await cdp.send("WebAuthn.addCredential", { authenticatorId, credential }); },
  };
}
async function waitFor(check: () => Promise<boolean>, message: string) {
  for (let attempt = 0; attempt < 50; attempt++) { if (await check()) return; await Bun.sleep(100); }
  assert.fail(message);
}
const promptState = async (userId = USER) => (await db.db.query<{ enrollment_prompt: string }>(sql`select enrollment_prompt from web_passkey_accounts where user_id = ${userId}`))[0]?.enrollment_prompt;
const offerRegion = (page: Page) => page.getByRole("region", { name: "Sign in faster with a passkey" });
async function signInWithTelegram(page: Page, userId: number) {
  consentUser = userId;
  await page.goto(`${site}/chat/`);
  await page.getByRole("link", { name: "Sign in with Telegram" }).click();
  await page.getByRole("button", { name: /^Account:/ }).waitFor();
}
/** An account already signed in, without going through the sign-in page. */
async function addSession(context: BrowserContext, userId: number) {
  const [name, value] = (await telegram.signIn(site, userId)).split(/=(.*)/s) as [string, string];
  await context.addCookies([{ name, value, url: site }]);
}
/** Makes the open page check its session now, as returning to the tab does. */
const recheckAdmin = async (page: Page) => { await page.evaluate(() => window.dispatchEvent(new Event("focus"))); };
const recheckChat = async (page: Page) => { await page.evaluate(() => window.dispatchEvent(new Event("chat-session-expired"))); };
const signOut = async (page: Page) => {
  await page.getByRole("button", { name: /^Account:/ }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.getByText("You signed out.").waitFor();
};

// A fresh browser needs Telegram login and an explicit decision. The callback
// is a local app stand-in, including a real exchange and independent logout.
async function checkDesktopLogin(page: Page) {
  const context = page.context();
  const nonce = () => randomBytes(32).toString("base64url");
  const verifier = nonce();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = nonce();
  const callbacks: URL[] = [];
  const listener = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/oauth/callback") return new Response(null, { status: 404 });
      callbacks.push(url);
      const outcome = url.searchParams.has("code") ? "complete" : "cancelled";
      return new Response(null, { status: 303, headers: { Location: site + "/chat/?desktop=" + outcome } });
    },
  });
  try {
    const query = new URLSearchParams({ desktop: "1", challenge, state, port: String(listener.port) });
    const authorize = site + "/chat/?" + query;
    await page.goto(authorize);
    const telegramLogin = page.getByRole("link", { name: "Sign in with Telegram" });
    await telegramLogin.click();
    const allow = page.getByRole("button", { name: "Allow sign-in" });
    await allow.waitFor();
    assert.equal(callbacks.length, 0);
    assert.equal(new URL(page.url()).searchParams.get("challenge"), challenge);
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByText("Sign-in cancelled.", { exact: true }).waitFor();
    assert.equal(callbacks[0]?.searchParams.get("error"), "access_denied");
    assert.equal(callbacks[0]?.searchParams.get("state"), state);
    assert.equal(callbacks[0]?.searchParams.has("code"), false);

    await page.goto(authorize);
    await allow.click();
    await page.getByText("Return to the Mac app. You can close this tab.").waitFor();
    assert.equal(callbacks.length, 2);
    const received = callbacks[1]!.searchParams;
    assert.deepEqual([...received.keys()].sort(), ["code", "state"]);
    assert.equal(received.get("state"), state);
    const exchange = await fetch(site + "/api/auth/desktop/exchange", {
      method: "POST", headers: { "X-Chat-Request": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ code: received.get("code"), verifier }),
    });
    assert.equal(exchange.status, 200);
    const { token } = await exchange.json() as { token: string };
    const logout = await fetch(site + "/api/chat/session", { method: "DELETE", headers: {
      "X-Chat-Request": "1", "X-Chat-User": String(USER), Authorization: "Bearer " + token,
    } });
    assert.equal(logout.status, 200);
    const browserSession = await context.request.get(site + "/api/chat/session");
    assert.equal((await browserSession.json()).authenticated, true);
  } finally {
    await listener.stop(true);
  }
}

try {
  const laptop = await device();
  const { page } = laptop;
  await page.goto(`${site}/chat/`);
  const passkeyButton = page.getByRole("button", { name: "Sign in with a passkey" });
  await passkeyButton.waitFor();
  await checkDesktopLogin(page);
  await page.goto(`${site}/chat/`);

  // The one-time offer appears after the update, and creates a discoverable passkey for this site.
  const offer = page.getByRole("region", { name: "Sign in faster with a passkey" });
  await offer.waitFor();
  await offer.getByRole("button", { name: "Create a passkey" }).click();
  await page.getByText("Passkey created. Next time, choose “Sign in with a passkey”.").first().waitFor();
  const [credential] = await laptop.credentials();
  assert.equal(credential?.isResidentCredential, true);
  assert.equal(credential?.rpId, "localhost");
  assert.equal(await promptState(), "enrolled");
  await page.reload();
  await page.getByRole("heading", { level: 1 }).waitFor();
  assert.equal(await offer.count(), 0, "The offer is shown only once");

  // Settings lists the passkey; renaming keeps it; the authenticator refuses a duplicate.
  await page.getByRole("button", { name: "Settings" }).click();
  const passkeys = page.getByRole("list", { name: "Passkeys" });
  await passkeys.getByText("Passkey", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Rename Passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Rename passkey" });
  await dialog.getByLabel("Name").fill("Work laptop");
  await dialog.getByRole("button", { name: "Save" }).click();
  await passkeys.getByText("Work laptop").waitFor();
  await page.getByRole("button", { name: "Add a passkey" }).click();
  await page.getByText("This device already has a passkey for your account.").waitFor();

  // Passkey sign-in replaces Telegram on the login screen.
  await signOut(page);
  await passkeyButton.click();
  await page.getByRole("button", { name: /^Account:/ }).waitFor();
  const [row] = await db.db.query<{ last_used_at: number | null }>(sql`select last_used_at from web_passkeys where user_id = ${USER}`);
  assert.ok(row?.last_used_at, "Sign-in records when the passkey was used");

  // A second device without a passkey for this account is not offered again; the answer is per account.
  const phone = await device();
  await phone.page.goto(`${site}/chat/`);
  await phone.page.getByRole("link", { name: "Sign in with Telegram" }).click();
  await phone.page.getByRole("button", { name: /^Account:/ }).waitFor();
  await phone.page.waitForLoadState("networkidle");
  assert.equal(await phone.page.getByRole("region", { name: "Sign in faster with a passkey" }).count(), 0);
  // From Settings the phone adds its own passkey, so the account has two.
  await phone.page.getByRole("button", { name: "Settings" }).click();
  await phone.page.getByRole("button", { name: "Add a passkey" }).click();
  await phone.page.getByText("Passkey added.").waitFor({ state: "attached" });
  await phone.page.getByRole("list", { name: "Passkeys" }).getByRole("listitem").nth(1).waitFor();

  // Removing the laptop's passkey stops it signing in. The Signal API tells the authenticator,
  // which drops it; an authenticator that missed that gets an explanation and is told again.
  const [removed] = await laptop.credentials();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Remove Work laptop" }).click();
  await page.getByRole("dialog", { name: "Remove this passkey?" }).getByRole("button", { name: "Remove" }).click();
  await page.getByText("Passkey removed.").waitFor({ state: "attached" });
  await waitFor(async () => (await laptop.credentials()).length === 0, "signalAllAcceptedCredentials removes the deleted passkey");
  await signOut(page);
  await laptop.restore(removed!);
  await passkeyButton.click();
  await page.getByRole("alert").getByText(/This passkey is not registered here/).waitFor();
  await waitFor(async () => (await laptop.credentials()).length === 0, "signalUnknownCredential removes a passkey the server rejects");
  await phone.page.getByRole("button", { name: /^Account:/ }).waitFor();

  // The admin sign-in accepts passkeys too and returns to the dashboard's session check.
  const admin = await browser.newPage();
  await admin.goto(`${site}/admin`);
  await admin.getByRole("button", { name: "Sign in with a passkey" }).waitFor();
  await admin.close();

  // An account that ignores the offer is not asked again after a reload, nor in another tab.
  const ignoring = await device(true);
  await signInWithTelegram(ignoring.page, IGNORING);
  await offerRegion(ignoring.page).waitFor();
  assert.equal(await promptState(IGNORING), "offered");
  // Signing out and back in without leaving the page mounts the workspace again; the ignored offer stays answered.
  await signOut(ignoring.page);
  await addSession(ignoring.context, IGNORING);
  await recheckChat(ignoring.page);
  await ignoring.page.getByRole("button", { name: /^Account:/ }).waitFor();
  await ignoring.page.waitForLoadState("networkidle");
  assert.equal(await offerRegion(ignoring.page).count(), 0, "An ignored offer is not shown again after signing back in on the same page");
  await ignoring.page.reload();
  await ignoring.page.getByRole("button", { name: /^Account:/ }).waitFor();
  await ignoring.page.waitForLoadState("networkidle");
  assert.equal(await offerRegion(ignoring.page).count(), 0, "An ignored offer is not shown again after a reload");
  const otherTab = await ignoring.context.newPage();
  await otherTab.goto(`${site}/chat/`);
  await otherTab.getByRole("button", { name: /^Account:/ }).waitFor();
  await otherTab.waitForLoadState("networkidle");
  assert.equal(await offerRegion(otherTab).count(), 0, "An ignored offer is not shown in another tab");
  assert.deepEqual(await ignoring.credentials(), []);
  await ignoring.context.close();

  // A computer with only a security key is offered a passkey too, and the key can keep it.
  const keyOnly = await device(true);
  await signInWithTelegram(keyOnly.page, SECURITY_KEY);
  await offerRegion(keyOnly.page).getByRole("button", { name: "Create a passkey" }).click();
  await keyOnly.page.getByText("Passkey created. Next time, choose “Sign in with a passkey”.").first().waitFor();
  const [keyCredential] = await keyOnly.credentials();
  assert.equal(keyCredential?.isResidentCredential, true);
  assert.equal(await promptState(SECURITY_KEY), "enrolled");
  const [keyRow] = await db.db.query<{ transports: string }>(sql`select transports from web_passkeys where user_id = ${SECURITY_KEY}`);
  assert.deepEqual(JSON.parse(keyRow!.transports), ["usb"]);
  await keyOnly.context.close();

  // An account already signed in (say, before passkeys shipped) that opens Settings directly
  // sees the offer there, and it stays in place on every other page until answered.
  const direct = await device();
  await addSession(direct.context, DIRECT);
  await direct.page.goto(`${site}/chat/?view=settings`);
  await direct.page.getByText("No passkeys yet. You sign in with Telegram.").waitFor();
  await offerRegion(direct.page).waitFor();
  assert.equal(await promptState(DIRECT), "offered");
  for (const view of ["Scheduled", "Memories", "New chat", "Settings"]) {
    await direct.page.getByRole("button", { name: view }).first().click();
    assert.equal(await offerRegion(direct.page).count(), 1, `The offer stays on ${view}`);
  }
  await offerRegion(direct.page).getByRole("button", { name: "Not now" }).first().click();
  assert.equal(await offerRegion(direct.page).count(), 0);
  await direct.context.close();

  // A claim that answers only after the visitor left Home for Settings still shows the offer there,
  // and a passkey created from it appears in the Settings list.
  const delayed = await device();
  await addSession(delayed.context, DELAYED);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let claimed = false;
  await delayed.page.route("**/api/chat/passkey-prompt", async route => { claimed = true; await held; await route.continue(); });
  await delayed.page.goto(`${site}/chat/`);
  await waitFor(async () => claimed, "Home claims the offer");
  await delayed.page.getByRole("button", { name: "Settings" }).click();
  await delayed.page.getByText("No passkeys yet. You sign in with Telegram.").waitFor();
  assert.equal(await offerRegion(delayed.page).count(), 0);
  release();
  await offerRegion(delayed.page).getByRole("button", { name: "Create a passkey" }).click();
  await delayed.page.getByText("Passkey created. Next time, choose “Sign in with a passkey”.").first().waitFor();
  assert.equal(await promptState(DELAYED), "enrolled");
  await delayed.page.getByText("No passkeys yet. You sign in with Telegram.").waitFor({ state: "detached" });
  assert.equal(await delayed.page.getByRole("list", { name: "Passkeys" }).getByRole("listitem").count(), 1);
  await delayed.context.close();

  // An admin without a bot profile is offered a passkey on the dashboard, manages it there,
  // and signs in with it, while the chat stays closed to them.
  const adminOnly = await device();
  consentUser = ADMIN_ONLY;
  await adminOnly.page.goto(`${site}/admin`);
  await adminOnly.page.getByRole("link", { name: "Sign in with Telegram" }).click();
  // The Sign-in section is already open when the offer creates the passkey, and its list reloads.
  await offerRegion(adminOnly.page).getByRole("button", { name: "Create a passkey" }).waitFor();
  await adminOnly.page.getByRole("button", { name: "Sign-in" }).click();
  await adminOnly.page.getByText("No passkeys yet. You sign in with Telegram.").waitFor();
  await offerRegion(adminOnly.page).getByRole("button", { name: "Create a passkey" }).click();
  await adminOnly.page.getByText("Passkey created. Next time, choose “Sign in with a passkey”.").first().waitFor();
  assert.equal(await promptState(ADMIN_ONLY), "enrolled");
  assert.equal((await adminOnly.credentials()).length, 1);
  await adminOnly.page.getByText("No passkeys yet. You sign in with Telegram.").waitFor({ state: "detached" });
  await adminOnly.page.getByRole("list", { name: "Passkeys" }).getByText("Passkey", { exact: true }).waitFor();
  await adminOnly.context.clearCookies();
  await adminOnly.page.reload();
  await adminOnly.page.getByRole("button", { name: "Sign in with a passkey" }).click();
  await adminOnly.page.getByRole("button", { name: "Sign-in" }).waitFor();
  await adminOnly.page.goto(`${site}/chat/`);
  await adminOnly.page.getByRole("link", { name: "Sign in with Telegram" }).waitFor();
  assert.equal(await adminOnly.page.getByRole("button", { name: /^Account:/ }).count(), 0, "Admin access alone does not open the chat");

  // Another admin signing in from another tab replaces the whole dashboard: the first admin's open
  // dialog and passkey list do not carry over to the new account.
  await adminOnly.page.goto(`${site}/admin?view=sign-in`);
  await adminOnly.page.getByRole("button", { name: "Rename Passkey" }).click();
  const renameDialog = adminOnly.page.getByRole("dialog", { name: "Rename passkey" });
  await renameDialog.waitFor();
  await addSession(adminOnly.context, ADMIN_OTHER);
  await recheckAdmin(adminOnly.page);
  await waitFor(async () => (await adminOnly.page.evaluate(() => fetch("/api/admin/session").then(r => r.json()) as Promise<{ userId?: number }>)).userId === ADMIN_OTHER, "The other tab's sign-in replaces the session");
  // The previous admin's dialog closes when the account changes.
  await renameDialog.waitFor({ state: "detached" });
  await offerRegion(adminOnly.page).waitFor();
  await adminOnly.page.getByText("No passkeys yet. You sign in with Telegram.").waitFor();
  assert.equal(await adminOnly.page.getByRole("button", { name: "Rename Passkey" }).count(), 0, "The previous admin's passkeys are not listed");
  assert.equal(await promptState(ADMIN_OTHER), "offered");
  // The second admin ignores the offer, the session ends, and they sign in again on the same page: no second offer.
  await adminOnly.context.clearCookies();
  await recheckAdmin(adminOnly.page);
  await adminOnly.page.getByText("Your session ended. Sign in again to continue.").waitFor();
  await addSession(adminOnly.context, ADMIN_OTHER);
  await recheckAdmin(adminOnly.page);
  await adminOnly.page.getByRole("button", { name: "Sign-in" }).waitFor();
  await adminOnly.page.waitForLoadState("networkidle");
  assert.equal(await offerRegion(adminOnly.page).count(), 0, "An ignored admin offer is not shown again after signing back in on the same page");
  await adminOnly.context.close();

  const unexpected = errors.filter(error => !/status of (401|404)/.test(error));
  assert.deepEqual(unexpected, []);
  await laptop.context.close();
  await phone.context.close();
  console.log("Passkey browser smoke passed: enrollment offer (platform, security key, ignored, direct Settings entry, delayed claim), Settings management, passkey sign-in, removal, admin-only account, same-page sign-out and return, admin account switch");
} finally {
  await browser.close();
  await web.stop();
  await consent.stop();
  await db.destroy();
  await rm(temp, { recursive: true, force: true });
}

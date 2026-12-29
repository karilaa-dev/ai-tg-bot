// Local computer chats only. Run "bun --no-env-file scripts/dev-client.ts" after "bun run build:web".
// Keep this entry point separate from the bot and from the production website's sign-in routes.
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { Bot } from "grammy";
import { AccessControl } from "../src/access/control.js";
import type { BotContext } from "../src/bot/context.js";
import { installBot } from "../src/bot/router.js";
import { CodexRuntimeManager } from "../src/codex/runtime.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/index.js";
import { createRepos } from "../src/db/repos/index.js";
import { loadDeviceIdentity } from "../src/devices/channel.js";
import { DeviceHub } from "../src/devices/hub.js";
import { RoutedRuntime } from "../src/devices/runtime.js";
import { maxStoredFileBytes } from "../src/files/limits.js";
import { LocalFileStore } from "../src/files/localStore.js";
import { FileResolver } from "../src/files/resolver.js";
import { createLogger } from "../src/logger.js";
import { WebHttpError } from "../src/web/auth.js";
import { WebChatAuth } from "../src/web/chat-auth.js";
import { BotChatService } from "../src/web/chat-service.js";
import { ConversationRepository } from "../src/web/repository.js";
import { startWebServer } from "../src/web/server.js";
import { WebSessionStore } from "../src/web/session-store.js";
import { UploadRecovery } from "../src/web/upload-recovery.js";

const loopback = "127.0.0.1";
const userId = 1;
const randomToken = () => randomBytes(32).toString("base64url");
const disabled = async (): Promise<never> => { throw new Error("Unavailable in the local computer launcher."); };

// The link is a one-time capability. Keep it out of HTTP URLs, access logs, referrers and history.
// A cookie set on this ephemeral loopback port is available to the real website on the same host.
function localSignIn(auth: WebChatAuth, website: string) {
  let secret = "";
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const nonce = randomToken();
  const server = Bun.serve({
    hostname: loopback, port: 0, development: false, maxRequestBodySize: 1024,
    async fetch(request, server) {
      const origin = server.url.origin;
      if (request.headers.get("host") !== server.url.host || new URL(request.url).pathname !== "/") {
        return new Response(null, { status: 404 });
      }
      const headers = new Headers({
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'`,
      });
      if (request.method === "GET") {
        headers.set("Content-Type", "text/html;charset=utf-8");
        return new Response(`<!doctype html><title>AI Karilaa local sign-in</title>
<p>Open the single-use link from your local terminal to sign in. Restart the launcher for a new link.</p>
<script nonce="${nonce}">
  const key = location.hash.slice(1);
  history.replaceState(null, "", "/");
  if (key) fetch("/", {method:"POST", headers:{"X-Local-Sign-In":key}}).then(response => {
    if (response.ok) location.replace("${website}/chat/");
  });
</script>`, { headers });
      }
      if (request.method !== "POST" || request.headers.get("origin") !== origin ||
        !secret || request.headers.get("X-Local-Sign-In") !== secret) return new Response(null, { status: 403, headers });
      secret = "";
      headers.set("Set-Cookie", await auth.establishSession(request, userId));
      return new Response(null, { status: 204, headers });
    },
    error: () => new Response(null, { status: 500 }),
  });
  function printLink() {
    clearTimeout(expiry);
    secret = randomToken();
    expiry = setTimeout(() => { secret = ""; }, 10 * 60_000);
    console.log(`Open this one-use link within ten minutes\n${server.url.href}#${secret}\nPress Enter here for a fresh sign-in link. Ctrl+C stops this server.`);
  }
  if (process.stdin.isTTY) process.stdin.on("data", printLink);
  return {
    origin: server.url.origin,
    printLink,
    stop() {
      process.stdin.off("data", printLink);
      process.stdin.pause();
      secret = "";
      clearTimeout(expiry);
      return server.stop(true);
    },
  };
}

async function main() {
  if (!process.stdout.isTTY) return fail("Run this command in a private terminal to receive the one-use sign-in link.");
  const { values } = parseArgs({ options: { port: { type: "string", default: "3005" } } });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return fail("Choose a port from 1024 to 65535.");
  if (!await Bun.file("dist/web/index.html").exists()) return fail("Run bun run build:web first.");
  process.umask(0o077);
  const data = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "ai-karilaa-web-dev", String(port));
  const website = `http://${loopback}:${port}`;
  // No bot, OAuth, Modal, external tools, host Codex profile or database settings from the main installation.
  const allowed = /^\s*(?:export\s+)?(?:OPENAI_API_KEY|CODEX_MODEL|CODEX_HELPER_MODEL|CODEX_REASONING_EFFORT)\s*=/;
  const env = process.env.OPENAI_API_KEY ? {} : parseEnv((await Bun.file(".env").text().catch(() => ""))
    .split(/\r?\n/).filter(line => allowed.test(line)).join("\n"));
  const config = loadConfig({
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? env.OPENAI_API_KEY,
    CODEX_MODEL: process.env.CODEX_MODEL ?? env.CODEX_MODEL,
    CODEX_HELPER_MODEL: process.env.CODEX_HELPER_MODEL ?? env.CODEX_HELPER_MODEL,
    CODEX_REASONING_EFFORT: process.env.CODEX_REASONING_EFFORT ?? env.CODEX_REASONING_EFFORT,
    CODEX_AUTH_DIR: path.join(data, "codex"), CODEX_AUTH_FILE: path.join(data, "codex", "auth.json"),
    DB_URL: "sqlite:" + path.join(data, "chat.db"), FILE_STORAGE_PATH: path.join(data, "files"),
    WEB_ENABLED: "true", WEB_HOST: loopback, WEB_PORT: String(port), WEB_PUBLIC_URL: website,
    WEB_TELEGRAM_CLIENT_ID: "1", WEB_TELEGRAM_CLIENT_SECRET: randomToken(),
    BOT_TOKEN: "1:disabled", MODAL_TOKEN_ID: "disabled", MODAL_TOKEN_SECRET: "disabled", MODAL_IMAGE_ID: "im-disabled",
    LOG_LEVEL: "error",
  });
  if (!config.OPENAI_API_KEY) return fail("Set OPENAI_API_KEY in the local application environment before starting.");
  await fs.mkdir(data, { mode: 0o700, recursive: true });
  const stat = await fs.lstat(data);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || stat.mode & 0o077))) {
    return fail("The development data directory must be private to your account.");
  }

  const cleanup: Array<() => Promise<unknown>> = [];
  const shutdown = Promise.withResolvers<void>();
  process.once("SIGTERM", () => shutdown.resolve());
  process.once("SIGINT", () => shutdown.resolve());
  try {
    const logger = createLogger(config);
    const logError = logger.error;
    logger.error = message => logError(message);
    const db = createDatabase(config, logger);
    cleanup.push(() => db.destroy());
    await db.initialize();
    const access = new AccessControl(db.db);
    await access.initialize();
    const repos = createRepos(db.db, db.search);
    await repos.users.ensure({ tgId: userId, firstName: "Local user", lang: "en" });
    await access.allow(userId);
    const sessions = new WebSessionStore(db.db);
    const signIn = localSignIn(new WebChatAuth(config, access, sessions), website);
    cleanup.push(() => signIn.stop());
    const devices = new DeviceHub(db.db, access, logger, loadDeviceIdentity(path.join(data, "device-key.pem")));
    const fileResolver = new FileResolver(repos.files, undefined, new LocalFileStore(config.FILE_STORAGE_PATH, maxStoredFileBytes(config)));
    const commandRuntime = new RoutedRuntime({ config, repos, fileResolver }, {
      execute: disabled, withCodex: disabled, materializeFiles: disabled, readWorkspaceFile: disabled,
      writeWorkspaceFile: disabled, readSourceFile: disabled, stageWorkspaceFile: disabled, dispose: async () => {},
    }, devices);
    cleanup.push(() => commandRuntime.dispose());
    const codex = new CodexRuntimeManager({ config, db, repos, logger, commandRuntime });
    cleanup.push(() => codex.dispose());
    await codex.initialize();
    // Reuse the actual turn coordinator and file adapters. No Telegram initialization or polling.
    const bot = new Bot<BotContext>(config.BOT_TOKEN);
    bot.api.config.use(disabled);
    const services = installBot(bot, { config, db, repos, access, logger, codex, commandRuntime, fileResolver });
    cleanup.push(async () => { await services.turnCoordinator.shutdown(); await services.conversations.waitForCompactions(); });
    const uploadRecovery = new UploadRecovery({
      db: db.db, config, logger, revokeFile: id => fileResolver.revokeLocalFile(id),
      revokeFiles: ids => fileResolver.revokeLocalFiles(ids), sweepStaging: () => fileResolver.sweepRevokedStaging(),
    });
    cleanup.push(() => uploadRecovery.stop());
    await uploadRecovery.drain();
    uploadRecovery.start();
    const repository = new ConversationRepository(db.db, repos);
    const service = new BotChatService({ services, devices, repository, api: bot.api, uploadRecovery });
    service.avatar = async () => null;
    const create = service.createThread.bind(service);
    service.createThread = (id, title, device) => {
      if (!device) throw new WebHttpError(400, "Choose a connected computer. Cloud chats are unavailable here.");
      return create(id, title, device);
    };
    const web = await startWebServer({
      config, db: db.db, access, repository, logger, devices, fileResolver, chat: { service, botUsername: "" },
      turnDraft: id => services.turnCoordinator.draft(id),
      telegramAuth: { authorizeUrl: signIn.origin, fetch: disabled, jwks: disabled },
    });
    if (!web) throw new Error("Website unavailable.");
    cleanup.push(() => sessions.revokeUser(userId), () => web.stop());
    await sessions.revokeUser(userId);
    console.log(`Local AI Karilaa website and client pairing address\n${website}\nSelect a computer for each new chat. Messages use the configured OpenAI API key.`);
    signIn.printLink();
    await shutdown.promise;
  } finally {
    for (const stop of cleanup.reverse()) await stop().catch(() => fail("A local service could not shut down cleanly."));
  }
}

function fail(message: string) {
  console.error(message);
  process.exitCode = 1;
}

// Never print configuration, request headers, credentials or response bodies on startup errors.
await main().catch(error => fail(error?.cause?.code === "EADDRINUSE"
  ? "The development port is busy. Use --port with a different port." : "The local computer website could not start."));

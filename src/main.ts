import { loadDeviceIdentity } from "./devices/channel.js";
import { DeviceHub } from "./devices/hub.js";
import { locales } from "./locales.js";
import { maxStoredFileBytes } from "./files/limits.js";
import { minecraftService } from "./minecraft/service.js";
import { startWebServer } from "./web/server.js";
import { ConversationRepository } from "./web/repository.js";
import { CodexLoginManager } from "./web/codex-login.js";
import { BotChatService } from "./web/chat-service.js";
import { WebFileSourceAdapter } from "./web/file-source.js";
import type { BotServices } from "./bot/context.js";
import { run } from "@grammyjs/runner";
import { localizedCommands } from "./bot/commands.js";
import { createBot } from "./bot/router.js";
import { drainTelegramIntake } from "./bot/batching.js";
import { isBrowserUseConfigured, loadConfig, type AppConfig } from "./config.js";
import { createBrowserUseClient } from "./browserUse/client.js";
import { createDatabase } from "./db/index.js";
import { createRepos } from "./db/repos/index.js";
import { createLogger, type Logger } from "./logger.js";
import { CodexRuntimeManager } from "./codex/runtime.js";
import { createModalClient } from "./modal/client.js";
import { ModalCosts } from "./modal/costs.js";
import { createCommandRuntime } from "./sandbox/runtime.js";
import type { CommandRuntime } from "./sandbox/types.js";
import type { ThreadTurnCoordinator } from "./ai/threadTurnCoordinator.js";
import { AccessControl } from "./access/control.js";
import { FileResolver } from "./files/resolver.js";
import { LocalFileStore } from "./files/localStore.js";
import { ChatScheduler } from "./scheduling/runner.js";
import { UploadRecovery } from "./web/upload-recovery.js";

const config = loadConfig();
const logger = createLogger(config);
const db = createDatabase(config, logger);
let web: Awaited<ReturnType<typeof startWebServer>>;
let codex: CodexRuntimeManager | undefined;
let codexLogin: CodexLoginManager | undefined;
let sandboxRuntime: CommandRuntime | undefined;
let costClient: ReturnType<typeof createModalClient> | undefined;
let scheduler: ChatScheduler | undefined;
let uploadRecovery: UploadRecovery | undefined;
let turnCoordinator: ThreadTurnCoordinator | undefined;
let botServices: BotServices | undefined;
logger.info("bot process starting", {
  logLevel: logger.level,
  db: db.dialect,
  inferenceProvider: "codex",
  sandboxProvider: "modal",
  model: config.CODEX_MODEL,
  apiFallback: Boolean(config.OPENAI_API_KEY),
});
if (process.env.WEB_ADMIN_TOKEN && config.WEB_ENABLED) {
  logger.warn("WEB_ADMIN_TOKEN is no longer used; admins sign in with Telegram. List their IDs in WEB_ADMIN_USER_IDS.", {
    adminUserIds: config.WEB_ADMIN_USER_IDS.length,
  });
}

try {
  logger.debug("initializing database");
  await db.initialize();
  const access = new AccessControl(db.db);
  await access.initialize();
  await checkConfiguredBrowserUse(config, logger);
  const repos = createRepos(db.db, db.search);
  const fileResolver = new FileResolver(repos.files, undefined, new LocalFileStore(config.FILE_STORAGE_PATH, maxStoredFileBytes(config)));
  fileResolver.registry.register(new WebFileSourceAdapter(db.db));
  const devices = new DeviceHub(db.db, access, logger, config.WEB_ENABLED
    ? loadDeviceIdentity(config.DEVICE_IDENTITY_FILE ?? config.FILE_STORAGE_PATH.replace(/[\\/]+$/, "") + ".device-key.pem") : undefined);
  sandboxRuntime = await createCommandRuntime({ config, repos, logger, fileResolver }, devices);
  // Uploads abandoned by a crash are reclaimed now and then periodically, so their quota and bytes come back.
  const recovery = uploadRecovery = new UploadRecovery({
    db: db.db, config, logger, revokeFile: fileId => fileResolver.revokeLocalFile(fileId),
    revokeFiles: fileIds => fileResolver.revokeLocalFiles(fileIds),
    sweepStaging: () => fileResolver.sweepRevokedStaging(),
  });
  await recovery.drain().catch((err) => logger.warn("upload recovery at startup failed", { err: String(err) }));
  recovery.start();
  codex = new CodexRuntimeManager({ config, db, repos, logger, commandRuntime: sandboxRuntime });
  await codex.initialize();
  await codex.browserRuntime?.recoverSessions();
  const codexRuntime = codex;
  codexLogin = new CodexLoginManager({
    credentialStatus: () => codexRuntime.credentials.status(),
    saveCredential: (credential, signal) => codexRuntime.credentials.saveLogin(credential, signal),
  });
  const bot = createBot({
    config,
    db,
    logger,
    repos,
    access,
    fileResolver,
    commandRuntime: sandboxRuntime,
    codex,
  });
  const services = (bot as typeof bot & { services: BotServices }).services;
  turnCoordinator = services.turnCoordinator;
  botServices = services;
  await bot.init();
  scheduler = new ChatScheduler({ schedules: repos.schedules, access, logger,
    deviceReady: (userId, device) => devices.readyForSchedule(userId, device),
    wake: id => services.turnCoordinator.wake(id) });
  scheduler.start();
  const costs = new ModalCosts(config, () => {
    costClient ??= createModalClient(config);
    return costClient.apps.fromName(config.MODAL_APP_NAME);
  }, logger);
  const minecraft = minecraftService(config, codexRuntime.credentials, user => access.isAllowed(user), sandboxRuntime.withMinecraftWorkspace);
  const repository = new ConversationRepository(db.db, repos, bot.botInfo.id, undefined, costs, minecraft?.store);
  web = await startWebServer({
    db: db.db,
    browserRuntime: codexRuntime.browserRuntime,
    minecraft,
    development: process.argv.includes("--web-dev"), config, repository,
    fileResolver: services.fileResolver, logger, codexLogin, access, devices,
    turnDraft: threadId => services.turnCoordinator.draft(threadId),
    chat: { service: new BotChatService({ services, devices, repository, api: bot.api, uploadRecovery: recovery }), botUsername: bot.botInfo.username ?? "" },
  });
  logger.debug("registering bot commands");
  await bot.api.setMyCommands(localizedCommands("en"));
  for (const language_code of locales) {
    if (language_code !== "en") await bot.api.setMyCommands(localizedCommands(language_code), { scope: { type: "all_private_chats" }, language_code });
  }
  logger.info("database initialized, runner polling started");
  // Reset Telegram's saved update filter so native draft-stop updates arrive.
  const handle = run(bot, { runner: { fetch: { allowed_updates: [] } } });
  logger.info("bot started", { username: bot.botInfo.username });
  const stop = async () => {
    if (!handle.isRunning()) return;
    logger.info("bot stopping");
    await handle.stop();
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  await handle.task();
} catch (err) {
  logger.error("bot stopped", { err: String(err) });
  process.exitCode = 1;
} finally {
  // Polling has stopped. Accept Telegram input that is still collecting or retrying
  // while the coordinator and database are still available.
  if (botServices) await drainTelegramIntake(botServices).catch((err) => logger.warn("Telegram intake drain failed", { err: String(err) }));
  await scheduler?.stop();
  await uploadRecovery?.stop().catch((err) => logger.warn("upload recovery shutdown failed", { err: String(err) }));
  await web?.stop().catch((err) => logger.warn("website shutdown failed", { err: String(err) }));
  costClient?.close();
  await codexLogin?.stop().catch(() => logger.warn("Codex login shutdown failed"));
  await turnCoordinator?.shutdown().catch((err) => logger.warn("turn coordinator shutdown failed", { err: String(err) }));
  await botServices?.routerState.intake.waitForIdle();
  await botServices?.conversations.waitForCompactions();
  await codex?.dispose().catch((err) => logger.warn("Codex runtime disposal failed", { err: String(err) }));
  await sandboxRuntime?.dispose().catch((err) => {
    process.exitCode = 1;
    logger.warn("Sandbox runtime disposal failed", { err: String(err) });
  });
  logger.debug("destroying database connection");
  await db.destroy().catch((err) => logger.warn("database destroy failed", { err: String(err) }));
}

async function checkConfiguredBrowserUse(
  config: Pick<AppConfig, "BROWSER_USE_API_KEY" | "BROWSER_USE_API_TIMEOUT_MS">,
  logger: Logger,
): Promise<void> {
  if (!isBrowserUseConfigured(config)) {
    logger.info("Browser Use Cloud disabled; interactive browser tools are unavailable");
    return;
  }
  logger.debug("checking Browser Use Cloud authentication");
  try {
    const active = await createBrowserUseClient(config).listActiveBrowsers();
    logger.info("Browser Use Cloud authentication passed", { activeBrowsers: active.totalItems });
  } catch (err) {
    logger.warn("Browser Use Cloud authentication failed; browser-backed tools may be unavailable", {
      err: String(err),
    });
  }
}

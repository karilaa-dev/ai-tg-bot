import { randomUUID } from "node:crypto";
import { currentTurnAssistantResult } from "../src/ai/currentTurnResult.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/index.js";
import { createRepos } from "../src/db/repos/index.js";
import { createLogger } from "../src/logger.js";
import { createCommandRuntime } from "../src/sandbox/runtime.js";
import type { CommandRuntime } from "../src/sandbox/types.js";
import { cleanupSmokeWorkspaces } from "./cleanup-smoke-workspaces.js";
import { PiRuntimeManager } from "../src/pi/runtime.js";

const baseConfig = loadConfig();
const config = { ...baseConfig, SANDBOX_DEPLOYMENT_ID: `pi-smoke-${randomUUID()}`, DB_URL: "sqlite::memory:" };
const logger = createLogger(config);
const db = createDatabase(config, logger);
let pi: PiRuntimeManager | undefined;
let commandRuntime: CommandRuntime | undefined;

try {
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 9_999_001, firstName: "Pi smoke", lang: "en" });
  const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Pi smoke" });
  commandRuntime = await createCommandRuntime({
    config,
    repos,
    logger,
  });
  pi = new PiRuntimeManager({ config, db, repos, logger, commandRuntime });
  await pi.initialize();
  if (process.env.PI_SMOKE_FORCE_OPENROUTER === "1") {
    const attempt = pi.providerRouter.circuit.acquire();
    if (attempt.allowed) attempt.recordFailure();
  }
  const runtime = await pi.runtime(thread, user);
  await runtime.bridge.beginTurn({
    api: {} as never,
    chatId: user.tg_id,
    resolveFile: async () => {
      throw new Error("The smoke check did not supply an image.");
    },
  });
  const prompt = process.env.PI_SMOKE_PROMPT?.trim()
    || "Reply with exactly PI_SMOKE_OK and no other text.";
  const start = runtime.session.messages.length;
  await runtime.session.prompt(prompt, { expandPromptTemplates: false, source: "extension" });
  const messages = runtime.session.messages.slice(start);
  const assistant = messages.findLast(message => message.role === "assistant");
  const { text } = currentTurnAssistantResult(messages);
  if (!assistant || assistant.stopReason === "error" || !text) {
    throw new Error(assistant?.errorMessage || "Pi returned no assistant text.");
  }
  if (!process.env.PI_SMOKE_PROMPT?.trim() && text !== "PI_SMOKE_OK") {
    throw new Error(`Unexpected smoke-check response: ${text}`);
  }
  const requiredProvider = process.env.PI_SMOKE_REQUIRE_PROVIDER?.trim();
  if (requiredProvider && assistant.provider !== requiredProvider) {
    throw new Error(`Expected provider ${requiredProvider}, received ${assistant.provider}. Codex configured: ${pi.providerRouter.codexConfigured()}`);
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    forcedOpenRouter: process.env.PI_SMOKE_FORCE_OPENROUTER === "1",
    codexConfigured: pi.providerRouter.codexConfigured(),
    provider: assistant.provider,
    model: assistant.model,
    thinkingLevel: runtime.session.thinkingLevel,
    sessionFile: runtime.session.sessionFile,
    text,
  }, null, 2)}\n`);
} finally {
  await pi?.dispose();
  await commandRuntime?.dispose();
  if (commandRuntime) await cleanupSmokeWorkspaces(config, db.db);
  await db.destroy();
}

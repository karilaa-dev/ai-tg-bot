import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { closeOpenAICodexWebSocketSessions } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/index.js";
import { createRepos } from "../src/db/repos/index.js";
import { createLogger } from "../src/logger.js";
import { PiRuntimeManager } from "../src/pi/runtime.js";
import { createCommandRuntime } from "../src/sandbox/runtime.js";
import type { CommandRuntime } from "../src/sandbox/types.js";
import { cleanupSmokeWorkspaces } from "./cleanup-smoke-workspaces.js";
import { skillReadCoverage } from "./skillReadCoverage.js";

// The extension runner receives both top-level calls and nested codemode calls.
const firstActions = {
  compose: ["web_search", "web_extract", "bash"],
  generate: ["generate_image"],
  animate: ["bash"],
};
const scenarios: Array<{ prompt: string; intent: keyof typeof firstActions }> = [
  { prompt: "Create collage of 20 arts with kasane teto", intent: "compose" },
  { prompt: "Create a mood board for a coastal bedroom", intent: "compose" },
  { prompt: "Make a presentation about ocean wildlife", intent: "compose" },
  { prompt: "Draw a watercolor fox reading under a mushroom", intent: "generate" },
  { prompt: "Generate an original illustration of an underwater city for my presentation", intent: "generate" },
  { prompt: "Make a 6-second MP4 of a bar chart growing to show 12, 18 and 26 sales in January, February and March.", intent: "animate" },
  { prompt: "Сделай зацикленную GIF-анимацию трёх прыгающих точек на синем фоне.", intent: "animate" },
];
const fframesPath = await fs.realpath("skills/fframes-video/SKILL.md");
const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "ai-tg-image-intent-"));
const config = {
  ...loadConfig(),
  SANDBOX_DEPLOYMENT_ID: `pi-smoke-${randomUUID()}`, DB_URL: "sqlite::memory:",
  PI_CODING_AGENT_DIR: agentDir,
  BROWSER_USE_API_KEY: undefined,
};
const logger = createLogger(config);
const db = createDatabase(config, logger);
let commands: CommandRuntime | undefined;
let pi: PiRuntimeManager | undefined;
try {
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  commands = await createCommandRuntime({ config, repos, logger });
  pi = new PiRuntimeManager({ config, db, repos, logger, commandRuntime: commands });
  const user = await repos.users.ensure({ tgId: 9_999_005, firstName: "Image intent check", lang: "en" });
  let failed = 0;
  for (const scenario of scenarios) {
    const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Image intent check" });
    const runtime = await pi.runtime(thread, user);
    await runtime.bridge.beginTurn({
      api: {} as never,
      chatId: user.tg_id,
      resolveFile: async () => { throw new Error("No attachments"); },
    });
    const agent = runtime.session.agent;
    const runner: AgentSession["extensionRunner"] = runtime.session.extensionRunner;
    assert(runner.hasHandlers("tool_call") && runner.hasHandlers("tool_result"), "Cannot intercept tools in this session.");
    const emitToolCall = runner.emitToolCall.bind(runner);
    const emitToolResult = runner.emitToolResult.bind(runner);
    let action: string | undefined;
    const reads: Array<{ isError: boolean; details: unknown }> = [];
    runner.emitToolResult = async event => {
      const result = await emitToolResult(event);
      if (event.toolName === "read" && action === undefined) {
        reads.push({ isError: result?.isError ?? event.isError, details: result?.details ?? event.details });
      }
      return result;
    };
    runner.emitToolCall = async event => {
      const { toolName: name, input } = event;
      if (name === "read" || name === "tool_search" || name === "codemode"
        || (name === "memo" && Array.isArray(input.args) && input.args[0] === "wake")) {
        return emitToolCall(event);
      }
      action ??= name;
      agent.abort();
      return { block: true, reason: "Intent check ends before tool execution." };
    };
    const timer = setTimeout(() => agent.abort(), 120_000);
    try {
      await runtime.session.prompt(scenario.prompt, {
        expandPromptTemplates: false,
        source: "extension",
      });
    } finally {
      clearTimeout(timer);
      runner.emitToolCall = emitToolCall;
      runner.emitToolResult = emitToolResult;
      await runtime.bridge.endTurn();
    }
    const fframesRead = skillReadCoverage(fframesPath, reads);
    const passed = action !== undefined && firstActions[scenario.intent].includes(action)
      && fframesRead === (scenario.intent === "animate" ? "complete" : "none");
    if (!passed) failed++;
    process.stdout.write(JSON.stringify({ ...scenario, fframesRead, action: action ?? null, passed }) + "\n");
  }
  assert.equal(failed, 0, `${failed} image intent scenarios failed`);
} finally {
  await pi?.dispose();
  await commands?.dispose();
  if (commands) await cleanupSmokeWorkspaces(config, db.db);
  await db.destroy();
  await fs.rm(agentDir, { recursive: true, force: true });
  closeOpenAICodexWebSocketSessions();
}

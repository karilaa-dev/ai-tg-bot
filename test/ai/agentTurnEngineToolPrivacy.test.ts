import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Api } from "grammy";
import { localCodex } from "../helpers/localCodex.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import type { TurnDraft, TurnInput } from "../../src/ai/types.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { createLogger } from "../../src/logger.js";
import { CodexRuntimeManager } from "../../src/codex/runtime.js";
import { messageView } from "../../src/web/message-view.js";
import { deferred } from "../helpers/async.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("website tool privacy through real Codex execution", () => {
  it.each([
    "opaque-provider-credential",
    `opaque-provider-credential-${"private".repeat(20)}`,
    "opaque-provider-credential&<value>",
  ])("withholds raw tool labels before truncation or HTML escaping: %s", async credential => {
    const h = await setup([
      { name: "search_thread", arguments: { query: credential } },
      { name: "prepare_response", arguments: { text: "Done" } },
    ], { credential, streaming: true });

    await runTurn(h.input);

    expect(h.drafts.some(draft => draft.toolActivity?.calls.some(call => call.name === "search_thread"))).toBe(true);
    expect(h.drafts.every(draft => draft.thinking === "")).toBe(true);
    expect(JSON.stringify(h.drafts)).not.toContain("opaque-provider-credential");
    const assistant = await h.assistant();
    expect(assistant.content_json).not.toContain("opaque-provider-credential");
    expect(assistant.thinking).not.toContain("opaque-provider-credential");
  });

  it.each([false, true])("withholds browser input before nested execution and after an earlier failure (stream=%s)", async streaming => {
    const privateValue = "synthetic-nested-browser-password";
    const code = `throw new Error("earlier operation failed"); await tools.browser_type({tab_id:"tab-1",ref:"r7",text:"${privateValue}"});`;
    const h = await setup([
      { name: "codemode", arguments: { code } },
      { name: "prepare_response", arguments: { text: "The script failed" } },
    ], { streaming });

    await runTurn(h.input);

    // Code Mode source is private even if JS fails before a nested tool is called.
    const assistant = await h.assistant();
    expect(JSON.stringify(h.drafts)).not.toContain(privateValue);
    expect(assistant.content_json).not.toContain(privateValue);
    expect(JSON.stringify(messageView(assistant, []))).not.toContain("earlier operation failed");
    expect(assistant.text_plain).toBe("The script failed");
  });

  it.each([false, true])("keeps tool arguments out of Telegram statuses and drafts (stream=%s)", async streaming => {
    const credential = "opaque-provider-credential&value";
    const hold = deferred<void>();
    const h = await setup([
      { name: "search_thread", arguments: { query: credential } },
      { name: "prepare_response", arguments: { text: "Done" } },
    ], { credential, streaming, hold: hold.promise });
    const updates: string[] = [];
    h.input.api.config.use(async (prev, method, payload, signal) => {
      if (method === "editMessageText" || method === "sendRichMessageDraft") updates.push(JSON.stringify(payload));
      return prev(method, payload, signal);
    });
    const execution = runTurn({ ...h.input, origin: "telegram" });
    try {
      await vi.waitFor(() => expect(updates.join(" ")).toContain("Searching chat"), { timeout: 3500 });
    } finally {
      hold.resolve();
      await execution;
    }
    expect(updates.join(" ")).not.toContain("opaque-provider-credential");
    expect(JSON.stringify(h.drafts)).not.toContain("opaque-provider-credential");
    const assistant = await h.assistant();
    expect(assistant.thinking).not.toContain("opaque-provider-credential");
  });

  it("sanitizes native command details in the website projection", async () => {
    const credential = "opaque-provider-credential&value";
    const h = await setup([
      { name: "codemode", arguments: { code: `text(await tools.exec_command({cmd:"printf '%s' '${credential}'"}))` } },
      { name: "prepare_response", arguments: { text: "Checked" } },
    ], { credential, streaming: true });
    await runTurn(h.input);
    expect(h.drafts.some(draft => draft.toolActivity?.calls.some(call => call.name === "exec_command"))).toBe(true);
    const assistant = await h.assistant();
    expect(JSON.stringify(h.drafts)).not.toContain("opaque-provider-credential");
    expect(JSON.stringify(messageView(assistant, []))).not.toContain("opaque-provider-credential");
  });
});

async function setup(
  calls: Array<{ name: string; arguments: Record<string, unknown> }>,
  options: { credential?: string; streaming: boolean; hold?: Promise<void> },
) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-tool-privacy-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const config = loadTestConfig({
    CODEX_AUTH_DIR: directory,
    CODEX_AUTH_FILE: path.join(directory, "no-auth.json"),
    BROWSER_USE_API_KEY: undefined,
    OPENROUTER_API_KEY: options.credential ?? "unit-provider-credential",
    LOG_LEVEL: "error",
  });
  const db = createDatabase(config);
  await db.initialize();
  cleanups.push(() => db.destroy());
  const repos = createRepos(db.db, db.search);
  const storedUser = await repos.users.ensure({ tgId: 91828, firstName: "Test", lang: "en" });
  const user = { ...storedUser, stream_mode: options.streaming ? 1 : 0 };
  const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Tool privacy", origin: "telegram" });
  const logger = createLogger(config);
  const local = await localCodex(async (_, n) => {
    if (n === 2) await options.hold;
    const call = calls[n - 1];
    if (call?.name === "codemode") return { item: {
      type: "custom_tool_call", name: "exec", namespace: "functions", input: call.arguments.code,
      id: "exec_" + n, call_id: "call_" + n,
    } };
    return call ?? String(calls.at(-1)?.arguments.text ?? "Done");
  });
  cleanups.push(local.close);
  const codex = new CodexRuntimeManager({
    config, db, repos, logger, commandRuntime: { ...workspaceRuntime(), ...local.runtime },
  });
  cleanups.push(() => codex.dispose());
  const api = new Api(config.BOT_TOKEN, {
    fetch: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } })),
  });
  const drafts: TurnDraft[] = [];
  const input: TurnInput = {
    config, db, repos, logger, user, thread, api, codex, chatId: user.tg_id,
    text: "Review private tool output", origin: "web", onDraft: draft => drafts.push(draft),
    t: (key, params) => {
      if (key === "thinking-final-tool-calls") return `Tool calls: ${params?.count}`;
      if (key === "thinking-final-tools") return "Tools:";
      return key;
    },
  };
  return { input, drafts, assistant: async () => {
    const assistant = (await repos.messages.listThread(thread.id)).find(message => message.role === "assistant");
    if (!assistant) throw new Error("Missing persisted assistant result");
    return assistant;
  } };
}

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Api, GrammyError } from "grammy";
import { localCodex } from "../helpers/localCodex.js";
import { audioFixture } from "../helpers/audio.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { loadTestConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { CodexRuntimeManager } from "../../src/codex/runtime.js";
import { SandboxStartupError } from "../../src/application/errors.js";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import { messageView } from "../../src/web/message-view.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";
import { deferred } from "../helpers/async.js";
import { asRecord } from "../../src/util/records.js";
import type { TurnDraft, TurnInput } from "../../src/ai/types.js";
import { TurnFinalizer } from "../../src/ai/turnFinalizer.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const openui = 'root = Stack([Text("Private response program")])';
const inspect = { name: "inspect_media", arguments: { path: "/sample.ogg" } };

describe("website tool activity through real Codex execution and response persistence", () => {
  it("explains a permanent workspace reconnect failure without leaking provider diagnostics", async () => {
    const h = await setup([], true);
    vi.spyOn(h.codex, "runtime").mockRejectedValueOnce(new SandboxStartupError("internal diagnostic"));
    const failure = vi.fn();
    await runTurn({ ...h.input, turnRunId: 123, onExecutionFailure: failure });
    expect(failure).toHaveBeenCalledWith("sandbox_startup_failed");
    const row = (await h.repos.messages.latest(h.thread.id))!;
    expect(row.text_plain).toBe("error-sandbox-startup\n\nTurn reference: #123");
    expect(h.local.requests).toHaveLength(0);
  });

  it.each([
    { action: { type: "search", query: "lake levels", queries: ["lake levels", "rainfall"] },
      expected: { query: "lake levels", queries: ["lake levels", "rainfall"] } },
    { action: { type: "search", query: "Read https://example.org/paper?X-Amz-Signature=private-signature",
        queries: ["https://example.org/paper?X-Amz-Signature=private-signature", "rainfall"] },
      expected: { query: "Read https://example.org/paper", queries: ["https://example.org/paper", "rainfall"] } },
    { action: { type: "open_page", url: "https://user:private-password@example.org/paper?X-Amz-Signature=private-signature#private-fragment" },
      expected: { action: "openPage", url: "https://example.org/paper" } },
    { action: { type: "find_in_page", url: "https://example.org/paper?X-Amz-Signature=private-signature", pattern: "level" },
      expected: { action: "findInPage", url: "https://example.org/paper", pattern: "level" } },
  ])("saves the completed native web search arguments for $action.type", async ({ action, expected }) => {
    const h = await setup([{ name: "web_search", arguments: action }], true);
    const drafts: TurnDraft[] = [];
    await runTurn({ ...h.input, onDraft: draft => { drafts.push(draft); } });
    const row = (await h.repos.messages.latest(h.thread.id))!;
    const calls = messageView(row, []).toolActivity?.calls;
    expect(calls).toHaveLength(1);
    expect(calls?.[0]).toMatchObject({ name: "web_search", status: "succeeded" });
    expect(JSON.parse(calls![0].args!.text)).toEqual(expected);
    const live = drafts.flatMap(draft => draft.toolActivity?.calls ?? []);
    expect(live[0]).toMatchObject({ status: "running", args: null });
    expect(live.at(-1)).toEqual(calls![0]);
    expect(JSON.stringify(drafts) + row.content_json).not.toMatch(/private-(signature|password|fragment)|X-Amz-Signature/);
  });

  it("stops inference for a browser handoff and resumes the same thread on confirmation", async () => {
    const tabId = crypto.randomUUID();
    const message = "Sign in through the browser and reply when done.";
    const h = await setup([{ name: "browser_request_user_action", arguments: { message, tab_id: tabId, purpose: "sign_in" } }], true, true);
    const browser = h.codex.browserRuntime!;
    const runtime = browser.forThread(h.user.tg_id, h.thread.id);
    const handoff = vi.fn(async () => ({ tabId, url: "https://login.example/auth", thumbnail: "cHJpdmF0ZQ==" }));
    vi.spyOn(browser, "forThread").mockReturnValue({ ...runtime, handoff });
    const confirmed = vi.fn();
    await runTurn({ ...h.input, origin: "web", onDeliveryConfirmed: confirmed });
    expect(handoff).toHaveBeenCalledOnce();
    expect(confirmed).toHaveBeenCalledOnce();
    expect(h.local.methods).toContain("turn/interrupt");
    expect(h.local.requests).toHaveLength(1);
    const row = (await h.repos.messages.latest(h.thread.id))!;
    expect(messageView(row, [])).toMatchObject({ text: message, browserOrigin: "https://login.example", browserSignIn: true, browserThumbnail: true });
    expect(JSON.stringify(messageView(row, []))).not.toContain("cHJpdmF0ZQ==");
    expect(h.telegramCalls.some(call => call.method === "sendPhoto")).toBe(false);
    expect(JSON.stringify(h.telegramCalls)).toContain(`https://chat.example/?thread=${h.thread.id}&browser=${row.id}`);
    await runTurn({ ...h.input, origin: "web", text: "Done", onDeliveryConfirmed: confirmed });
    expect(confirmed).toHaveBeenCalledTimes(2);
    expect(h.local.methods).toContain("thread/resume");
    const context = JSON.stringify(h.local.requests.at(-1)?.payload.input);
    expect(context).toContain("The last turn stopped to give the user control");
    expect(context).toContain("reopen the original read-only account page");
    expect(context).toContain("Never replay an authentication callback");
    expect(context).not.toContain("cHJpdmF0ZQ==");
    expect((await h.repos.messages.latest(h.thread.id))?.text_plain).toEqual("Done");
  });

  it.each(["message to edit not found", "message_to_edit_not_found", "Bad Request: message to edit not found"])(
    "replaces a rejected placeholder edit with a final send: %s", async description => {
      const h = await setup([{ name: "prepare_response", arguments: { text: "Recovered answer" } }], true);
      let edits = 0;
      h.input.api.config.use((previous, method, payload, signal) => {
        if (method === "editMessageText") {
          edits++;
          throw new GrammyError(description, { ok: false, error_code: 400, description }, method, payload);
        }
        return previous(method, payload, signal);
      });
      const confirmed = vi.fn();
      const unknown = vi.fn();
      await runTurn({ ...h.input, origin: "web", onDeliveryConfirmed: confirmed, onDeliveryUnknown: unknown });
      expect(edits).toBeGreaterThan(0);
      expect(h.sent).toEqual(["Recovered answer"]);
      expect(h.telegramCalls.at(-1)?.method).toBe("deleteMessage");
      expect(confirmed).toHaveBeenCalledOnce();
      expect(unknown).not.toHaveBeenCalled();
      expect(h.drafts).toEqual([]);
    },
  );

  it("does not send a duplicate answer after an ambiguous placeholder edit", async () => {
    const h = await setup([{ name: "prepare_response", arguments: { text: "Possibly delivered" } }], true);
    let edits = 0;
    h.input.api.config.use((previous, method, payload, signal) => {
      if (method === "editMessageText") { edits++; throw new Error("ECONNRESET"); }
      return previous(method, payload, signal);
    });
    const unknown = vi.fn();
    await runTurn({ ...h.input, origin: "web", onDeliveryUnknown: unknown });
    expect(edits).toBe(1);
    expect(h.sent).toEqual([]);
    expect(unknown).toHaveBeenCalledOnce();
    expect((await h.repos.messages.listThread(h.thread.id)).find(row => row.role === "assistant")?.text_plain).toBe("Possibly delivered");
  });

  it.each(["live", "expired"] as const)("recovers a lost delivery acknowledgement with a %s lease", async lease => {
    const answer = "Recovered answer";
    const h = await setup([{ name: "prepare_response", arguments: { text: answer } }], false);
    const runs = h.repos.turnRuns;
    const { turnRun, userMessage } = await runs.accept({
      userId: h.user.tg_id, threadId: h.thread.id, chatId: h.user.tg_id, messageThreadId: null,
      locale: "en", kind: "text", content: { text: h.input.text }, textPlain: h.input.text,
      sources: [{ updateId: 1, messageId: 1 }],
    });
    const ownerId = "test-owner";
    const deadline = Date.now() + 60_000;
    await runs.claimRunning(turnRun.id, ownerId, deadline);
    const controller = new AbortController();
    const write = runs.markAwaitingDelivery.bind(runs);
    const register = vi.spyOn(runs, "markAwaitingDelivery").mockImplementationOnce(async (...args) => {
      await write(...args);
      throw new Error("connection lost after commit");
    }).mockImplementationOnce(async (...args) => {
      const registered = await write(...args);
      if (lease === "expired") {
        await runs.interruptStaleRunning({ now: deadline });
        controller.abort(new Error("owner lease expired during registration"));
      }
      return registered;
    });
    const finalizer = new TurnFinalizer({ repos: h.repos, logger: h.input.logger, turnRunId: turnRun.id, threadId: h.thread.id, ownerId });
    await runTurn({ ...h.input, signal: controller.signal, turnRunId: turnRun.id, userMessageId: userMessage.id,
      onDeliveryStarting: () => finalizer.beginDelivery(),
      onAwaitingDelivery: result => finalizer.awaitingDelivery(result),
      onDeliveryConfirmed: result => finalizer.confirmDelivery(result.assistantMessageId),
    });
    expect(h.sent.filter(text => text === answer)).toEqual(lease === "live" ? [answer] : []);
    expect(register).toHaveBeenCalledTimes(2);
    expect(register.mock.calls[1]).toEqual(register.mock.calls[0]);
    expect(await runs.get(turnRun.id)).toMatchObject(lease === "live"
      ? { status: "succeeded", delivery_status: "delivered" } : { status: "interrupted" });
  });

  it("shows stopped when durable cancellation wins before delivery, even without an aborted local signal", async () => {
    const h = await setup([{ name: "prepare_response", arguments: { text: "Must not deliver" } }], true);
    vi.spyOn(h.repos.turnRuns, "markAwaitingDelivery").mockResolvedValue(false);
    const finalizer = new TurnFinalizer({ repos: h.repos, logger: h.input.logger, turnRunId: 1, threadId: h.thread.id });
    await runTurn({ ...h.input, origin: "web", signal: new AbortController().signal,
      onDeliveryStarting: () => finalizer.beginDelivery(), onAwaitingDelivery: result => finalizer.awaitingDelivery(result),
      onExecutionFailure: async () => finalizer.recordExecutionFailure() });
    expect(finalizer.cancelRequested).toBe(true);
    expect(finalizer.executionFailed).toBe(false);
    expect(h.telegramCalls.map(call => call.method)).toEqual(["sendMessage", "editMessageText"]);
    expect(h.telegramCalls[1]?.payload.text).toBe("🛑 Stopped.");
    expect(h.sent).toEqual([]);
  });

  it.each([false, true])("streams detailed web tools while Telegram uses one static placeholder (stream=%s)", async streaming => {
    const h = await setup([
      inspect,
      { name: "prepare_response", arguments: { text: "Report ready", openui } },
    ], streaming);
    const started = deferred<void>();
    const release = deferred<void>();
    const execute = h.commandRuntime.readWorkspaceFile.getMockImplementation();
    if (!execute) throw new Error("Missing workspace implementation");
    h.commandRuntime.readWorkspaceFile.mockImplementation(async request => { started.resolve(); await release.promise; return execute(request); });
    const drafts: TurnDraft[] = [];
    const running = runTurn({ ...h.input, origin: "web", onDraft: value => drafts.push(value) });
    try {
      await started.promise;
      const draft = drafts.at(-1);
      expect(draft?.toolActivity?.calls[0]).toMatchObject({ name: "inspect_media", status: "running" });
      expect(JSON.parse(draft?.toolActivity?.calls[0]?.args?.text ?? "null")).toMatchObject(inspect.arguments);
      if (!streaming) expect(draft).toMatchObject({ text: "", thinking: "" });
      expect(h.telegramCalls.map(call => call.method)).toEqual(["sendMessage"]);
      expect(h.telegramCalls[0]?.payload.text).toBe("thinking-placeholder");
    } finally { release.resolve(); await running; }
    expect(h.drafts).toEqual([]);
    expect(h.telegramCalls.map(call => call.method)).toEqual(["sendMessage", "editMessageText"]);
    expect(h.telegramCalls[1]?.payload).toMatchObject({ message_id: 1, rich_message: { markdown: "Report ready\n\n🧩 Interactive visualization available on the website." } });
    const completed = drafts.at(-1)?.toolActivity?.calls[0];
    expect(completed?.status).toBe("succeeded");
    expect(completed?.result?.text).toContain("audio/ogg");
    expect(JSON.stringify(drafts)).not.toMatch(/super-private-key|unit-provider-credential|Private response program/);
    const assistant = (await h.repos.messages.listThread(h.thread.id)).find(row => row.role === "assistant");
    expect(assistant?.tg_message_id).toBe(1);
    expect(assistant && messageView(assistant, []).toolActivity?.calls[0]?.result).toEqual(completed?.result);
  });

  it("replaces a web thinking placeholder with stopped when cancelled", async () => {
    const h = await setup([inspect], true);
    const started = deferred<void>();
    h.commandRuntime.readWorkspaceFile.mockImplementation(async request => {
      started.resolve();
      await new Promise<void>((_, reject) => request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true }));
      throw new Error("Unexpected completion");
    });
    const controller = new AbortController();
    const running = runTurn({ ...h.input, origin: "web", signal: controller.signal });
    await started.promise;
    controller.abort(new Error("Turn cancelled by user."));
    await running;
    expect(h.telegramCalls.map(call => call.method)).toEqual(["sendMessage", "editMessageText"]);
    expect(h.telegramCalls[1]?.payload).toMatchObject({ message_id: 1, text: "🛑 Stopped." });
    expect(h.drafts).toEqual([]);
  });
  it.each([false, true])("preserves precise text and provider privacy in a scoped tool result (stream=%s)", async streaming => {
    const h = await setup([{ name: "load_message", arguments: { message_id: 1 } }], streaming);
    const text = "0.000000123456789 9007199254740993 unit-provider-credential";
    await h.repos.messages.insert({ threadId: h.thread.id, role: "user", textPlain: text, content: { text } });
    const drafts: TurnDraft[] = [];
    await runTurn({ ...h.input, origin: "web", onDraft: value => drafts.push(value) });
    const messages = await h.repos.messages.listThread(h.thread.id);
    const reply = messageView(messages.at(-1)!, []);
    expect(reply.toolActivity?.calls[0]).toMatchObject({ name: "load_message", status: "succeeded" });
    expect(reply.toolActivity?.calls[0].result?.text).toContain("0.000000123456789 9007199254740993");
    expect(JSON.stringify({ drafts, reply, sent: h.telegramCalls })).not.toContain("unit-provider-credential");
    expect(h.telegramCalls.map(call => call.method)).toEqual(["sendMessage", "editMessageText"]);
  });

  it("keeps failed tool details while Codex recovers with a normal answer", async () => {
    const h = await setup([{ name: "load_message", arguments: { message_id: 1234 } }], true);
    await runTurn({ ...h.input, origin: "web" });
    const reply = messageView((await h.repos.messages.latest(h.thread.id))!, []);
    expect(reply.text).toBe("Done");
    expect(reply.toolActivity?.calls[0]).toMatchObject({ name: "load_message", status: "error" });
  });

  it("withholds memo contents from both drafts and persisted activity", async () => {
    const h = await setup([{ name: "memo", arguments: { args: ["note", "sensitive-note-content"] } }], true);
    const drafts: TurnDraft[] = [];
    await runTurn({ ...h.input, origin: "web", onDraft: value => drafts.push(value) });
    const reply = messageView((await h.repos.messages.latest(h.thread.id))!, []);
    expect(reply.toolActivity?.calls[0]).toMatchObject({ name: "memo", status: "succeeded", args: null, result: null });
    expect(JSON.stringify({ drafts, reply, sent: h.telegramCalls })).not.toContain("sensitive-note-content");
  });

  it("persists a cancelled tool with its arguments without adding a Telegram reply", async () => {
    const h = await setup([inspect], false);
    const started = deferred<void>();
    h.commandRuntime.readWorkspaceFile.mockImplementation(async request => {
      started.resolve();
      await new Promise<void>((_, reject) => request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true }));
      throw new Error("Unexpected completion");
    });
    const controller = new AbortController();
    const running = runTurn({ ...h.input, signal: controller.signal });
    await started.promise;
    const sentBeforeCancel = h.sent.length;
    controller.abort(new Error("Turn cancelled by user."));
    await running;
    const assistant = (await h.repos.messages.listThread(h.thread.id)).find(row => row.role === "assistant");
    if (!assistant) throw new Error("Cancelled execution has no persisted activity");
    const activity = messageView(assistant, []).toolActivity;
    expect(activity?.calls).toHaveLength(1);
    expect(activity?.calls[0]).toMatchObject({ name: "inspect_media", status: "cancelled" });
    expect(JSON.parse(activity?.calls[0]?.args?.text ?? "null")).toMatchObject(inspect.arguments);
    expect(assistant.text_plain).toBe("");
    expect(h.sent).toHaveLength(sentBeforeCancel);
  });
});

async function setup(calls: Array<{ name: string; arguments: Record<string, unknown> }>, streaming: boolean, browserEnabled = false) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-tool-activity-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const config = loadTestConfig({ CODEX_AUTH_DIR: directory, CODEX_AUTH_FILE: path.join(directory, "no-auth.json"),
    BROWSER_USE_API_KEY: browserEnabled ? "fake-browser" : undefined, WEB_ENABLED: browserEnabled,
    WEB_PUBLIC_URL: browserEnabled ? "https://chat.example" : undefined, OPENROUTER_API_KEY: "unit-provider-credential", LOG_LEVEL: "error" });
  const db = createDatabase(config);
  await db.initialize();
  cleanups.push(() => db.destroy());
  const repos = createRepos(db.db, db.search);
  const storedUser = await repos.users.ensure({ tgId: 91827, firstName: "Test", lang: "en" });
  const user = { ...storedUser, stream_mode: streaming ? 1 : 0 };
  const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Tool activity", origin: "web" });
  const commandRuntime = workspaceRuntime();
  commandRuntime.put("/sample.ogg", audioFixture());
  const logger = createLogger(config);
  const local = await localCodex((_, n) => {
    const call = calls[n - 1];
    if (call?.name === "web_search") return { item: { type: "web_search_call", id: "ws_" + n, action: call.arguments } };
    if (call?.name === "browser_request_user_action") return { item: {
      type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_" + n, call_id: "call_" + n,
      input: "text(await tools.browser_use__browser_request_user_action(" + JSON.stringify(call.arguments) + "))",
    } };
    if (call?.name === "inspect_media") return { item: {
      type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_" + n, call_id: "call_" + n,
      input: "audio(await tools.audio__inspect_media(" + JSON.stringify(call.arguments) + "))",
    } };
    return call ?? String(calls.at(-1)?.arguments.text ?? "Done");
  });
  cleanups.push(local.close);
  const codex = new CodexRuntimeManager({ config, db, repos, logger, commandRuntime: { ...commandRuntime, ...local.runtime } });
  cleanups.push(() => codex.dispose());
  const sent: string[] = [];
  const drafts: string[] = [];
  const telegramCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  const api = new Api(config.BOT_TOKEN, { fetch: async () => new Response(JSON.stringify({ ok: true, result: { message_id: sent.length + 1 } })) });
  api.config.use(async (previous, method, payload, signal) => {
    telegramCalls.push({ method: String(method), payload: { ...payload } });
    const rich = asRecord(asRecord(payload)?.rich_message);
    const text = typeof rich?.markdown === "string" ? rich.markdown : "";
    if (String(method) === "sendRichMessage") sent.push(text);
    if (String(method) === "sendRichMessageDraft") drafts.push(text);
    return previous(method, payload, signal);
  });
  const t: TurnInput["t"] = (key, params) => {
    switch (key) {
      case "thinking-final-tool-calls": return `Tool calls: ${params?.count}`;
      case "thinking-final-tools": return "Tools:";
      case "thinking-summary-final": return `Thought for ${params?.time}`;
      default: return key;
    }
  };
  const input: TurnInput = { config, db, repos, logger, user, thread, api, codex, chatId: user.tg_id, text: "Generate a precise report", t };
  return { input, codex, repos, user, thread, sent, drafts, telegramCalls, commandRuntime, local };
}

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { AssistantMessage, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { closeOpenAICodexWebSocketSessions, streamSimple as streamCodex } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { streamSimple as streamOpenRouter } from "@earendil-works/pi-ai/api/openai-completions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { createLogger } from "../../src/logger.js";
import { PiRuntimeManager } from "../../src/pi/runtime.js";
import { InferenceUsageCollector } from "../../src/pi/usage.js";
import { cacheCodexInstructions, codexPromptPrefix } from "../../src/pi/codexCache.js";
import { assertEmptyBenchmarkMemory, resetBenchmarkConversation } from "../../scripts/benchmarkState.js";
import { DatabaseMemoryStore } from "../../src/memory/optmem/databaseStore.js";
import { sha256Hex } from "../../src/files/hash.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface WireRequest {
  id: string | null;
  key?: string;
  instructions?: string;
  tools: unknown[];
  messages: unknown[];
}

type FirstTool = "wake" | "discover" | undefined;
type Call = { name: string; arguments: string };

function responseEvents(codex: boolean, cycle: number, firstTool: FirstTool, input = 2048, calls?: Call[]) {
  const call = firstTool === "wake" ? { name: "memo", arguments: JSON.stringify({ args: ["wake"] }) }
    : firstTool === "discover" ? { name: "tool_search", arguments: JSON.stringify({ query: "search_in_file", limit: 1 }) }
    : { name: "finish_response", arguments: JSON.stringify({ text: `unique-answer-${cycle}` }) };
  const id = `call_${cycle}`;
  const output = (calls ?? [call]).map((tool, i) => ({
    type: "function_call", id: `fc_${cycle}_${i}`, call_id: i ? `${id}_${i}` : id, ...tool,
  }));
  // Simulate both a reported miss and a hit through the SDK's actual stream parser.
  const cached = cycle === 1 ? 0 : 1024;
  return codex ? [
    ...output.flatMap((item, output_index) => [
      { type: "response.output_item.added", item, output_index },
      { type: "response.output_item.done", item, output_index },
    ]),
    { type: "response.completed", response: { id, status: "completed", output,
      usage: { input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: 12, total_tokens: input + 12 } } },
  ] : [
    { id, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant",
      tool_calls: [{ index: 0, id, type: "function", function: call }] }, finish_reason: "tool_calls" }] },
    { id, object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 2048,
      prompt_tokens_details: { cached_tokens: cached, cache_write_tokens: 128 }, completion_tokens: 12, total_tokens: 2060 } },
  ];
}

async function setup(codex: boolean, origin: "web" | "telegram", memory: boolean, options: {
  firstTool?: FirstTool; websocket?: boolean; inputTokens?: number; workspace?: ReturnType<typeof workspaceRuntime>;
} = {}) {
  const firstTool = options.firstTool;
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-prompt-cache-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const config = loadTestConfig({ PI_CODING_AGENT_DIR: directory, CODEX_AUTH_FILE: path.join(directory, "missing.json") });
  const db = createDatabase(config);
  await db.initialize();
  cleanups.push(() => db.destroy());
  const repos = createRepos(db.db, db.search);
  const { tg_id } = await repos.users.ensure({ tgId: 15602, firstName: "Cache", lang: "en" });
  await repos.users.setMemoryEnabled(tg_id, memory);
  const user = (await repos.users.get(tg_id))!;
  const createThread = (title: string) => repos.threads.create({ userId: tg_id, topicId: null, title, origin });
  const thread = await createThread("Initial title");
  const requests: WireRequest[] = [];
  const fetch: NonNullable<SimpleStreamOptions["fetch"]> = Object.assign(async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const body = JSON.parse((request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString());
    const isCodex = Array.isArray(body.input);
    // Codex can declare tools inline in the transcript, including additions
    // after tool_search. OpenRouter also has a top-level tools array.
    const tools = [...(body.tools ?? []), ...(body.input ?? []).flatMap((item: { tools?: unknown[] }) => item.tools ?? [])];
    requests.push({ id: request.headers.get(isCodex ? "session-id" : "x-session-id"), key: body.prompt_cache_key,
      instructions: body.instructions, tools, messages: body.input ?? body.messages });
    if (requests.length > 6) throw new Error("Unexpected extra model cycle");
    const events = responseEvents(isCodex, requests.length, requests.length === 1 ? firstTool : undefined, options.inputTokens);
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + (isCodex ? "" : "data: [DONE]\n\n"),
      { headers: { "content-type": "text/event-stream" } });
  }, { preconnect: vi.fn() });
  const open = async () => {
    const pi = new PiRuntimeManager({ config, db, repos, commandRuntime: options.workspace, logger: createLogger(config), providerStreams: {
      codex: (model, context, stream) => streamCodex(model, context, {
        // A per-test environment keeps Bun's SDK from reusing a previous mock
        // WebSocket constructor and ignores any developer proxy settings.
        ...stream, env: {}, transport: options.websocket ? stream?.transport : "sse", fetch,
      }),
      openRouter: (model, context, options) => streamOpenRouter(model, context, { ...options, fetch }),
    } });
    cleanups.push(() => pi.dispose());
    await pi.initialize();
    if (codex) {
      const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fake" } })).toString("base64url")}.signature`;
      await pi.modelRuntime.setRuntimeApiKey("openai-codex", token);
      vi.spyOn(pi.modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
      vi.spyOn(pi.modelRegistry, "getApiKeyAndHeaders").mockResolvedValue({ ok: true, apiKey: token, headers: {} });
    }
    return pi;
  };
  const prompt = async (pi: PiRuntimeManager, text: string, target = thread, client = target.origin) => {
    const { session, bridge } = await pi.runtime(target, user, client);
    if (options.workspace) session.setActiveToolsByName([...session.getActiveToolNames(), "render_office_preview", "validate_office_file"]);
    expect(session.settingsManager.getRetrySettings().enabled).toBe(false);
    await bridge.beginTurn({ api: {} as never, chatId: tg_id, resolveFile: async () => { throw new Error("Unexpected file"); } });
    try { await session.prompt(text, { expandPromptTemplates: false, source: "extension" }); }
    finally { await bridge.endTurn(); }
    return session.sessionId;
  };
  return { open, prompt, createThread, requests, repos, thread, user, db };
}

function mockCodexSocket(options: { firstTool?: FirstTool; expireFrame?: number; calls?: Call[][] } = {}) {
  const frames: Array<{ session: string | null; prompt_cache_key: string; previous_response_id?: string; input: unknown[] }> = [];
  vi.stubGlobal("WebSocket", class extends EventTarget {
    readyState = 1;
    readonly session: string | null;
    constructor(_url: string, init: { headers: HeadersInit }) {
      super();
      this.session = new Headers(init.headers).get("session-id");
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }
    send(raw: string) {
      frames.push({ session: this.session, ...JSON.parse(raw) });
      const events = frames.length === options.expireFrame
        ? [{ type: "error", code: "previous_response_not_found", message: "Expired continuation" }]
        : responseEvents(true, frames.length, frames.length === 1 ? options.firstTool : undefined, 10_000, options.calls?.[frames.length - 1]);
      setImmediate(() => {
        for (const event of events) this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
      });
    }
    close() { this.readyState = 3; }
  });
  cleanups.push(async () => {
    for (const id of new Set(frames.map(frame => frame.prompt_cache_key))) closeOpenAICodexWebSocketSessions(id);
    vi.unstubAllGlobals();
  });
  return frames;
}

it("resends the full context once if a Codex WebSocket continuation has expired", async () => {
  const frames = mockCodexSocket({ expireFrame: 2 });
  const { open, prompt, requests } = await setup(true, "telegram", false, { websocket: true });
  const pi = await open();
  const id = await prompt(pi, "Start here");
  const collector = new InferenceUsageCollector();
  await collector.run(() => prompt(pi, "After expiry"));
  expect(collector.usage().calls).toHaveLength(1);
  await prompt(pi, "After recovery");
  expect(requests).toHaveLength(0);
  expect(frames.map(frame => frame.previous_response_id)).toEqual([undefined, "call_1", undefined, "call_3"]);
  expect(frames.every(frame => frame.prompt_cache_key === id)).toBe(true);
  const replay = JSON.stringify(frames[2]!.input);
  expect(replay).toContain("Start here");
  expect(replay).toContain("After expiry");
  expect(replay.split("unique-answer-1")).toHaveLength(2);
});

it("adds newly discovered tools to a Codex continuation without resending the old prompt", async () => {
  const frames = mockCodexSocket({ firstTool: "discover" });
  const { open, prompt, requests } = await setup(true, "web", false, { websocket: true });
  const pi = await open();
  const collector = new InferenceUsageCollector();
  await collector.run(async () => {
    await prompt(pi, "Find text in a file");
    await prompt(pi, "Use the same file");
  });
  const calls = collector.usage().calls!;
  expect(calls[1]?.codexCache?.matched).toBeGreaterThan(1_024);
  expect(calls[1]?.codexCache?.eligible).toBeLessThan(calls[0]?.codexCache?.eligible ?? 0);
  expect(calls[2]?.codexCache?.matched).toBe(calls[1]?.codexCache?.eligible);
  expect(requests).toHaveLength(0);
  expect(frames.map(frame => frame.previous_response_id)).toEqual([undefined, "call_1", "call_2"]);
  expect(frames[0]!.input[0]).toMatchObject({ role: "developer",
    content: [{ type: "input_text", text: expect.stringContaining("You are a personal assistant") }] });
  expect(frames[1]!.input).toContainEqual(expect.objectContaining({
    type: "additional_tools", tools: [expect.objectContaining({ name: "search_in_file" })],
  }));
  expect(JSON.stringify(frames[1])).not.toMatch(/Find text in a file|You are a personal assistant/);
  expect(JSON.stringify(frames[2])).not.toContain("additional_tools");
});

it("reviews an Office deck in batches without retransmitting the earlier images", async () => {
  const workspace = workspaceRuntime(28);
  const bytes = Buffer.from("deck for cache test");
  const path = "/deck.pptx";
  workspace.put(path, bytes);
  const pages = Array.from({ length: 28 }, (_, i) => i + 1);
  const preview = (start: number) => ({ name: "render_office_preview", arguments: JSON.stringify({ path, pages: pages.slice(start, start + 4) }) });
  const review = (batch: number[]) => ({ name: "validate_office_file", arguments: JSON.stringify({
    path, source_sha256: sha256Hex(bytes), visual_reviews: batch.map(page => ({ page, status: "passed", issues: [] })),
  }) });
  const frames = mockCodexSocket({ calls: [
    [review([])],
    ...Array.from({ length: 6 }, (_, i) => [preview(i * 4)]),
    [review(pages.slice(0, 24)), preview(24)],
    [review(pages.slice(24))],
  ] });
  const { open, prompt, requests, thread, user } = await setup(true, "web", false, { websocket: true, workspace });
  const pi = await open();
  await prompt(pi, "Review all pages of the deck");
  const { session } = await pi.runtime(thread, user);
  const errors = session.messages.filter(message => message.role === "toolResult" && message.isError);
  expect(errors).toEqual([]);
  expect(requests).toHaveLength(0);
  expect(frames).toHaveLength(10);
  expect(frames.flatMap((frame, i) => frame.previous_response_id ? [] : [i])).toEqual([0, 8]);
  expect(frames.map(frame => JSON.stringify(frame.input).match(/"type":"input_image"/g)?.length ?? 0))
    .toEqual([0, 0, 4, 4, 4, 4, 4, 4, 4, 0]);
  expect(JSON.stringify(frames[7]!.input)).toContain("review_due");
  expect(JSON.stringify(frames[8]!.input)).not.toContain("review_due");
  const entries = session.sessionManager.getEntries();
  const reports = entries.flatMap(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "validate_office_file" ? [e.message.details] : []);
  expect(reports).toMatchObject([
    { approved: false }, { approved: false, visual_review: { passed_pages: 24 } },
    { approved: true, visual_review: { passed_pages: 28, rendered_pages: pages } },
  ]);
  expect(entries.filter(entry => entry.type === "context_edit")).toHaveLength(7);
});

it("blocks reviews submitted before the model receives its preview and reuses a later passing review", async () => {
  const workspace = workspaceRuntime(1);
  const bytes = Buffer.from("single page deck");
  const path = "/deck.pptx";
  workspace.put(path, bytes);
  const preview = { name: "render_office_preview", arguments: JSON.stringify({ path, page: 1 }) };
  const review = { name: "validate_office_file", arguments: JSON.stringify({
    path, source_sha256: sha256Hex(bytes), visual_reviews: [{ page: 1, status: "passed", issues: [] }],
  }) };
  const frames = mockCodexSocket({ calls: [[preview, review], [review], [preview]] });
  const { open, prompt } = await setup(true, "web", false, { websocket: true, workspace });
  await prompt(await open(), "Check the first page");
  expect(frames).toHaveLength(4);
  expect(JSON.stringify(frames[1]!.input)).toContain("Inspect the returned image");
  expect(JSON.stringify(frames[1]!.input)).toContain("input_image");
  expect(JSON.stringify(frames[2]!.input)).toContain("approved");
  expect(JSON.stringify(frames[3]!.input)).toContain("previously_passed_pages");
  expect(JSON.stringify(frames[3]!.input)).not.toContain("input_image");
  expect(frames.slice(1).every(frame => frame.previous_response_id)).toBe(true);
});

it("uses Codex WebSocket continuation only for an exact prefix on the same connection and thread", async () => {
  const frames = mockCodexSocket({ firstTool: "wake" });
  const { open, prompt, repos, user, db, requests, createThread } = await setup(true, "telegram", true, { websocket: true });
  const store = new DatabaseMemoryStore(db.db, user.tg_id);
  await store.initialize();
  await store.append([["2026-01-01", "Prefer concise replies"]]);
  const pi = await open();
  const collector = new InferenceUsageCollector();
  const id = await collector.run(async () => {
    const session = await prompt(pi, "First request");
    await prompt(pi, "Second request");
    return session;
  });
  const calls = collector.usage().calls!;
  expect(calls[0]?.codexCache?.matched).toBe(0);
  // The shortened frames omit the prefix, but both the tool call and the
  // next turn saw it before the SDK selected a WebSocket continuation.
  expect(calls[1]?.codexCache?.matched).toBeGreaterThan(1_024);
  expect(calls[2]?.codexCache?.matched).toBeGreaterThan(1_024);
  expect(requests).toHaveLength(0);
  expect(frames.map(frame => frame.previous_response_id)).toEqual([undefined, "call_1", "call_2"]);
  expect(JSON.stringify(frames[1]!.input)).toContain("Prefer concise replies");
  const delta = JSON.stringify(frames[2]!.input);
  expect(delta).toContain("Second request");
  expect(delta).not.toContain("First request");
  expect(delta).not.toContain("unique-answer-2");
  await repos.users.setMemoryEnabled(user.tg_id, false);
  await prompt(pi, "Modified permissions");
  expect(frames[3]!.previous_response_id).toBeUndefined();
  expect(JSON.stringify(frames[3]!.input)).not.toContain("Read your permanent memory before other tools");
  expect(JSON.stringify(frames[3]!.input)).not.toContain("Your memory is OptMem");
  expect(JSON.stringify(frames[3]!.input)).toContain("Permanent memory is disabled");
  for (const item of frames[3]!.input as { tools?: { name: string }[] }[]) {
    expect(item.tools?.some(tool => tool.name === "memo")).toBeFalsy();
  }
  closeOpenAICodexWebSocketSessions(id);
  await prompt(pi, "Reconnect");
  expect(frames[4]!.previous_response_id).toBeUndefined();
  expect(JSON.stringify(frames[4]!.input)).toContain("First request");
  expect(frames.every(frame => frame.session === id && frame.prompt_cache_key === id)).toBe(true);
  const other = await prompt(pi, "Separate request", await createThread("Other chat"));
  expect(other).not.toBe(id);
  expect(frames[5]!.session).toBe(other);
  expect(frames[5]!.previous_response_id).toBeUndefined();
  expect(JSON.stringify(frames[5]!.input)).not.toContain("First request");
});

it("moves only cacheable GPT-6.2+ session instructions into the leading developer message", () => {
  const first = { role: "user", content: "Hello" };
  const payload = { model: "gpt-6.2-sol", instructions: "Standing guidance", input: [first], prompt_cache_key: "session" };
  const request = cacheCodexInstructions(payload);
  expect(request).toMatchObject({ input: [
    { role: "developer", content: [{ type: "input_text", text: payload.instructions }] }, first,
  ] });
  expect(JSON.stringify(request).match(/Standing guidance/g)).toHaveLength(1);
  expect(payload.input).toEqual([first]);
  for (const other of [{ ...payload, model: "gpt-6.1-sol" }, { ...payload, model: "other" },
    { ...payload, prompt_cache_key: undefined }, { ...payload, instructions: undefined }]) {
    expect(cacheCodexInstructions(other)).toBe(other);
  }
});

it("expires matching prefixes after 30 minutes, refreshes on reuse and excludes trailing instructions", () => {
  const minute = 60_000;
  const request = { model: "gpt-6.3-astra", prompt_cache_key: "first", instructions: "test".repeat(200),
    input: [{ role: "user", content: "Hello" }] };
  const response = (tokens: number) => ({ role: "assistant", usage: { input: tokens, cacheRead: 0, cacheWrite: 0 } }) as AssistantMessage;
  const first = response(5_000);
  expect(codexPromptPrefix(request, { messages: [] }, 0)!(first)).toEqual({ eligible: 4_800, matched: 0 });
  const next = { ...request, input: [...request.input, { type: "function_call_output", output: "tool" }] };
  const second = response(5_500);
  expect(codexPromptPrefix(next, { messages: [first] }, 29 * minute)!(second)).toEqual({ eligible: 5_300, matched: 4_800 });
  expect(codexPromptPrefix(next, { messages: [second] }, 45 * minute)!(response(5_500)).matched).toBe(5_300);
  expect(codexPromptPrefix(next, { messages: [first] }, 30 * minute)!(response(5_500)).matched).toBe(0);
  expect(codexPromptPrefix({ ...next, instructions: "changed" }, { messages: [first] }, minute)!(response(5_500)))
    .toEqual({ eligible: 5_498, matched: 4_800 });
  const earlier = { ...request, model: "gpt-6.1-sol" };
  const original = response(5_000);
  expect(codexPromptPrefix(earlier, { messages: [] }, 0)!(original).eligible).toBe(5_000);
  expect(codexPromptPrefix({ ...earlier, instructions: "changed" }, { messages: [original] }, minute)!(response(5_500)).matched).toBe(0);
  for (const changed of [{ ...next, prompt_cache_key: "fork" }, { ...next, model: "gpt-6.2-sol" },
    { ...next, input: [{ role: "user", content: "Edited" }] }, { ...next, tools: [{ name: "new" }] }]) {
    expect(codexPromptPrefix(changed, { messages: [first] }, minute)!(response(5_500)).matched).toBe(0);
  }
  expect(codexPromptPrefix(request, { messages: [] }, 0)!(response(1_223)).eligible).toBe(0);
  expect(codexPromptPrefix(request, { messages: [] }, 0)!(response(1_224)).eligible).toBe(1_024);
});

it("checks the full Codex prompt across turns and keeps only prefix counts in usage", async () => {
  const { open, prompt, repos, user } = await setup(true, "telegram", false, { inputTokens: 10_000 });
  const collector = new InferenceUsageCollector();
  await collector.run(async () => {
    const pi = await open();
    await prompt(pi, "Private input");
    await prompt(pi, "Reusing the prompt");
    await pi.dispose();
    const resumed = await open();
    await prompt(resumed, "After restart");
    await repos.users.setMemoryEnabled(user.tg_id, true);
    await prompt(resumed, "After instructions change");
  });
  const calls = collector.usage().calls!;
  expect(calls[0]?.codexCache?.matched).toBe(0);
  expect(calls[1]?.codexCache?.matched).toBeGreaterThan(0);
  expect(calls[2]?.codexCache?.matched).toBeGreaterThan(0);
  expect(calls[3]?.codexCache?.matched).toBe(0);
  expect(JSON.stringify(calls)).not.toMatch(/Private input|digest|codexPrefix/);
});

it("preserves session affinity and the original Codex prefix across OpenRouter fallback and recovery", async () => {
  const { open, prompt, requests } = await setup(true, "telegram", false);
  const pi = await open();
  const id = await prompt(pi, "Start on Codex");
  const attempt = pi.providerRouter.circuit.acquire();
  if (!attempt.allowed) throw new Error("Expected an available Codex circuit");
  attempt.recordFailure();
  expect(await prompt(pi, "Continue on OpenRouter")).toBe(id);
  pi.providerRouter.circuit.reset();
  expect(await prompt(pi, "Return to Codex")).toBe(id);
  expect(requests.map(request => request.id)).toEqual([id, id, id]);
  expect(requests.map(request => request.key)).toEqual([id, undefined, id]);
  const first = requests[0]!, last = requests[2]!;
  expect(last.instructions).toBe(first.instructions);
  expect(JSON.stringify(last.tools)).toBe(JSON.stringify(first.tools));
  expect(JSON.stringify(last.messages.slice(0, first.messages.length))).toBe(JSON.stringify(first.messages));
  const history = JSON.stringify(last.messages);
  expect(history.split("unique-answer-1")).toHaveLength(2);
  expect(history.split("unique-answer-2")).toHaveLength(2);
});

it("refuses to reset a persistent database or a thread owned by another user", async () => {
  const { db, repos, thread, user } = await setup(true, "telegram", false);
  await repos.messages.insert({ threadId: thread.id, role: "user", content: {}, textPlain: "Keep this" });
  await expect(resetBenchmarkConversation(db, repos, thread.id, user.tg_id + 1)).rejects.toThrow("owner mismatch");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-benchmark-guard-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const persistent = createDatabase({ DB_URL: `sqlite:${path.join(directory, "test.db")}` });
  cleanups.push(() => persistent.destroy());
  await persistent.initialize();
  const stored = createRepos(persistent.db, persistent.search);
  await expect(resetBenchmarkConversation(persistent, stored, thread.id, user.tg_id)).rejects.toThrow("in-memory");
  expect(await repos.messages.listThread(thread.id)).toHaveLength(1);
});

it("starts the warm benchmark with fresh history, memory and affinity but keeps its workspace", async () => {
  const { db, repos, thread, user, open, prompt, requests } = await setup(true, "telegram", true);
  const cold = await open();
  const coldId = await prompt(cold, "cold-only marker");
  await cold.dispose();
  const store = new DatabaseMemoryStore(db.db, user.tg_id);
  await store.open();
  await store.append([["2026-01-01", "cold-only memory"]]);
  await expect(assertEmptyBenchmarkMemory(db, user.tg_id)).rejects.toThrow("not empty");
  const scope = { userId: user.tg_id, threadId: thread.id, deploymentId: "test" };
  await repos.modalWorkspaces.reserveVolume(scope.deploymentId, scope.userId, "test");
  const workspace = await repos.modalWorkspaces.reserve(scope);
  await repos.messages.insert({ threadId: thread.id, role: "assistant", content: {}, textPlain: "cold-only answer" });
  await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, type: "txt", name: "cold-only.txt",
    size: 1, contentMd: "x", isInline: true });
  await resetBenchmarkConversation(db, repos, thread.id, user.tg_id);
  expect(await repos.messages.listThread(thread.id)).toEqual([]);
  expect(await repos.files.listForThreads([thread.id])).toEqual([]);
  expect(await repos.modalWorkspaces.get(scope)).toEqual(workspace);
  const warmId = await prompt(await open(), "warm question");
  expect(warmId).not.toBe(coldId);
  expect(requests.at(-1)?.key).toBe(warmId);
  expect(JSON.stringify(requests.at(-1))).not.toContain("cold-only");
  await assertEmptyBenchmarkMemory(db, user.tg_id);
});

describe.each(["Codex", "OpenRouter"])("%s prompt caching", provider => {
  it.each(["telegram", "web"] as const)("uses the current client in a shared %s thread across switches and restarts", async origin => {
    const { open, prompt, requests, thread, repos, user } = await setup(provider === "Codex", origin, false);
    const pi = await open();
    const other = origin === "web" ? "telegram" : "web";
    const id = await prompt(pi, "initial shared request", thread, origin);
    const first = await pi.runtime(thread, user, origin);
    expect(await prompt(pi, "switched client", thread, other)).toBe(id);
    expect((await pi.runtime(thread, user, other)).session).toBe(first.session);
    expect(await prompt(pi, "back to first client", thread, origin)).toBe(id);
    await pi.dispose();
    expect(await prompt(await open(), "after restart", thread, other)).toBe(id);
    expect(requests).toHaveLength(4);
    for (const [i, client] of [origin, other, origin, other].entries()) {
      const request = requests[i]!;
      expect(JSON.stringify(request.tools).includes("openui_language")).toBe(client === "web");
      expect(JSON.stringify(request).includes("Proactively compose useful OpenUI")).toBe(client === "web");
      expect(JSON.stringify(request).includes("Telegram cannot display it inline")).toBe(client === "telegram");
      expect(JSON.stringify(request.messages).match(/initial shared request/g)).toHaveLength(1);
    }
    expect((await repos.threads.get(thread.id))?.origin).toBe(origin);
    expect(requests[0]!.tools).toEqual(requests[2]!.tools);
    expect(requests[1]!.tools).toEqual(requests[3]!.tools);
  });

  it("restores the exact expanded tool list and prompt after a discovery and restart", async () => {
    const { open, prompt, requests } = await setup(provider === "Codex", "web", false, { firstTool: "discover" });
    const pi = await open();
    const id = await prompt(pi, "Find text in a file");
    expect(requests).toHaveLength(2);
    const expanded = requests[1]!;
    expect(JSON.stringify(expanded.tools)).toContain("search_in_file");
    expect(expanded.tools).not.toEqual(requests[0]!.tools);
    if (provider === "Codex") {
      const initial = requests[0]!;
      expect(expanded.messages.slice(0, initial.messages.length)).toEqual(initial.messages);
      expect(expanded.tools.slice(0, initial.tools.length)).toEqual(initial.tools);
    }
    await pi.dispose();
    expect(await prompt(await open(), "Continue searching")).toBe(id);
    const resumed = requests[2]!;
    expect(resumed.instructions).toBe(expanded.instructions);
    expect(JSON.stringify(resumed.tools)).toBe(JSON.stringify(expanded.tools));
    expect(JSON.stringify(resumed.messages.slice(0, expanded.messages.length))).toBe(JSON.stringify(expanded.messages));
  });

  it("records each cache report once and separates fresh, read and written prompt tokens", async () => {
    const codex = provider === "Codex";
    const { open, prompt } = await setup(codex, "telegram", false);
    const pi = await open();
    const collector = new InferenceUsageCollector();
    await collector.run(async () => {
      await prompt(pi, "First prompt");
      await prompt(pi, "Follow-up");
    });
    const writes = codex ? 0 : 128;
    expect(collector.usage()).toMatchObject({
      inputTokens: 3072 - 2 * writes, cacheReadTokens: 1024, cacheWriteTokens: 2 * writes, outputTokens: 24,
      totalTokens: 4120, cacheReadRatio: 0.25,
      calls: [0, 1024].map(cacheReadTokens => ({
        cacheReadTokens, cacheReadReported: true, cacheWriteTokens: writes, cacheWriteReported: !codex,
        inputTokens: 2048 - cacheReadTokens - writes,
      })),
    });
  });

  it.each([
    { origin: "web", memory: true }, { origin: "web", memory: false },
    { origin: "telegram", memory: true }, { origin: "telegram", memory: false },
  ] as const)("keeps the wire prefix across follow-ups and restarts, $origin memory=$memory", async ({ origin, memory }) => {
    const codex = provider === "Codex";
    const { open, prompt, createThread, requests, repos, thread, user, db } = await setup(codex, origin, memory);
    if (memory) {
      const store = new DatabaseMemoryStore(db.db, user.tg_id);
      await store.initialize();
      await store.append([["2026-01-01", "Prefers the metric system"]]);
    }
    const pi = await open();
    const id = await prompt(pi, "First question");
    const initialCycles = 1;
    expect(requests).toHaveLength(initialCycles);
    await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, type: "txt", name: "metadata-change.txt",
      size: 1, contentMd: "x", isInline: true });
    expect(await prompt(pi, "Second question")).toBe(id);
    await pi.dispose();
    const resumed = await open();
    expect(await prompt(resumed, "Third question")).toBe(id);
    expect(requests).toHaveLength(initialCycles + 2);
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("metadata-change.txt");
    for (const [index, request] of requests.entries()) {
      expect(request.id).toBe(id);
      expect(request.tools.length).toBeGreaterThan(0);
      if (codex) expect(request.key).toBe(id);
      expect(request.instructions).toBe(requests[0]!.instructions);
      expect(JSON.stringify(request.tools)).toBe(JSON.stringify(requests[0]!.tools));
      if (index === 0) continue;
      const previous = requests[index - 1]!.messages;
      expect(JSON.stringify(request.messages.slice(0, previous.length))).toBe(JSON.stringify(previous));
    }
    const history = JSON.stringify(requests.at(-1)!.messages);
    if (memory) {
      expect(history.match(/Prefers the metric system/g)).toHaveLength(1);
      expect(JSON.stringify(requests[0]!.messages)).toContain("Prefers the metric system");
      expect(history).not.toContain("Read your permanent memory before other tools");
    }
    expect(history.split(`unique-answer-${initialCycles}`)).toHaveLength(2);
    const otherId = await prompt(resumed, "Independent question", await createThread("Another chat"));
    expect(otherId).not.toBe(id);
    expect(requests.at(-1)!.id).toBe(otherId);
    if (codex) expect(requests.at(-1)!.key).toBe(otherId);
    expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain("unique-answer-");
  });
});

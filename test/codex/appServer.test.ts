import { CODEX_SKILLS } from "../../modal-template/image.js";
import { sha256Hex } from "../../src/files/hash.js";
import fs from "node:fs/promises";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { deferred } from "../helpers/async.js";
import { TEST_PNG, codexMedia } from "../helpers/codexMedia.js";
import { audioFixture } from "../helpers/audio.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";

import { SANDBOX_TELEGRAM_FILES } from "../../src/sandbox/paths.js";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { DatabaseMemoryStore } from "../../src/memory/optmem/databaseStore.js";
import { deleteUserMemory } from "../../src/memory/view.js";
import { createLogger } from "../../src/logger.js";
import { loadTestConfig } from "../../src/config.js";
import { CodexRpc, RpcError, type Params } from "../../src/codex/rpc.js";
import { ToolImages } from "../../src/codex/toolImages.js";
import { CodexRuntimeManager } from "../../src/codex/runtime.js";
import { Interactions } from "../../src/codex/interactions.js";
import { InferenceUsageCollector } from "../../src/codex/usage.js";
import type { TurnInput } from "../../src/ai/types.js";
import type { TurnEvent } from "../../src/codex/turn.js";
import type { CommandRuntime, SandboxFileMaterializeRequest } from "../../src/sandbox/types.js";
import { credential, localCodex } from "../helpers/localCodex.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(handler: Parameters<typeof localCodex>[0], workspaceBytes = audioFixture(), image: Buffer | null = TEST_PNG) {
  const local = await localCodex(handler, image ?? undefined);
  cleanups.push(local.close);
  const config = loadTestConfig({
    CODEX_AUTH_FILE: path.join(local.root, "missing"), CODEX_AUTH_DIR: path.join(local.root, "managed"),
    FILE_STORAGE_PATH: path.join(local.root, "files"), CODEX_TURN_TIMEOUT_MS: 15_000, BROWSER_USE_API_KEY: "test-browser",
  });
  const db = createDatabase(config);
  await db.initialize();
  cleanups.push(() => db.destroy());
  const logger = createLogger(config);
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 42 });
  const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
  const commandRuntime = {
    ...local.runtime,
    readWorkspaceFile: async () => ({ bytes: workspaceBytes, size: workspaceBytes.length, sandboxId: "test", canonicalPath: "/sound.ogg" }),
    materializeFiles: async ({ files }: SandboxFileMaterializeRequest) => ({
      directory: SANDBOX_TELEGRAM_FILES, available: files.length,
      files: files.map(file => ({ fileId: file.fileId, status: "available", path: SANDBOX_TELEGRAM_FILES + "/" + file.name })),
    }),
  } as unknown as CommandRuntime;
  const manager = new CodexRuntimeManager({ db, repos, config, logger, commandRuntime });
  cleanups.push(() => manager.dispose());
  const run = async (text: string, threadId = thread.id, overrides: Partial<TurnInput> = {}, media: "standard" | "more audio" | false = false) => {
    const current = (await repos.threads.get(threadId))!;
    const message = await repos.messages.insert({ threadId, role: "user", textPlain: text, content: { text } });
    const ids: string[] = [];
    if (media) {
      const files = media === "standard" ? codexMedia() : [
        ["audio", "a.oga", audioFixture(), "audio/ogg"], ["audio", "b.opus", audioFixture(), "audio/ogg"],
        ["audio", "c.flac", audioFixture("flac"), "audio/flac"], ["audio", "d.aac", audioFixture("aac"), "audio/aac"],
        ["audio", "e.webm", audioFixture("webm"), "audio/webm"], ["audio", "f.mp3", audioFixture("mp3"), "audio/mpeg"],
        ["audio", "g.m4a", audioFixture("m4a"), "audio/mp4"], ["audio", "h.wav", audioFixture("wav"), "audio/wav"],
      ] as const;
      for (const [type, name, bytes, mimeType] of files) {
        await fs.writeFile(path.join(local.root, name), bytes);
        const file = await repos.files.insertFile({ userId: user.tg_id, threadId, messageId: message.id,
          type, name, mimeType, size: bytes.length, extractionStatus: "source_only", isInline: true });
        await repos.files.rememberTelegramObservation(file.id, telegramFileSource({ fileId: name }), {
          direction: "inbound", mediaKind: type === "audio" ? "voice" : "photo", telegramMessageId: message.id, refs: [{ fileId: name, primary: true }],
        });
        ids.push(file.id);
      }
    }
    const runtime = await manager.runtime(current, user, overrides.origin);
    const input = { text, thread: current, user, config, repos, db, logger, chatId: user.tg_id,
      api: {}, userMessageId: message.id, t: (key: string) => key, ...overrides } as TurnInput;
    const events: TurnEvent[] = [];
    const usage = new InferenceUsageCollector();
    try {
      await runtime.bridge.beginTurn({ ...input, currentFileIds: ids, resolveFile: async file => {
        if (media !== "more audio" || !ids.includes(file.id)) throw new Error("unexpected file");
        const bytes = await fs.readFile(path.join(local.root, file.name));
        return { bytes, size: bytes.length, contentSha256: sha256Hex(bytes), mimeType: file.mime_type,
          source: telegramFileSource({ fileId: file.name }) };
      } });
      const result = await usage.run(() => runtime.run(input, message, event => events.push(event)));
      const attachments = [...runtime.bridge.attachments];
      const files = await Promise.all(attachments.map(a => repos.files.get(a.fileId)));
      return { ...result, usage: usage.usage(), events, attachments, files };
    } finally {
      await runtime.bridge.endTurn();
    }
  };
  return { ...local, run, config, manager, user, thread, repos, db, commandRuntime };
}

it.each(["OAuth", "API"])("loads one OptMem snapshot per native context and refreshes after compaction (%s)", async mode => {
  const h = await fixture((_request, n) => n === 3
    ? { item: { type: "compaction", id: "cmp_memory", encrypted_content: "compacted" } } : "OK");
  if (mode === "OAuth") await h.manager.credentials.saveLogin(credential);
  const store = new DatabaseMemoryStore(h.db.db, h.user.tg_id);
  await store.initialize();
  await store.append([["2026-10-07", "initial note"]]);
  const latest = () => h.requests.at(-1)!.payload.input as Array<{ name?: string; output?: string }>;
  const snapshots = () => latest().filter(item => item.name === "memory").map(item => item.output);
  await h.run("First");
  expect(snapshots()).toEqual([expect.stringContaining("initial note")]);
  const prefix = latest();
  await store.append([["2026-10-08", "another note"]]);
  const read = vi.spyOn(DatabaseMemoryStore.prototype, "slice");
  try {
    await h.run("Resume");
    expect(read).not.toHaveBeenCalled();
    expect(latest().slice(0, prefix.length)).toEqual(prefix);
    expect(snapshots()).toEqual([expect.stringContaining("initial note")]);
    expect(JSON.stringify(latest())).not.toContain("another note");
  } finally { read.mockRestore(); }
  await h.manager.compact(h.thread, h.user);
  await h.run("After compaction");
  expect(snapshots()).toEqual([expect.stringContaining("another note")]);
  expect(JSON.stringify(latest())).toContain("You are a personal assistant");
  await deleteUserMemory(h.db.db, h.user.tg_id, 0);
  await h.run("After deletion");
  expect(snapshots().at(-1)).not.toContain("initial note");
  expect(snapshots().at(-1)).toContain("another note");
  const beforeDisable = snapshots();
  await h.repos.users.setMemoryEnabled(h.user.tg_id, false);
  await h.run("Disabled");
  expect(snapshots()).toEqual(beforeDisable);
  expect(JSON.stringify(latest())).toContain("Permanent memory is disabled");
  await h.repos.users.setMemoryEnabled(h.user.tg_id, true);
  await store.append([["2026-10-09", "newest note"]]);
  await h.run("Enabled");
  expect(snapshots().at(-1)).toContain("newest note");
}, 30_000);

it("delivers pending OptMem compression instructions even when wake exits nonzero", async () => {
  const h = await fixture(() => "Done");
  h.config.OPTMEM_WAKE_LINES = 1;
  const store = new DatabaseMemoryStore(h.db.db, h.user.tg_id);
  await store.initialize();
  await store.append([["2026-10-07", "First"], ["2026-10-08", "Second"]]);
  await h.run("Start");
  const input = JSON.stringify(h.requests.at(-1)!.payload.input);
  expect(input).toContain("then run memo wake again");
  expect(input).toContain("memo nap 0-1");
  expect((await h.repos.threads.get(h.thread.id))?.codex_memory_revision).toBeNull();
}, 20_000);

it("refreshes media defaults on a legacy resume without repeating them every turn", async () => {
  const h = await fixture(() => "Done");
  const request = CodexRpc.prototype.request;
  const oldRenderer = "For 2D motion graphics, read the fframes-video skill and default to fframes-run.";
  const legacy = vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, ...args) {
    if (method === "thread/start") params = { ...params, developerInstructions: "Prefer originals. " + oldRenderer };
    if (method === "turn/start") params = { ...params, additionalContext: {} };
    return request.call(this, method, params, ...args);
  });
  try {
    await h.run("Hello");
  } finally {
    legacy.mockRestore();
  }
  await h.run("Create a collage of 20 artworks");
  await h.run("Don't generate images");
  for (const { payload } of h.requests.slice(1)) {
    const context = JSON.stringify(payload.input);
    expect(context).toContain("Prefer originals.");
    expect(context.match(/assemble existing images locally by default/g)).toHaveLength(1);
    expect(context).toContain(oldRenderer);
    const currentRenderer = "read the bloodshot-video skill and default to Bloodshot";
    expect(context.indexOf(currentRenderer)).toBeGreaterThan(context.indexOf(oldRenderer));
    expect(context.split(currentRenderer)).toHaveLength(2);
    expect(context).toContain("standalone .blood programs, read the blood skill");
    expect(context.match(/export and attach finished videos as MP4/g)).toHaveLength(1);
    expect(context).toContain("continue the requested assembly with existing images without asking again");
    expect(context.match(/Never ask the user to resend/g)).toHaveLength(1);
    expect(context).toContain("audio__transcribe_audio with the original chat file_id");
  }
}, 25_000);

it("exposes working workspace calls when resuming a thread with attachment-only schemas", async () => {
  const h = await fixture((_, n) => {
    if (n === 2) return { item: {
      type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_files", call_id: "call_files",
      input: "text(await tools.materialize_chat_files({workspace_path: '/clip.mp4'}));"
        + "text(await tools.chat__render_pdf_pages({path: '/notes.pdf', pages: [1]}))",
    } };
    return "Done";
  }, TEST_PNG);
  const original = CodexRpc.prototype.request;
  const seed = vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, ...rest) {
    if (method === "thread/start" && params) {
      const specs = params.dynamicTools as Params[];
      for (const spec of specs.flatMap(entry => entry.type === "namespace" ? entry.tools as Params[] : [entry])) {
        if (spec.name !== "materialize_chat_files" && spec.name !== "render_pdf_pages") continue;
        const schema = spec.inputSchema as Params;
        const props = schema.properties as Params;
        delete props.workspace_path;
        delete props.path;
        schema.required = [spec.name === "materialize_chat_files" ? "file_ids" : "file_id"];
        spec.description = "Legacy attachment lookup";
      }
    }
    if (method === "turn/start") params = { ...params, additionalContext: {} };
    return original.call(this, method, params, ...rest);
  });
  await h.run("Remember Pine").finally(() => seed.mockRestore());
  const dispose = vi.fn(async () => {});
  h.commandRuntime.stageWorkspaceFile = vi.fn(async () => ({ path: SANDBOX_TELEGRAM_FILES + "/.tool-clip.mp4", read: async () => TEST_PNG, dispose }));
  h.commandRuntime.execute = workspaceRuntime().execute;
  await h.run("Inspect the local conversion and PDF");
  const resumed = JSON.stringify(h.requests[1]!.payload.input);
  expect(resumed).toContain("Remember Pine");
  expect(resumed).toContain("Legacy attachment lookup");
  expect(h.methods).toContain("thread/resume");
  expect(h.commandRuntime.stageWorkspaceFile).toHaveBeenCalledWith(expect.objectContaining({ virtualPath: "/clip.mp4" }));
  expect(h.commandRuntime.execute).toHaveBeenCalledWith(expect.objectContaining({ args: expect.arrayContaining(["/home/user/workspace/notes.pdf"]) }));
  expect(JSON.stringify(h.requests.at(-1)!.payload.input)).toContain("Rendered PDF, pages 1");
  expect(dispose).toHaveBeenCalledOnce();
  expect(h.methods.filter(m => m === "thread/start")).toHaveLength(1);
  expect(resumed).toContain("tools.materialize_chat_files({workspace_path: '/clip.mp4'})");
  expect(resumed).toContain("tools.chat__render_pdf_pages({path: '/notes.pdf', pages: [1]})");
}, 20_000);

it("updates delivery instructions, language and links across native resumes and forks", async () => {
  const h = await fixture(() => "Done");
  h.config.WEB_ENABLED = true;
  h.config.WEB_PUBLIC_URL = "https://bot.example";
  const latest = (tag: string) => (h.requests.at(-1)!.payload.input as Array<{ content?: { text?: string }[] }>)
    .flatMap(item => item.content ?? []).findLast(c => c.text?.startsWith("<" + tag + ">"))?.text;
  const first = await h.run("First", h.thread.id, { origin: "telegram" });
  expect(latest("client")).toContain("Telegram cannot display it inline");
  const assistant = await h.repos.messages.insert({ threadId: h.thread.id, role: "assistant", textPlain: first.text, content: {}, codexTurnId: first.turnId });
  await h.repos.users.setLang(h.user.tg_id, "ru");
  await h.run("Next", h.thread.id, { origin: "web" });
  expect(latest("client")).toContain("Proactively compose useful OpenUI");
  expect(latest("language")).toContain("Reply in Russian by default");
  await h.run("Back", h.thread.id, { origin: "telegram" });
  expect(latest("client")).toContain("Telegram cannot display it inline");
  const child = await h.repos.threads.create({ userId: h.user.tg_id, title: "Branch", topicId: null,
    parentThreadId: h.thread.id, forkPointMessageId: assistant.id });
  await h.manager.fork(h.thread, child, h.user, first.turnId);
  await h.run("Child", child.id);
  expect(latest("client")).toContain("https://bot.example/?thread=" + child.id);
  expect(latest("client")).not.toContain(h.thread.id);
}, 25_000);

it("uses real Codex to call a scoped tool, stream, resume a cold session and fork at a completed turn", async () => {
  const h = await fixture((_request, n) => n === 1 || n === 4 ? { name: "search_thread", arguments: { query: "PINE" } } : "Ответ " + n);
  h.config.CODEX_IDLE_COMPACTION_MIN_TOKENS = 515;
  const first = await h.run("PINE");
  expect(first).toMatchObject({ text: "Ответ 2", provider: "openai", usage: { inputTokens: 800, cacheReadTokens: 200, outputTokens: 28 } });
  expect(first.idleCompactionExpiresAt).toBeUndefined(); // Each of the two calls used only 514 tokens.
  expect(first.events).toContainEqual({ type: "answer", delta: "Ответ 2" });
  expect(first.events).toContainEqual(expect.objectContaining({ type: "tool_execution_end", toolName: "search_thread", isError: false }));
  expect(h.requests[0].key).toBe("Bearer test-openai");
  expect(h.requests[0].url).toBe("/v1/responses");
  const assistant = await h.repos.messages.insert({ threadId: h.thread.id, role: "assistant", textPlain: first.text, content: {}, codexTurnId: first.turnId });
  const second = await h.run("NEWER");
  expect(second.text).toBe("Ответ 3");
  expect(second.usage).toMatchObject({ inputTokens: 400, cacheReadTokens: 100, outputTokens: 14 });
  expect(JSON.stringify(h.requests.at(-1)?.payload.input)).toContain("PINE");
  const child = await h.repos.threads.create({ userId: h.user.tg_id, title: "Branch", topicId: null,
    parentThreadId: h.thread.id, forkPointMessageId: assistant.id });
  await h.manager.fork(h.thread, child, h.user, first.turnId);
  const fork = await h.run("CHILD", child.id);
  expect(fork.text).toBe("Ответ 5");
  expect(fork.events).toContainEqual(expect.objectContaining({ type: "tool_execution_end", toolName: "search_thread", isError: false }));
  const history = JSON.stringify(h.requests.at(-1)?.payload.input);
  expect(history).toContain("PINE");
  expect(history).not.toContain("NEWER");
  expect(h.methods).toContain("thread/resume");
  expect(h.methods).toContain("thread/fork");
}, 30_000);

it("continues a Pi chat, retrieves its older messages on demand and resumes the new context", async () => {
  const h = await fixture((_request, n) => n === 1
    ? { name: "search_thread", arguments: { query: "oldcanary" } } : "Found it");
  await h.manager.credentials.saveLogin(credential);
  const old = await h.repos.messages.insert({
    threadId: h.thread.id, role: "assistant", textPlain: "oldcanary quartz951", content: { text: "oldcanary quartz951" },
  });
  await h.db.db.execute(sql`update threads set pi_session_file = 'old.jsonl', pi_session_id = 'old' where id = ${h.thread.id}`);
  await h.db.db.execute(sql`update messages set pi_entry_id = 'legacy' where id = ${old.id}`);
  await h.run("Look up oldcanary");
  expect(h.methods).toContain("thread/start");
  expect(h.methods).not.toContain("thread/resume");
  expect(JSON.stringify(h.requests[0]?.payload.input)).not.toContain("quartz951");
  expect(JSON.stringify(h.requests[1]?.payload.input)).toContain("quartz951");
  const row = await h.repos.threads.get(h.thread.id);
  expect(row?.codex_thread_id).toBeTruthy();
  expect(row?.pi_session_id).toBe("old");
  await h.run("Follow-up");
  expect(h.methods).toContain("thread/resume");
  expect((await h.repos.threads.get(h.thread.id))?.codex_thread_id).toEqual(row?.codex_thread_id);
}, 30_000);

it("does not save a non-resumable thread when Codex rejects the first turn", async () => {
  const h = await fixture(() => "Recovered");
  const original = CodexRpc.prototype.request;
  const intercept = vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, ...args) {
    return original.call(this, method, method === "turn/start" ? { ...params, input: null } : params, ...args);
  });
  try {
    await expect(h.run("Invalid")).rejects.toThrow(/rejected turn\/start/);
    expect((await h.repos.threads.get(h.thread.id))?.codex_thread_id).toBeNull();
  } finally {
    intercept.mockRestore();
  }
  expect((await h.run("Valid")).text).toBe("Recovered");
  expect(h.methods).not.toContain("thread/resume");
}, 20_000);

it("keeps the ChatGPT turn when another session has already refreshed a rejected token", async () => {
  const rotated = { ...credential, tokens: {
    ...credential.tokens, access_token: credential.tokens.access_token.replace(/\.test$/, ".rotated"),
    refresh_token: "second-private-refresh",
  } };
  const h = await fixture(async (_request, _index, _url, key) => {
    if (key === "Bearer " + credential.tokens.access_token) {
      await h.manager.credentials.saveLogin(rotated);
      return { status: 401 };
    }
    return "Refreshed";
  });
  await h.manager.credentials.saveLogin(credential);
  const result = await h.run("Try once");
  expect(result).toMatchObject({ text: "Refreshed", provider: "openai-codex" });
  expect(h.requests.map(request => request.key)).toEqual([
    "Bearer " + credential.tokens.access_token, "Bearer " + rotated.tokens.access_token,
  ]);
  expect(h.methods).not.toContain("thread/revert");
  expect(await h.manager.credentials.status()).toBe("available");
}, 20_000);

it.each(["bad-access-token", "test.!!!.test", "test.YQ.test"])("flags a malformed ChatGPT token rejected before inference even when API chat succeeds (%#)", async access_token => {
  const h = await fixture(() => "Recovered");
  await h.manager.credentials.saveLogin({ ...credential, tokens: { ...credential.tokens, access_token } });
  expect((await h.run("Hello")).provider).toBe("openai");
  expect(h.requests.map(r => r.key)).toEqual(["Bearer test-openai"]);
  expect(await h.manager.credentials.status()).toBe("invalid");
}, 20_000);

it("ignores results for a replaced login when reporting the admin sign-in warning", async () => {
  const { manager: { credentials } } = await fixture(() => "Unused");
  const signal = AbortSignal.timeout(5_000);
  await credentials.saveLogin(credential);
  const first = await credentials.oauth(signal);
  credentials.recordAuth(first.accessToken, false);
  expect(await credentials.status()).toBe("invalid");
  await credentials.saveLogin({ ...credential, tokens: { ...credential.tokens, access_token: first.accessToken + "-new" } });
  const second = await credentials.oauth(signal);
  credentials.recordAuth(first.accessToken, false);
  expect(await credentials.status()).toBe("available");
  credentials.recordAuth(second.accessToken, false);
  credentials.recordAuth(first.accessToken, true);
  expect(await credentials.status()).toBe("invalid");
});

it.each([401, 429, 503])("switches an untouched OAuth turn to the official API after HTTP %i", async status => {
  let recovered = false;
  const h = await fixture((_request, _index, _url, key) => !recovered && key !== "Bearer test-openai" ? { status } : "Recovered");
  await h.manager.credentials.saveLogin(credential);
  h.config.CODEX_TURN_TIMEOUT_MS = 90_000;
  const oauth = h.manager.credentials.oauth.bind(h.manager.credentials);
  h.manager.credentials.oauth = async (signal, previous) => { if (previous) throw new Error("expired"); return oauth(signal); };
  const wake = vi.spyOn(DatabaseMemoryStore.prototype, "open");
  cleanups.push(async () => { wake.mockRestore(); });
  const result = await h.run("SINGLE_INPUT");
  expect(wake).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ text: "Recovered", provider: "openai" });
  expect(h.methods).toContain("thread/revert");
  expect(h.requests.at(-1)?.url).toBe("/v1/responses");
  expect(JSON.stringify(h.requests.at(-1)?.payload.input).split("SINGLE_INPUT")).toHaveLength(2);
  expect(JSON.stringify(h.requests.at(-1)?.payload.input).split("Private memo wake output")).toHaveLength(2);
  expect(await h.manager.credentials.status()).toBe(status === 401 ? "invalid" : "available");
  if (status === 401) {
    recovered = true;
    expect((await h.run("Retry after recovery")).provider).toBe("openai-codex");
    expect(await h.manager.credentials.status()).toBe("available");
  }
}, 100_000);

it("lets Codex compact its own rollout and sample a title without adding a chat turn", async () => {
  const h = await fixture((_request, n) => n === 3 ? { item: { type: "compaction", id: "cmp_1", encrypted_content: "test_compaction" } } : "A title");
  await h.run("Please review our tree inventory.");
  const title = await h.manager.generateThreadTitle({ threadId: h.thread.id, userText: "Review trees." });
  expect(title).toBe("A title");
  await h.manager.compact(h.thread, h.user, AbortSignal.timeout(10_000));
  expect(h.methods).toContain("thread/compact/start");
  await h.run("After compaction");
  expect(JSON.stringify(h.requests.at(-1)?.payload.input)).toContain("test_compaction");
}, 30_000);

it.each([401, 429, 400])("handles HTTP %i when sampling a title without replaying chat", async status => {
  const h = await fixture((_body, n, _url, key) => n === 1 ? "First reply"
    : key === "Bearer test-openai" ? "Garden plans" : { status });
  await h.manager.credentials.saveLogin(credential);
  const oauth = h.manager.credentials.oauth.bind(h.manager.credentials);
  h.manager.credentials.oauth = async (signal, previous) => { if (previous) throw new Error("expired"); return oauth(signal); };
  await h.run("Plant a garden");
  const title = h.manager.generateThreadTitle({ threadId: h.thread.id, userText: "Plant a garden" });
  if (status === 400) {
    await expect(title).rejects.toBeInstanceOf(RpcError);
    expect(h.requests.every(req => req.key !== "Bearer test-openai")).toBe(true);
  } else {
    expect(await title).toBe("Garden plans");
    expect(h.requests.filter(req => req.key === "Bearer test-openai")).toMatchObject([{ url: "/v1/responses" }]);
  }
  expect(await h.manager.credentials.status()).toBe(status === 401 ? "invalid" : "available");
  expect(h.methods.filter(method => method === "turn/start")).toHaveLength(1);
  expect(h.methods).not.toContain("thread/revert");
}, 40_000);

it.each(["manual", "idle"])("retries a rejected compaction via the API only for explicit requests (%s)", async mode => {
  const h = await fixture((_request, n, _url, key) => n === 1 ? "Initial"
    : key !== "Bearer test-openai" ? { status: 401 }
    : { item: { type: "compaction", id: "cmp_1", encrypted_content: "compacted" } });
  await h.manager.credentials.saveLogin(credential);
  const oauth = h.manager.credentials.oauth.bind(h.manager.credentials);
  h.manager.credentials.oauth = async (signal, previous) => { if (previous) throw new Error("expired"); return oauth(signal); };
  await h.run("Start");
  const idle = mode === "idle" ? { provider: "openai-codex", expiresAt: Date.now() + 120_000 } : undefined;
  const compact = h.manager.compact(h.thread, h.user, AbortSignal.timeout(10_000), idle);
  if (idle) {
    await expect(compact).rejects.toThrow("Codex turn failed");
    expect(h.methods.filter(m => m === "thread/compact/start")).toHaveLength(1);
    expect(h.requests.some(r => r.key === "Bearer test-openai")).toBe(false);
  } else {
    await compact;
    expect(h.methods.filter(m => m === "thread/compact/start")).toHaveLength(2);
    expect(h.requests.at(-1)?.url).toMatch(/^\/v1\/responses/);
  }
  expect(h.methods).not.toContain("thread/revert");
}, 20_000);

async function questionFixture(respond: Parameters<typeof localCodex>[0]) {
  const h = await fixture(respond);
  h.config.CODEX_QUESTIONS_ENABLED = true;
  return h;
}

it.each([
  ["path", "final_answer"],
  ["file_id", "final_answer"],
  ["file_id", "partial_answer"],
] as const)("reuses the queued MP3 by %s after a withheld %s without a second user message", async (source, phase) => {
  const audio = audioFixture("mp3");
  const resend = "Готово! Отправь мне этот MP3 обратно, и я сделаю расшифровку.";
  const h = await fixture((request, n) => {
    if (n === 1) return { name: "create_file", arguments: { path: "/speech.mp3" } };
    if (n === 2) return phase === "partial_answer" ? "" : resend;
    if (n === 3) {
      const created = (request.input as Params[]).find(item => item.type === "function_call_output" && item.call_id === "call_1");
      const args = source === "file_id" ? { file_id: JSON.parse(String(created?.output)).file_id } : { path: "/speech.mp3" };
      return { item: {
        type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_speech", call_id: "call_speech",
        input: "text(await tools.audio__transcribe_audio(" + JSON.stringify(args) + "))",
      } };
    }
    return "Transcript ready";
  }, audio);
  const read = vi.spyOn(h.commandRuntime, "readWorkspaceFile").mockResolvedValue({
    bytes: audio, size: audio.length, sandboxId: "test", canonicalPath: "/home/user/workspace/speech.mp3",
    contentSha256: sha256Hex(audio), sourceCanonicalPath: "/home/user/.ai-tg-bot/file-sources/" + sha256Hex(audio),
  });
  const api = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ text: "Synthetic transcript" }));
  try {
    const task = "Extract the audio and transcribe it";
    const run = () => h.run(task);
    const result = phase === "partial_answer" ? await runWithHiddenRequest(phase, run, resend) : await run();
    expect(result.text).toBe("Transcript ready");
    expect(result.attachments).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(source === "file_id" ? 1 : 2);
    expect(api).toHaveBeenCalledOnce();
    expect(JSON.stringify(result.events)).not.toContain(resend);
    expect(result.usage.calls).toHaveLength(4);
    const history = h.requests.at(-1)!.payload.input as Params[];
    const original = h.requests[0]!.payload.input as Params[];
    expect(history.filter(item => item.role === "user")).toEqual(original.filter(item => item.role === "user"));
    expect(history.some(item => item.name === "check_file_request")).toBe(true);
    expect(JSON.stringify(history)).toContain("Synthetic transcript");
    expect(h.methods).not.toContain("thread/revert");
    expect(h.methods.filter(method => method === "turn/start")).toHaveLength(2);
    expect((await h.repos.messages.latest(h.thread.id))?.codex_turn_id).toBe(result.turnId);
  } finally { api.mockRestore(); }
}, 20_000);

it("limits corrections to one and keeps rejected replies out of previews on a resumed chat", async () => {
  const h = await fixture((_, n) => n === 1 ? "Saved" : "Could you upload the photo again?");
  await h.run("First", h.thread.id, {}, "standard");
  const onExecutionFailure = vi.fn();
  const result = await h.run("Use that picture", h.thread.id, { onExecutionFailure });
  expect(result.text).toBe("file-reuse-blocked");
  expect(onExecutionFailure).toHaveBeenCalledWith("file_reuse_blocked");
  expect(h.requests).toHaveLength(3);
  expect(JSON.stringify(result.events)).not.toContain("upload the photo");
}, 20_000);

it("keeps a legitimate request for a missing revision and its preview intact", async () => {
  const request = "Please upload the revised photo.";
  const h = await fixture(() => request);
  const result = await h.run("Compare my edits", h.thread.id, {}, "standard");
  expect(result.text).toBe(request);
  expect(result.events).toContainEqual({ type: "answer", delta: request });
  expect(h.requests).toHaveLength(1);
}, 20_000);

it("uses the prepared answer fallback only after checking it for a file request", async () => {
  const h = await fixture((_, n) => n === 1
    ? { name: "prepare_response", arguments: { text: "Please re-upload the photo." } }
    : n === 2 ? "" : "I used the original.");
  const result = await h.run("Use this photo", h.thread.id, {}, "standard");
  expect(result.text).toBe("I used the original.");
  expect(h.methods.filter(method => method === "turn/start")).toHaveLength(2);
}, 20_000);

async function runWithHiddenRequest<T extends { events: TurnEvent[] }>(
  phase: string, run: () => Promise<T>, beforeCompletion?: string,
) {
  const original = CodexRpc.prototype.request;
  let sent = false;
  const inject = vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, ...rest) {
    if (method === "turn/start" && !sent) {
      const notify = this.onNotification!;
      this.onNotification = (event, data) => {
        if (!beforeCompletion) notify(event, data);
        if (!sent && event === (beforeCompletion ? "turn/completed" : "turn/started")) {
          sent = true;
          const turn = { threadId: data.threadId, turnId: (data.turn as Params).id };
          const item = { type: "agentMessage", id: "withheld", phase, text: beforeCompletion ?? "Please resend the file." };
          notify("item/started", { ...turn, item: { ...item, text: "" } });
          notify("item/agentMessage/delta", { ...turn, itemId: item.id, delta: item.text });
          notify("item/completed", { ...turn, item });
        }
        if (beforeCompletion) notify(event, data);
      };
    }
    return original.call(this, method, params, ...rest);
  });
  const result = await run().finally(() => inject.mockRestore());
  expect(sent).toBe(true);
  expect(JSON.stringify(result.events)).not.toContain(beforeCompletion ?? "Please resend");
  return result;
}

it.each([
  ["commentary", "Waiting for your reply", 2],
  ["partial_answer", "Waiting for your reply", 2],
  ["partial_answer", "", 2],
  ["partial_answer", "Used the original", 1],
] as const)("handles a withheld %s followed by '%s'", async (phase, answer, turns) => {
  const h = await fixture((_, n) => n === 1 ? answer : "Used the original");
  const result = await runWithHiddenRequest(phase, () => h.run("Use my attachment", h.thread.id, {}, "standard"));
  expect(result.text).toBe("Used the original");
  expect(JSON.stringify(result.events)).not.toContain("Waiting for your reply");
  expect(h.methods.filter(method => method === "turn/start")).toHaveLength(turns);
}, 20_000);

it("keeps a visible async question after a hidden resend request", async () => {
  const h = await questionFixture((_, n) => n === 1 ? { name: "request_user_input_async",
    arguments: { questions: [{ title: "Which size?", options: ["A3", "A4"] }] } }
    : n === 2 ? "Waiting for your reply" : "Unwanted retry");
  const sendMessage = vi.fn(async () => ({ message_id: 31 }));
  const result = await runWithHiddenRequest("commentary", () => h.run("Print it", h.thread.id, {
    origin: "telegram", api: { sendMessage } as unknown as TurnInput["api"],
  }, "standard"));
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(await h.repos.messages.latestQuestion(h.thread.id)).toMatchObject({ tg_message_id: 31 });
  expect(h.methods.filter(method => method === "turn/start")).toHaveLength(1);
  expect(result.text).toBe("Waiting for your reply");
}, 20_000);

it("preserves a file-only reply after a hidden resend request", async () => {
  const h = await fixture((_, n) => n === 1 ? { name: "create_file", arguments: { path: "/sound.ogg" } }
    : n === 2 ? "" : "Unwanted retry");
  const workspace = workspaceRuntime();
  workspace.put("/sound.ogg", audioFixture());
  h.commandRuntime.readWorkspaceFile = workspace.readWorkspaceFile;
  const result = await runWithHiddenRequest("partial_answer", () => h.run("Export the audio", h.thread.id, {}, "standard"));
  expect(result.attachments).toMatchObject([{ name: "sound.ogg" }]);
  expect(h.methods.filter(method => method === "turn/start")).toHaveLength(1);
  expect(result.text).toBe("");
}, 20_000);

it("keeps a queued video preview when a hidden request refers to an existing MP3", async () => {
  const h = await fixture((_, n) => n === 1 ? { name: "create_file", arguments: { path: "/preview.webm" } }
    : n === 2 ? "" : "Unwanted retry");
  const workspace = workspaceRuntime();
  workspace.put("/preview.webm", await fs.readFile("test/fixtures/video/pattern.webm"));
  h.commandRuntime.readWorkspaceFile = workspace.readWorkspaceFile;
  const run = () => h.run("Make a video preview", h.thread.id, {}, "more audio");
  const result = await runWithHiddenRequest("partial_answer", run, "Please send the MP3 back to me.");
  expect(result.attachments).toMatchObject([{ name: "preview.webm" }]);
  expect(h.methods.filter(m => m === "turn/start")).toHaveLength(1);
  expect(result.text).toBe("");
}, 20_000);

it.each([
  { files: ["part-one.mp3", "part-two.mp3"], request: "Please resend part-one.mp3. Please resend part-two.mp3." },
  { files: ["speech.wav"], request: "Please send the audio back for MP3 conversion." },
  { files: ["speech.wav"], request: "Please send the audio back before I start the MP3 conversion." },
  { files: ["speech.wav"], request: "Please send the audio back: MP3 conversion is the next step." },
  { files: ["speech.wav"], request: "Please send the audio back (as MP3 conversion is the next step)." },
  { files: ["speech.wav"], request: "Please resend the audio track in WAV format.", withOtherAudio: true },
  { files: ["speech.wav"], request: "Please resend the audio track (in WAV format).", withOtherAudio: true },
  { files: ["speech.wav"], request: "Please send the audio back in WAV format for transcription.", withOtherAudio: true },
  { files: ["speech.wav"], request: "Пришли аудио (в WAV формате).", withOtherAudio: true },
])("continues unfinished work after withholding '$request'", async ({ files, request, withOtherAudio }) => {
  const h = await fixture((_, n) => n <= files.length
    ? { name: "create_file", arguments: { path: "/" + files[n - 1] } }
    : n === files.length + 1 ? "" : "Finished");
  const workspace = workspaceRuntime();
  for (const name of files) workspace.put("/" + name, audioFixture(name.endsWith(".wav") ? "wav" : "mp3"));
  h.commandRuntime.readWorkspaceFile = workspace.readWorkspaceFile;
  const run = () => h.run("Process the recordings", h.thread.id, {}, withOtherAudio ? "standard" : false);
  const result = await runWithHiddenRequest("partial_answer", run, request);
  expect(result.attachments.map(file => file.name)).toEqual(files);
  expect(h.methods.filter(m => m === "turn/start")).toHaveLength(2);
  expect(result.text).toBe("Finished");
}, 20_000);

it.each(["Transcript ready", ""])("continues after a progress notice and a hidden request (result '%s')", async answer => {
  const notice = "I'm preparing your transcript.";
  const h = await fixture((_, n) => n === 1
    ? { name: "send_message_to_user_async", arguments: { message: notice } }
    : n === 2 ? "" : answer);
  const run = () => h.run("Transcribe this", h.thread.id, { origin: "web" }, "standard");
  const result = await runWithHiddenRequest("commentary", run, "Please resend the file.");
  expect((await h.repos.messages.latest(h.thread.id))?.text_plain).toBe(notice);
  expect(h.methods.filter(m => m === "turn/start")).toHaveLength(2);
  expect(result.text).toBe(answer || "file-reuse-blocked");
}, 20_000);

it("withholds a resend question before Telegram or web publication", async () => {
  const h = await questionFixture((_, n) => n === 1 ? { name: "request_user_input_async",
    arguments: { questions: [{ title: "Please resend the file." }] } } : n === 2 ? "Waiting for your reply" : "Used the original");
  const sendMessage = vi.fn();
  const result = await h.run("Read it", h.thread.id, { origin: "web", api: { sendMessage } as unknown as TurnInput["api"] }, "standard");
  expect(sendMessage).not.toHaveBeenCalled();
  expect((await h.repos.messages.latest(h.thread.id))?.role).toBe("user");
  expect(result.text).toBe("Used the original");
}, 20_000);

it("presents a native question and sends the numbered answer back on the original request", async () => {
  const h = await questionFixture((_, n) => n === 1 ? {
    name: "request_user_input", arguments: { questions: [{
      id: "size", header: "Paper", question: "Which paper?", options: [
        { label: "A4", description: "Small" }, { label: "A3", description: "Large" },
      ],
    }] },
  } : "Printed");
  const applied: string[] = [];
  let answered = false;
  const result = await h.run("Print this", h.thread.id, {
    origin: "web",
    steering: {
      open: async () => {},
      pending: async (final) => {
        if (final || answered) return [];
        const last = await h.repos.messages.latest(h.thread.id);
        if (!last?.text_plain.includes("Which paper?")) return [];
        answered = true;
        const message = await h.repos.messages.insert({ threadId: h.thread.id, role: "user", content: {}, textPlain: "2" });
        return [{ run: { id: 1, origin: "web" }, message }] as never;
      },
      applied: async (_run, turn) => { applied.push(turn); },
    },
  });
  expect(applied).toEqual([result.turnId]);
  expect(JSON.stringify(h.requests.at(-1)?.payload.input)).toContain("A3");
  expect(h.methods).not.toContain("turn/steer");
}, 20_000);

it.each([
  ["How many?", "2", ["2"]],
  ["Choose multiple sizes", "2, 3", ["2", "3"]],
  ["Choose multiple sizes", "2, maybe more", ["2, maybe more"]],
  ["Select multiple colors", "Red, dark, Blue, custom", ["Red, dark", "Blue", "custom"]],
] as const)("returns literal numbers and native multi-select answers for %s / %s", async (question, textPlain, answers) => {
  const h = await questionFixture((_, n) => n === 1 ? {
    name: "request_user_input", arguments: { questions: [{
      id: "pages", header: "Pages", question, options: question.includes("colors") ? [
        { label: "Red, dark", description: "Warm" }, { label: "Blue", description: "Cold" },
      ] : [
        { label: "2", description: "Two" }, { label: "3", description: "Three" },
      ],
    }] },
  } : "OK");
  await h.run("Print", h.thread.id, { origin: "web", steering: {
    open: async () => {},
    pending: async final => {
      if (final || (await h.repos.messages.latest(h.thread.id))?.kind !== "question") return [];
      const content = question.includes("colors")
        ? { questionId: (await h.repos.messages.latest(h.thread.id))!.id, questionAnswers: answers } : {};
      const message = await h.repos.messages.insert({ threadId: h.thread.id, role: "user", content, textPlain });
      return [{ run: { id: 1, origin: "web" }, message }] as never;
    },
    applied: async () => {},
  } });
  const answer = (h.requests.at(-1)?.payload.input as { output?: string }[]).at(-1)?.output;
  expect(JSON.parse(answer!)).toMatchObject({ answers: { pages: { answers } } });
}, 20_000);

it("returns each answer under its own native question id", async () => {
  const h = await questionFixture((_, n) => n === 1 ? {
    name: "request_user_input", arguments: { questions: ["Size", "Color"].map(id => ({
      id, header: id, question: id + "?", options: [
        { label: id + " one", description: "First" }, { label: id + " two", description: "Second" },
      ],
    })) },
  } : "Printed");
  const applied: number[] = [];
  await h.run("Print", h.thread.id, { origin: "web", steering: {
    open: async () => {},
    pending: async final => {
      if (final) return [];
      const last = await h.repos.messages.latest(h.thread.id);
      if (last?.kind !== "question") return [];
      const textPlain = last.text_plain.startsWith("Size?") ? "2" : "purple";
      const message = await h.repos.messages.insert({ threadId: h.thread.id, role: "user", content: {}, textPlain });
      return [{ run: { id: message.id, origin: "web" }, message }] as never;
    },
    applied: async id => { applied.push(id); },
  } });
  expect(applied).toHaveLength(2);
  const output = JSON.stringify(h.requests.at(-1)?.payload.input);
  expect(output).toContain("Size two");
  expect(output).toContain("purple");
  expect(h.methods).not.toContain("turn/steer");
}, 20_000);

const timeQuestion = {
  name: "request_user_input", arguments: { questions: [{
    id: "time", header: "Time", question: "When?", options: [
      { label: "Now", description: "Immediately" }, { label: "Later", description: "Tomorrow" },
    ],
  }] },
};

it("delivers the completed answer if the user checkpoint cannot be written", async () => {
  const h = await fixture(() => "Ready");
  vi.spyOn(h.repos.messages, "setCodexTurnId").mockRejectedValueOnce(new Error("write failed"));
  expect((await h.run("Start")).text).toBe("Ready");
  expect(h.requests).toHaveLength(1);
  expect((await h.repos.threads.get(h.thread.id))?.codex_thread_id).toBeTruthy();
}, 10_000);

it("skips a blocking question when the queue is already closed", async () => {
  const h = await questionFixture((_, n) => n === 1 ? timeQuestion : "Continuing");
  const sendMessage = vi.fn(async () => ({ message_id: 0 }));
  const result = await h.run("Start", h.thread.id, {
    origin: "telegram", api: { sendMessage } as unknown as TurnInput["api"],
    steering: { open: async () => {}, pending: async () => [], applied: async () => {}, available: () => false },
  });
  expect(result.text).toBe("Continuing");
  expect(sendMessage).not.toHaveBeenCalled();
  expect((await h.repos.messages.latest(h.thread.id))?.role).toBe("user");
}, 20_000);

it("withdraws stored question buttons when Telegram delivery is stopped", async () => {
  const h = await questionFixture((_, n) => n === 1 ? timeQuestion : "Continuing");
  const controller = new AbortController();
  const sendMessage = vi.fn(async () => {
    controller.abort(new Error("Stopped during delivery"));
    throw controller.signal.reason;
  });
  await expect(h.run("Start", h.thread.id, {
    signal: controller.signal, origin: "telegram", api: { sendMessage } as unknown as TurnInput["api"],
    steering: { open: async () => {}, pending: async () => [], applied: async () => {} },
  })).rejects.toThrow("Stopped during delivery");
  expect(sendMessage).toHaveBeenCalledOnce();
  const last = await h.repos.messages.latest(h.thread.id);
  expect(last?.text_plain).toContain("When?");
  expect(JSON.parse(last!.content_json)).not.toHaveProperty("question");
}, 20_000);

it("expires during publication and removes buttons from a late Telegram response", async () => {
  const h = await questionFixture((_, n) => n === 1 ? timeQuestion : "Continuing");
  const expires = new AbortController();
  const request = Interactions.prototype.request;
  const timeout = vi.spyOn(Interactions.prototype, "request").mockImplementation(function (this: Interactions, params, signal) {
    return request.call(this, params, AbortSignal.any([signal, expires.signal]));
  });
  cleanups.push(async () => { timeout.mockRestore(); });
  const delivery = deferred<{ message_id: number }>();
  const sendMessage = vi.fn((_id, _text, _options, signal: AbortSignal) => {
    expect(signal.aborted).toBe(false);
    expires.abort();
    return delivery.promise;
  });
  const editMessageReplyMarkup = vi.fn(async () => {});
  const result = await h.run("Start", h.thread.id, {
    origin: "telegram", api: { sendMessage, editMessageReplyMarkup } as unknown as TurnInput["api"],
    steering: { open: async () => {}, pending: async () => [], applied: async () => {} },
  });
  expect(result.text).toBe("Continuing");
  expect(sendMessage.mock.calls[0][3].aborted).toBe(true);
  expect(JSON.parse((await h.repos.messages.latest(h.thread.id))!.content_json)).not.toHaveProperty("question");
  delivery.resolve({ message_id: 20 });
  await vi.waitFor(() => expect(editMessageReplyMarkup).toHaveBeenCalledWith(h.user.tg_id, 20, {}, expect.anything()));
}, 10_000);

it.each([false, true])("binds a late async Telegram card after stop unless superseded (%s)", async superseded => {
  const h = await questionFixture((_, n) => n === 1 ? { name: "request_user_input_async",
    arguments: { questions: [{ title: "Which size?", options: ["A3", "A4"] }] } } : "Done");
  const stop = new AbortController();
  const delivery = deferred<{ message_id: number }>();
  const sendMessage = vi.fn(() => {
    stop.abort(new Error("Stopped sending async question"));
    return delivery.promise;
  });
  const editMessageReplyMarkup = vi.fn(async () => {});
  await expect(h.run("Start", h.thread.id, {
    signal: stop.signal, origin: "telegram", api: { sendMessage, editMessageReplyMarkup } as unknown as TurnInput["api"],
  })).rejects.toThrow("Stopped sending async question");
  const prompt = (await h.repos.messages.latestQuestion(h.thread.id))!;
  if (superseded) await h.repos.messages.insert({ threadId: h.thread.id, role: "user", textPlain: "A4", content: {} });
  delivery.resolve({ message_id: 31 });
  if (superseded) {
    await vi.waitFor(() => expect(editMessageReplyMarkup).toHaveBeenCalledWith(h.user.tg_id, 31, {}, expect.anything()));
    expect((await h.repos.messages.get(prompt.id))?.tg_message_id).toBeNull();
  } else {
    await vi.waitFor(async () => expect((await h.repos.messages.get(prompt.id))?.tg_message_id).toBe(31));
    expect(editMessageReplyMarkup).not.toHaveBeenCalled();
  }
}, 10_000);

it("keeps late replies queued while Telegram withdraws a timed-out question", async () => {
  const h = await questionFixture((_, n) => n === 1 ? timeQuestion : "Continuing");
  const request = Interactions.prototype.request;
  const timeout = vi.spyOn(Interactions.prototype, "request").mockImplementation(function (this: Interactions, params, signal) {
    return request.call(this, { ...params, autoResolutionMs: 50 }, signal);
  });
  cleanups.push(async () => { timeout.mockRestore(); });
  const polled = deferred<void>();
  let dismissing = false;
  const api = {
    sendMessage: async () => ({ message_id: 1 }),
    editMessageReplyMarkup: async () => {
      dismissing = true;
      await polled.promise;
      dismissing = false;
    },
  };
  const applied = vi.fn(async () => {});
  const result = await h.run("Start", h.thread.id, {
    origin: "telegram", api: api as unknown as TurnInput["api"],
    steering: {
      open: async () => {}, applied,
      pending: async final => {
        if (final || !dismissing) return [];
        const message = await h.repos.messages.insert({ threadId: h.thread.id, role: "user", content: {}, textPlain: "New request" });
        polled.resolve();
        return [{ run: { id: 1, origin: "telegram" }, message }] as never;
      },
    },
  });
  expect(result.text).toBe("Continuing");
  expect((await h.repos.messages.latest(h.thread.id))?.text_plain).toBe("New request");
  expect(applied).not.toHaveBeenCalled();
}, 20_000);

it("releases a pending question when compaction closes the intake queue", async () => {
  const h = await questionFixture((_, n) => n === 1 ? timeQuestion : "Continuing");
  let open = true;
  const result = await h.run("Start", h.thread.id, { origin: "web", steering: {
    open: async () => {},
    pending: async () => {
      if ((await h.repos.messages.latest(h.thread.id))?.kind === "question") open = false;
      return [];
    },
    available: () => open,
    applied: async () => { throw new Error("Nothing to apply"); },
  } });
  expect(open).toBe(false);
  expect(result.text).toBe("Continuing");
  expect(h.methods).not.toContain("turn/steer");
}, 20_000);

it("announces native async questions without blocking completion", async () => {
  const marker = "[[chat-file:d15a9ac0-4791-4f73-9487-a855f08b76ca]]";
  const h = await questionFixture((_, n) => n === 1 ? { name: "request_user_input_async",
    arguments: { questions: [{ title: "Your size? " + marker, options: ["A3 " + marker, "A4"] }] } } : "Proceeding");
  const result = await h.run("Start now", h.thread.id, { origin: "web" });
  expect(result.text).toBe("Proceeding");
  const saved = await h.repos.messages.latest(h.thread.id);
  expect(saved?.text_plain).toBe("Your size?\n1. A3\n2. A4");
  expect(saved?.content_json).not.toContain(marker);
}, 20_000);

it.each(["audio", "image"] as const)("keeps a failed %s correction queued without losing the current result", async type => {
  const h = await questionFixture((_, n) => n === 1 ? timeQuestion : "Original result");
  const stage = vi.spyOn(h.commandRuntime, "materializeFiles").mockRejectedValue(new Error("offline"));
  const applied = vi.fn(async () => {});
  let queued = false;
  const result = await h.run("Start", h.thread.id, { origin: "web", steering: {
    open: async () => {}, applied,
    pending: async final => {
      if (final || queued || (await h.repos.messages.latest(h.thread.id))?.kind !== "question") return [];
      queued = true;
      const message = await h.repos.messages.insert({ threadId: h.thread.id, role: "user", content: {}, kind: type === "audio" ? "file" : "image", textPlain: "Correction" });
      await h.repos.files.insertFile({ userId: h.user.tg_id, threadId: h.thread.id, messageId: message.id, type,
        name: type === "audio" ? "fix.ogg" : "fix.png", mimeType: type === "audio" ? "audio/ogg" : "image/png",
        size: 100, extractionStatus: "source_only", isInline: true });
      return [{ run: { id: 1, origin: "web" }, message }] as never;
    },
  } });
  expect(stage).toHaveBeenCalledOnce();
  expect(result.text).toBe("Original result");
  expect(applied).not.toHaveBeenCalled();
  expect(h.methods).not.toContain("turn/steer");
}, 10_000);

it("keeps the original file IDs usable when inline media cannot be staged", async () => {
  const h = await fixture(() => "Continuing with the originals");
  vi.spyOn(h.commandRuntime, "materializeFiles").mockRejectedValue(new Error("offline"));
  const result = await h.run("Use these attachments", h.thread.id, {}, "standard");
  expect(result.text).toBe("Continuing with the originals");
  const payload = JSON.stringify(h.requests[0].payload.input);
  expect(payload).toContain("Image preview unavailable. Try load_message");
  expect(payload).toContain("Audio preview unavailable. Try inspect_media");
  expect(h.methods.filter(method => method === "turn/start")).toHaveLength(1);
}, 10_000);

it("recovers unstaged audio as native data URLs", async () => {
  const h = await fixture(() => "Heard");
  vi.spyOn(h.commandRuntime, "materializeFiles").mockRejectedValue(new Error("offline"));
  await h.run("Please listen", h.thread.id, {}, "more audio");
  const payload = JSON.stringify(h.requests[0].payload.input);
  expect(payload.match(/data:audio\//g)).toHaveLength(8);
  for (const [format, mime] of [["ogg", "ogg"], ["wav", "wav"], ["webm", "webm"], ["mp3", "mpeg"], ["m4a", "mp4"]] as const) {
    expect(payload).toContain("data:audio/" + mime + ";base64," + audioFixture(format).toString("base64"));
  }
}, 10_000);

it("passes a real Ogg voice and photo through localAudio and localImage on the same native turn", async () => {
  const h = await fixture(() => "Listened");
  await h.run("AUDIO_PHOTO", h.thread.id, {}, "standard");
  expect(h.requests).toHaveLength(1);
  const payload = JSON.stringify(h.requests[0].payload.input);
  expect(payload).toContain("input_audio");
  expect(payload).toContain("data:audio/ogg;base64,");
  expect(payload).toContain("input_image");
  expect(payload).toContain("data:image/");
}, 20_000);

it("preserves Ogg aliases and supplies FLAC, AAC, WebM, MP3, M4A and WAV to Codex as audio", async () => {
  const h = await fixture(() => "Heard");
  h.config.OPENROUTER_API_KEY = undefined;
  await h.run("AUDIO_FORMATS", h.thread.id, {}, "more audio");
  expect(h.requests).toHaveLength(1);
  const payload = JSON.stringify(h.requests[0].payload.input);
  expect(payload.match(/data:audio\/ogg;base64,/g)).toHaveLength(4);
  expect(payload.split(audioFixture().toString("base64"))).toHaveLength(3);
  for (const mime of ["webm", "mpeg", "mp4", "wav"]) expect(payload).toContain(`data:audio/${mime};base64,`);
  expect(payload.match(/input_audio/g)).toHaveLength(8);
}, 30_000);

it("does not replay an OAuth turn after a tool has executed", async () => {
  const h = await fixture((_, n) => n === 1 ? { name: "search_thread", arguments: { query: "SIDE_EFFECT" } } : { status: 429 });
  await h.manager.credentials.saveLogin(credential);
  await expect(h.run("SIDE_EFFECT")).rejects.toThrow(/Codex turn failed/);
  expect(h.requests.every(r => r.key !== "Bearer test-openai")).toBe(true);
  expect(h.methods).not.toContain("thread/revert");
}, 30_000);

it("executes Codex Code Mode with a deferred namespace and delivers the native dynamic result", async () => {
  const h = await fixture((_, n) => n === 1 ? {
    item: { type: "custom_tool_call", name: "exec", namespace: "functions", input: "const result = await tools.audio__inspect_media({path: '/sound.ogg'}); audio(result)", id: "exec_1", call_id: "call_1" },
  } : "Heard");
  const result = await h.run("Check the recording");
  expect(JSON.stringify(h.requests.at(-1)?.payload.input)).toContain("input_audio");
  expect(result.events).toContainEqual(expect.objectContaining({ toolName: "inspect_media" }));
}, 20_000);

function listTools(id: string) {
  return { item: {
    type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_" + id, call_id: "call_" + id,
    input: "text(Object.keys(tools));text(ALL_TOOLS.map(t=>t.name))",
  } };
}

// Read only the latest execution output. Earlier turns can legitimately
// contain tools that are no longer available on this connection.
function inventory(payload: Params) {
  const input = payload.input as Array<{ output?: Array<{ type: string; text: string }> }>;
  const output = input.findLast(item => Array.isArray(item.output))?.output ?? [];
  const names = output.flatMap(item => item.type === "input_text" && item.text.startsWith("[") ? JSON.parse(item.text) as string[] : []);
  expect(names).toContain("audio__inspect_media");
  return new Set(names);
}

it("recognizes an API-only CLI file and uses only the configured worker key", async () => {
  const h = await fixture((_body, n) => n === 1 ? listTools("api-file") : "Done");
  const login = { auth_mode: "apikey", OPENAI_API_KEY: "cli-only" };
  await fs.writeFile(h.config.CODEX_AUTH_FILE!, JSON.stringify(login));
  expect(await h.manager.credentials.status()).toBe("missing");
  h.config.OPENAI_API_KEY = undefined;
  await expect(h.run("No worker key")).rejects.toThrow("credentials unavailable");
  expect(h.requests).toHaveLength(0);
  h.config.OPENAI_API_KEY = "test-openai";
  await h.run("Check tools");
  expect(h.requests.every(req => req.key === "Bearer test-openai")).toBe(true);
  expect(inventory(h.requests.at(-1)!.payload).has("images__generate_image")).toBe(true);
  await fs.writeFile(h.config.CODEX_AUTH_FILE!, JSON.stringify({ ...login, tokens: {} }));
  expect(await h.manager.credentials.status()).toBe("invalid");
}, 20_000);

it("hides tools saved by older App Servers when resuming and forking", async () => {
  const h = await fixture((_body, n) => n === 2 || n === 4 ? listTools(String(n)) : "Done");
  await h.manager.credentials.saveLogin(credential);
  // Seed a real rollout with the defunct local FFmpeg namespace and the
  // unconditional Images API registration used by older workers.
  const original = CodexRpc.prototype.request;
  const seed = vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, ...rest) {
    if (method === "thread/start" && params) {
      const legacy = (name: string, names: string[]) => ({
        type: "namespace", name, description: "Legacy tools",
        tools: names.map(tool => ({ type: "function", name: tool, description: "Legacy tool",
          inputSchema: { type: "object", properties: {} }, deferLoading: true })),
      });
      params = { ...params, config: {}, dynamicTools: [
        ...params.dynamicTools as unknown[], legacy("video_understanding", ["get_metadata", "video_view"]),
        legacy("images", ["generate_image"]),
      ] };
    }
    return original.call(this, method, params, ...rest);
  });
  const first = await h.run("Start an old chat").finally(() => seed.mockRestore());
  const assistant = await h.repos.messages.insert({ threadId: h.thread.id, role: "assistant", textPlain: first.text, content: {}, codexTurnId: first.turnId });
  const fork = await h.repos.threads.create({ userId: h.user.tg_id, title: "Branch", topicId: null,
    parentThreadId: h.thread.id, forkPointMessageId: assistant.id });
  await h.manager.fork(h.thread, fork, h.user, first.turnId);
  for (const id of [h.thread.id, fork.id]) {
    expect((await h.run("List tools", id)).provider).toBe("openai-codex");
    const names = inventory(h.requests.at(-1)!.payload);
    expect(names.has("image_gen__imagegen")).toBe(true);
    expect([...names].filter(name => /video_understanding|images__generate_image/.test(name))).toEqual([]);
  }
}, 30_000);

async function mockManagedPolicy(mode = "managed", managed = true) {
  // Local tests install skills in a temporary home. Simulate the trusted
  // system skill path and policy. The Docker check uses the actual image.
  const policy = Bun.TOML.parse(await fs.readFile("modal-template/requirements.toml", "utf8")) as {
    allow_managed_hooks_only: boolean; features: object; hooks: { PreToolUse: { hooks: { async?: boolean }[] }[] };
  };
  for (const entry of policy.hooks.PreToolUse) for (const hook of entry.hooks) hook.async ??= false;
  const original = CodexRpc.prototype.request;
  return vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, ...args) {
    if (method === "skills/list") return Promise.resolve({ data: [{ skills: [{
      name: "generate-audio", enabled: true,
      path: (mode === "old image" ? "/home/user/workspace/.agents" : "/etc/codex") + "/skills/generate-audio/SKILL.md",
    }] }] });
    if (method === "configRequirements/read") {
      if (mode === "unsupported") return Promise.reject(new RpcError(method, -32601));
      return Promise.resolve({ requirements: mode === "missing" ? null : {
        allowManagedHooksOnly: policy.allow_managed_hooks_only, featureRequirements: policy.features,
        hooks: managed ? policy.hooks : { PreToolUse: [] },
      } });
    }
    return original.call(this, method, ...args);
  });
}

it("finds and uses a Fish voice on a resumed thread with the old speech schema", async () => {
  const h = await fixture((_, n) => n === 2 ? { item: {
    type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_voice", call_id: "call_voice",
    input: `
      const result = JSON.parse(await tools.audio__generate_speech({search_voices:{query:"narrator", language:"en"}}))
      text(await tools.audio__generate_speech({text:"Hello", voice:result.voices[0].voice_id}))
    `,
  } } : "Done");
  const original = CodexRpc.prototype.request;
  const seed = vi.spyOn(CodexRpc.prototype, "request").mockImplementation(function (this: CodexRpc, method, params, ...rest) {
    if (method === "thread/start" && params) {
      const audio = (params.dynamicTools as Params[]).find(spec => spec.name === "audio")!;
      const speech = (audio.tools as Params[]).find(spec => spec.name === "generate_speech")!;
      const schema = speech.inputSchema as Params;
      delete (schema.properties as Params).search_voices;
      schema.required = ["text"];
      speech.description = "Legacy speech tool";
    }
    if (method === "turn/start") params = { ...params, additionalContext: {} };
    return original.call(this, method, params, ...rest);
  });
  await h.run("Remember the story").finally(() => seed.mockRestore());
  const id = "933563129e564b19a115bedd57b7406a";
  const api = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ items: [{ _id: id, title: "Sarah", type: "tts", state: "trained", visibility: "public" }] }))
    .mockResolvedValueOnce(new Response(new Uint8Array(audioFixture("mp3"))));
  try {
    const result = await h.run("Find an English narrator and say hello");
    expect(h.methods).toContain("thread/resume");
    const context = JSON.stringify(h.requests[1]!.payload.input);
    expect(context).toContain("tools.audio__generate_speech({search_voices:");
    expect(context).toContain("For voices, dialogue, narration and voice replies, default to the speech skill");
    expect(result.events).toContainEqual(expect.objectContaining({ type: "tool_execution_start", toolName: "search_voices" }));
    expect(api).toHaveBeenCalledTimes(2);
    expect(String(api.mock.calls[0]![0])).toContain("https://api.fish.audio/model?");
    expect(api.mock.calls[1]![0]).toBe("https://openrouter.ai/api/v1/audio/speech");
    expect(JSON.parse(String(api.mock.calls[1]![1]?.body))).toMatchObject({ voice: id, input: "Hello" });
    expect(result.attachments).toMatchObject([{ type: "audio", delivery: "voice" }]);
  } finally { api.mockRestore(); }
}, 20_000);

it("uses the native Sound connector on a text turn and saves only its own result outside chat activity", async () => {
  const h = await fixture((_, n) => n === 1 ? { item: {
    type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_sound", call_id: "call_sound",
    input: `
      text(ALL_TOOLS.map(t => t.name))
      const request = tools.mcp__codex_apps__sound_get_audio_result
      await request({task_id:"foreign"})
      const job = await tools.mcp__codex_apps__sound_generate_audio({seconds:2, caption:{description:"private rain"}})
      await request({task_id:job.structuredContent.task_id})
      text(await tools.prepare_response({files:[{path:"/rain.wav", delivery:"document"}]}))
    `,
  } } : "Done");
  await h.manager.credentials.saveLogin(credential);
  const calls: Params[] = [];
  const link = {
    type: "resource_link", uri: "sediment://file_sound", name: "sound-2s-abcdef123456.wav", size: 222,
    mimeType: "audio/wav", _meta: { "openai/downloadUrl": "https://sdmnttest.oaiusercontent.com/file?sig=secret" },
  };
  h.mcp.respond = (method, params) => {
    if (method === "tools/list") return { tools: ["generate_audio", "get_audio_result", "list_generations", "create_voice"].map(name => ({
      name: "sound." + name, description: "Sound fixture", inputSchema: { type: "object", properties: {} },
      _meta: { connector_id: "connector_openai_audiogen", connector_name: "Sound" },
    })) };
    if (method !== "tools/call") return {};
    calls.push(params);
    return params.name === "sound.generate_audio"
      ? { content: [], structuredContent: { status: "pending", task_id: "private-job" } }
      : { content: [link], structuredContent: { status: "completed" } };
  };
  const workspace = workspaceRuntime();
  h.commandRuntime.readWorkspaceFile = workspace.readWorkspaceFile;
  const receive = vi.fn<CommandRuntime["execute"]>().mockImplementation(async request => {
    // Simulate copying the verified Sound output to the workspace before delivery.
    workspace.put("/rain.wav", audioFixture("wav"));
    return workspace.execute(request);
  });
  h.commandRuntime.execute = receive;
  const policy = await mockManagedPolicy();
  const result = await h.run("Make rain").finally(() => policy.mockRestore());
  const context = JSON.stringify(h.requests[0]!.payload.input);
  expect(context).toContain("For all new non-speech audio, default to native Sound");
  expect(context).toContain("Sound does not attach them automatically");
  expect(result.attachments).toMatchObject([{ type: "audio", name: "rain.wav", delivery: "document" }]);
  const names = inventory(h.requests.at(-1)!.payload);
  expect([...names].filter(name => name.includes("sound_")).sort()).toEqual([
    "mcp__codex_apps__sound_generate_audio", "mcp__codex_apps__sound_get_audio_result",
  ]);
  expect(calls.map(p => p.name)).toEqual(["sound.generate_audio", "sound.get_audio_result"]);
  expect(calls[1].arguments).toEqual({ task_id: "private-job" });
  expect(receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    userId: h.user.tg_id, threadId: h.thread.id, command: "/usr/bin/python3",
    args: ["-I", "/usr/local/libexec/save-sound.py"],
  }));
  expect(JSON.parse(receive.mock.calls[0][0].stdin)).toEqual([link]);
  const activity = JSON.stringify(result.events);
  expect(activity).toContain("generate_audio");
  expect(activity).toContain("get_audio_result");
  expect(activity).not.toMatch(/foreign|private-job|private rain|sediment|sig=secret/);
}, 20_000);

it.each(["managed", "missing", "unprotected", "unsupported", "API first", "old image"])("isolates account tools on upload and API fallback (%s)", async mode => {
  const h = await fixture((_body, n) => n === 2 ? { status: 429 } : n === 3 ? listTools("fallback") : "Done");
  const apiFirst = mode === "API first";
  const managed = mode === "managed" || apiFirst || mode === "old image";
  const sound = managed && mode !== "old image";
  if (!apiFirst) await h.manager.credentials.saveLogin(credential);
  const spy = await mockManagedPolicy(mode, managed);
  try {
    expect((await h.run("Start with text only")).provider).toBe(apiFirst ? "openai" : "openai-codex");
    if (apiFirst) await h.manager.credentials.saveLogin(credential);
    const message = await h.repos.messages.insert({ threadId: h.thread.id, role: "user", textPlain: "Clip", content: {} });
    const file = await h.repos.files.insertFile({
      userId: h.user.tg_id, threadId: h.thread.id, messageId: message.id, type: "other",
      name: "clip.mp4", mimeType: "video/mp4", size: 100, extractionStatus: "source_only", isInline: false,
    });
    await h.repos.files.rememberTelegramObservation(file.id, telegramFileSource({ fileId: "clip" }), {
      direction: "inbound", mediaKind: "document", telegramMessageId: message.id, refs: [{ fileId: "clip", primary: true }],
    });
    expect((await h.run("Inspect this video")).provider).toBe("openai");
    const sessions = spy.mock.calls.filter(([method]) => method === "thread/start" || method === "thread/resume");
    expect(sessions.map(([method]) => method)).toEqual(["thread/start", "thread/resume", "thread/resume"]);
    expect(spy.mock.calls.filter(([method]) => method === "configRequirements/read")).toHaveLength(apiFirst ? 1 : 2);
    const locked = {
      "agents.enabled": false,
      "features.multi_agent_v2": false,
      "features.goals": false,
      "tools.update_plan.enabled": false,
      "tools.experimental_request_user_input.enabled": false,
      "features.default_mode_request_user_input": false,
      "features.image_generation": true,
      "features.code_mode.excluded_tool_namespaces": ["video_understanding", "images"],
      skills: { config: [{ path: "/etc/codex/skills/video-understanding/SKILL.md", enabled: false }] },
      "features.plugins": false,
      "features.remote_plugin": false,
      "features.recommended_plugins": false,
      "features.skill_mcp_dependency_install": false,
      plugins: { _default: { enabled: false } },
    };
    for (const [, params] of sessions) expect(params?.useSearchMcp).toBe(false);
    const noSound = { config: [...locked.skills.config, { name: "generate-audio", enabled: false }] };
    const allOff = { ...locked, skills: noSound, "features.apps": false, apps: { _default: { enabled: false } } };
    const soundApps = {
      connector_openai_audiogen: {
        enabled: true, default_tools_enabled: false, tools: Object.fromEntries(
          ["generate_audio", "get_audio_result", "list_voices", "get_voice", "extend_audio"]
            .map(name => ["sound." + name, { enabled: true, approval_mode: "prompt" }])),
      },
    };
    const apiConfig = {
      ...allOff, "features.image_generation": false,
      skills: { config: [...noSound.config, { name: "imagegen", enabled: false }] },
    };
    const managedConfig = managed ? {
      ...locked, skills: sound ? locked.skills : noSound,
      "features.apps": true,
      apps: {
        _default: { enabled: false },
        ...(sound ? soundApps : {}),
        connector_openai_video_tool: {
          enabled: true, default_tools_enabled: false, tools: {
            "video_understanding.get_metadata": { enabled: true, approval_mode: "prompt" },
            "video_understanding.video_view": { enabled: true, approval_mode: "prompt" },
          },
        },
      },
    } : allOff;
    expect(sessions[0][1]?.config).toEqual(apiFirst ? {
      ...apiConfig, "features.code_mode.excluded_tool_namespaces": ["video_understanding"],
    } : managedConfig);
    expect(JSON.stringify(h.requests[0].payload.input).includes("/generate-audio/SKILL.md")).toBe(sound && !apiFirst);
    const registered = JSON.stringify(sessions[0][1]?.dynamicTools);
    expect(registered).not.toMatch(/video_understanding|video_view|get_metadata/);
    expect(registered.includes("generate_image")).toBe(apiFirst);
    expect(sessions[1][1]?.config).toEqual(managedConfig);
    if (managed) expect(sessions[1][1]?.approvalPolicy).toMatchObject({ granular: { mcp_elicitations: true, sandbox_approval: false } });
    else expect(sessions[1][1]?.approvalPolicy).toBe("never");
    expect(sessions[2][1]?.config).toEqual(apiConfig);
    expect(sessions[2][1]?.developerInstructions).not.toMatch(/video_view|video-understanding|get_metadata/);
    expect(sessions[2][1]?.approvalPolicy).toBe("never");
    const apiInput = JSON.stringify(h.requests.at(-1)?.payload.input);
    expect(apiInput).not.toContain("mcp__codex_apps__");
    expect(apiInput).toContain("native video connector is unavailable");
    expect(apiInput).toContain("extract frames with FFmpeg");
    for (const { payload } of h.requests) {
      const context = JSON.stringify(payload.input);
      expect(context).toContain("File types and suggested tools are recommendations");
      expect(context).toContain("You can analyze any video locally");
      expect(context).not.toMatch(/Use only native Video|Do not extract frames|Video analysis is unavailable/);
    }
    expect(apiInput).toContain("Native Sound is unavailable this turn");
    expect(apiInput).toContain("Image generation and generative edits are unavailable");
    expect(JSON.stringify(h.requests[1]?.payload.input).includes("native Video Understanding")).toBe(managed);
    const names = inventory(h.requests.at(-1)!.payload);
    expect([...names].filter(name => /video_understanding|images__generate_image|image_gen__imagegen/.test(name))).toEqual([]);
  } finally {
    spy.mockRestore();
  }
}, 30_000);

it("restores only native imagegen on the same thread after an API fallback ends", async () => {
  const h = await fixture((_, n) => n === 2 ? { status: 429 }
    : n === 3 || n === 5 ? listTools(String(n)) : "Done");
  await h.manager.credentials.saveLogin(credential);
  const currentTools = () => [...inventory(h.requests.at(-1)!.payload)].join(" ");
  const instructions = () => JSON.stringify(h.requests.at(-1)?.payload.input)
    .match(/Native Codex imagegen is available|Image generation and generative edits are unavailable/g)?.at(-1);
  expect((await h.run("Start")).provider).toBe("openai-codex");
  expect(instructions()).toBe("Native Codex imagegen is available");
  expect((await h.run("List during fallback")).provider).toBe("openai");
  expect(instructions()).toBe("Image generation and generative edits are unavailable");
  expect(currentTools()).not.toMatch(/video_understanding|images__generate_image|image_gen__imagegen/);
  expect((await h.run("List after recovery")).provider).toBe("openai-codex");
  expect(instructions()).toBe("Native Codex imagegen is available");
  expect(currentTools()).toContain("image_gen__imagegen");
  expect(currentTools()).not.toMatch(/video_understanding|images__generate_image/);
  expect(h.methods.filter(method => method === "thread/start")).toHaveLength(1);
}, 30_000);

it.each(["generate", "edit", "rejected"])("uses only native ChatGPT credentials for imagegen (%s)", async mode => {
  const edit = mode === "edit";
  const h = await fixture((_, n) => n === 1 ? { item: {
    type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_img", call_id: "call_img",
    input: "generatedImage(await tools.image_gen__imagegen(" + JSON.stringify({
      prompt: "blue square", referenced_image_paths: edit ? [path.join(h.cwd, "original.png")] : undefined,
    }) + "))",
  } } : "Done", undefined, mode === "rejected" ? null : TEST_PNG);
  if (edit) await fs.writeFile(path.join(h.cwd, "original.png"), TEST_PNG);
  await h.manager.credentials.saveLogin(credential);
  const api = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected direct API request"));
  try {
    const result = await h.run("Generate a picture");
    expect(api).not.toHaveBeenCalled();
    expect(h.imageRequests).toEqual([{ url: edit ? "/v1/images/edits" : "/v1/images/generations", oauth: true }]);
    expect(h.requests.every(request => request.key !== "Bearer test-openai")).toBe(true);
    expect(result.provider).toBe("openai-codex");
    if (mode === "rejected") {
      expect(result.attachments).toHaveLength(0);
      return;
    }
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]).toMatchObject({ mimeType: "image/png", size: TEST_PNG.length, origin: "generated_image" });
    expect(result.files[0]?.content_sha256).toBe(sha256Hex(TEST_PNG));
  } finally {
    api.mockRestore();
  }
}, 20_000);

it("rejects stale question calls after disabling the tools without interrupting chat", async () => {
  const h = await questionFixture((_, n) => {
    if (n === 1) return "Ready";
    if (n === 2) return timeQuestion;
    if (n === 3) return { name: "request_user_input_async", arguments: { questions: [{ title: "Which size?" }] } };
    return "Complete";
  });
  await h.run("Start");
  h.config.CODEX_QUESTIONS_ENABLED = false;
  const sent = vi.fn();
  const result = await h.run("Continue", h.thread.id, {
    api: { sendMessage: sent } as never,
    steering: { open: async () => {}, pending: async () => [], applied: async () => {} },
  });
  expect(result.text).toBe("Complete");
  expect(sent).not.toHaveBeenCalled();
  expect((await h.repos.messages.listThread(h.thread.id)).map(row => row.role)).toEqual(["user", "user"]);
}, 20_000);

it.each(["OAuth", "API"])("updates both native question tools on resume (%s)", async mode => {
  const h = await fixture((_, n) => n % 2 ? listTools(String(n)) : "Done");
  if (mode === "OAuth") await h.manager.credentials.saveLogin(credential);
  for (const enabled of [true, false, true]) {
    h.config.CODEX_QUESTIONS_ENABLED = enabled;
    await h.run("List available tools");
    // The App Server preserves past tool lists and applies deltas on resume.
    const input = h.requests.at(-2)!.payload.input as Params[];
    const current = input.slice(input.findLastIndex(item => item.role === "assistant") + 1);
    const direct = JSON.stringify(current.filter(item => item.type === "additional_tools"));
    expect(direct.includes("request_user_input_async")).toBe(enabled);
    if (!enabled) expect(JSON.stringify(current)).toMatch(/no longer available.*functions\.request_user_input_async/);
    expect(inventory(h.requests.at(-1)!.payload).has("message_user__request_user_input")).toBe(enabled);
  }
}, 20_000);

it.each([false, true])("checks available native tools OAuth=%s", async oauth => {
  const h = await fixture((_, n) => n === 1 ? listTools("available") : "Ok");
  if (oauth) await h.manager.credentials.saveLogin(credential);
  const result = await h.run("List tools");
  expect(result.provider).toBe(oauth ? "openai-codex" : "openai");
  const names = inventory(h.requests.at(-1)!.payload);
  const tools = [...names].join(" ");
  expect(tools).toContain("exec_command");
  expect(tools).toContain("apply_patch");
  expect(tools).toContain("web__run");
  const direct = (h.requests[0].payload.input as Array<{ tools?: unknown }>)[0].tools;
  expect(JSON.stringify(direct) + tools).not.toContain("request_user_input");
  expect(JSON.stringify(direct)).toContain("send_message_to_user_async");
  expect(JSON.stringify(direct) + tools).not.toMatch(/collaboration|spawn_agent|list_agent_models|goals__|update_plan|create_goal|get_goal|update_goal/);
  expect(tools).toContain("browser_use__browser_open");
  expect(tools).toContain("audio__inspect_media");
  expect(tools).not.toMatch(/video_understanding|video_view|get_metadata/);
  const initial = JSON.stringify(h.requests[0].payload);
  expect(initial).toContain(`Current chat model: ${result.model}`);
  expect(initial).toContain("Only synthesize images or make generative edits on explicit request");
  expect(initial).toContain("assemble existing images locally by default");
  expect(initial).toContain("distinct works and give artist credits and source links in layout order");
  expect(initial).not.toContain("/generate-audio/SKILL.md");
  for (const name of CODEX_SKILLS.filter(name => name !== "generate-audio")) {
    expect(initial).toContain(`/${name}/SKILL.md`);
    const skill = await fs.readFile(path.join("skills", name, "SKILL.md"), "utf8");
    for (const [, tool] of skill.matchAll(/\btools\.([a-z_]+)/g)) {
      expect(names.has(tool), `${name} refers to missing Code Mode tool ${tool}`).toBe(true);
    }
  }
  for (const name of ["openai-docs", "skill-creator", "skill-installer"]) expect(initial).toContain(`/${name}/SKILL.md`);
  expect(initial.includes("/imagegen/SKILL.md")).toBe(oauth);
  expect(initial).not.toMatch(/video_understanding|video-understanding|video_view|get_metadata|video_read/);
  expect(tools.includes("image_gen__imagegen")).toBe(oauth);
  expect(tools.includes("images__generate_image")).toBe(!oauth);
  expect(initial.includes("Native Codex imagegen is available")).toBe(oauth);
  expect(initial.includes("images__generate_image")).toBe(!oauth);
}, 20_000);

it.each(["timeout", "user stop"])("interrupts an active native turn on %s and waits for termination", async reason => {
  const started = deferred<void>();
  const release = deferred<void>();
  const h = await fixture(async () => { started.resolve(); await release.promise; return "Too late"; });
  h.config.CODEX_TURN_TIMEOUT_MS = reason === "timeout" ? 2400 : 0;
  const run = h.run("Slow operation").then(() => null, error => error);
  try {
    await started.promise;
    if (reason !== "timeout") expect(await h.manager.abort(h.thread.id)).toBe(true);
    const error = await run;
    expect(error).toBeTruthy();
    if (reason === "timeout") expect(error.name).toBe("TimeoutError");
    expect(h.methods.filter(method => method === "turn/interrupt")).toHaveLength(1);
    expect(h.requests).toHaveLength(1);
    expect(await h.manager.abort(h.thread.id)).toBe(false);
  } finally {
    release.resolve();
    await run;
  }
}, 20_000);

it.each(["generate", "edit", "unscoped"])("uses the official Images API only for authorized API-only requests (%s)", async mode => {
  const references = mode === "edit" ? [{ path: "/original.png" }] : mode === "unscoped" ? [{ file_id: crypto.randomUUID() }] : [];
  const args = { prompt: "Blue square", references };
  const h = await fixture((_, n) => n === 1 ? { item: {
    type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_image", call_id: "image",
    input: "text(await tools.images__generate_image(" + JSON.stringify(args) + "))",
  } } : "Finished", TEST_PNG);
  const calls: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const api = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: init?.body });
    return Response.json({ data: [{ b64_json: TEST_PNG.toString("base64") }] });
  });
  try {
    const result = await h.run("Try creating an image");
    const blocked = mode === "unscoped";
    expect(result.events).toContainEqual(expect.objectContaining({
      type: "tool_execution_end", toolName: "generate_image", isError: blocked,
    }));
    expect(JSON.stringify({ events: result.events, context: h.requests.map(r => r.payload) })).not.toContain(h.config.OPENAI_API_KEY);
    if (blocked) {
      expect(calls).toEqual([]);
      expect(result.attachments).toHaveLength(0);
      return;
    }
    expect(calls).toHaveLength(1);
    const [{ url, headers, body }] = calls;
    expect(headers.get("authorization")).toBe("Bearer test-openai");
    if (mode === "edit") {
      expect(url).toBe("https://api.openai.com/v1/images/edits");
      expect(body).toBeInstanceOf(FormData);
      expect((body as FormData).get("model")).toBe("gpt-image-2.6-sunburst");
      expect((body as FormData).get("image[]")).toMatchObject({ type: "image/png", size: TEST_PNG.length });
    } else {
      expect(url).toBe("https://api.openai.com/v1/images/generations");
      expect(JSON.parse(String(body))).toEqual({ prompt: args.prompt, model: "gpt-image-2.6-sunburst" });
    }
    expect(result.files[0]?.content_sha256).toBe(sha256Hex(TEST_PNG));
    expect(result.attachments).toHaveLength(1);
  } finally {
    api.mockRestore();
  }
}, 20_000);

it("delivers a Codex async status without replacing its final answer", async () => {
  const h = await fixture((_, n) => n === 1 ? {
    name: "send_message_to_user_async", arguments: { message: "Still checking" },
  } : "Complete");
  const result = await h.run("Please check", h.thread.id, { origin: "web" });
  expect(result.text).toBe("Complete");
  expect((await h.repos.messages.latest(h.thread.id))?.text_plain).toBe("Still checking");
}, 20_000);

it.each(["OAuth", "429 retry", "invalid login", "refresh failure", "API first"])(
  "never bills the Images API on a ChatGPT turn or retry (%s)", async mode => {
    const h = await fixture((_, n) => {
      if (n === 1 && mode === "API first") return "Started";
      if (n === 1 && mode === "429 retry") return { status: 429 };
      if (n !== (mode === "429 retry" || mode === "API first" ? 2 : 1)) return "Done";
      return { item: {
        type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_image", call_id: "image",
        input: `
          const names = ALL_TOOLS.map(t => t.name)
          text(names)
          for (const name of ["images__generate_image", "image_gen__imagegen"]) {
            if (!names.includes(name)) {
              try { text(await tools[name]({prompt:"Blue square"})) } catch {}
            }
          }`,
      } };
    });
    if (mode === "API first") await h.run("Start without a login");
    await h.manager.credentials.saveLogin(credential);
    if (mode === "invalid login") await fs.writeFile(path.join(h.config.CODEX_AUTH_DIR, "auth.json"), "{invalid");
    if (mode === "refresh failure") h.manager.credentials.oauth = async () => { throw new Error("Token refresh failed"); };
    const api = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected external request"));
    try {
      const result = await h.run("Try creating an image");
      const native = mode === "OAuth" || mode === "API first";
      expect(result.provider).toBe(native ? "openai-codex" : "openai");
      const names = inventory(h.requests.at(-1)!.payload);
      expect(names.has("image_gen__imagegen")).toBe(native);
      expect(names.has("images__generate_image")).toBe(false);
      expect(h.imageRequests).toEqual([]);
      expect(result.events).not.toContainEqual(expect.objectContaining({ toolName: "generate_image" }));
      expect(result.attachments).toHaveLength(0);
      expect(api).not.toHaveBeenCalled();
    } finally {
      api.mockRestore();
    }
  }, 20_000);

it.each([
  ["collaboration", "spawn_agent", { task_name: "test_helper", message: "CHILD_CHECK" }],
  ["functions", "update_plan", { plan: [{ step: "Start", status: "in_progress" }] }],
  ["goals", "create_goal", { objective: "GOAL_CHECK" }],
] as const)("rejects direct calls to disabled %s.%s", async (namespace, name, args) => {
  const h = await fixture((_, n) => n === 1 ? { item: {
    type: "function_call", name, namespace, id: "fc_s", call_id: "call_s", arguments: JSON.stringify(args),
  } } : "Done");
  await h.manager.credentials.saveLogin(credential);
  const result = await h.run("Test the disabled tool");
  expect(result.text).toBe("Done");
  expect(h.requests).toHaveLength(2);
  const output = (h.requests[1].payload.input as Array<{ output?: string }>).at(-1)?.output;
  expect(output).toContain("unsupported call");
  expect(output).toContain(name);
  expect(result.events).not.toContainEqual(expect.objectContaining({ type: "tool_execution_start" }));
}, 20_000);

it("records an opaque preview for native view_image executed in Code Mode", async () => {
  const h = await fixture((_request, n) => n === 1 ? { item: {
    type: "custom_tool_call", name: "exec", namespace: "functions", id: "exec_image", call_id: "call_image",
    input: 'image(await tools.view_image({path:"scene.png"}))',
  } } : "Done", TEST_PNG);
  await fs.writeFile(path.join(h.cwd, "scene.png"), TEST_PNG);
  // The local CLI resolves paths under its temporary cwd instead of Modal's mount.
  const capture = ToolImages.prototype.fromPath;
  const translate = vi.spyOn(ToolImages.prototype, "fromPath").mockImplementation(function (this: ToolImages, file, signal) {
    return capture.call(this, file.replace(h.cwd + "/", "/home/user/workspace/"), signal);
  });
  const result = await h.run("Look at scene.png").finally(() => translate.mockRestore());
  expect(result.events).toContainEqual(expect.objectContaining({
    type: "tool_execution_end", toolName: "view_image", isError: false, imageIds: [expect.any(String)],
  }));
  expect(JSON.stringify(result.events)).not.toContain("base64");
  expect(h.repos.messages.liveToolImages.size).toBe(0);
}, 20_000);

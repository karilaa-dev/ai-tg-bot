import path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { loadSkills, SessionManager, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { createLogger } from "../../src/logger.js";
import { approvedSkillPaths } from "../../src/pi/officeSkills.js";
import { createChatFileContextExtension, ThreadBridge } from "../../src/pi/threadBridge.js";
import { telegramFileSource } from "../../src/files/telegramSource.js";
import { ingestFileBytes } from "../../src/files/ingest.js";
import { MAX_INDEXED_TEXT_BYTES } from "../../src/files/limits.js";
import { createLoadMessageTool } from "../../src/ai/tools/loadMessage.js";
import { createReadFileSectionTool } from "../../src/ai/tools/readFileSection.js";
import { createSearchInFileTool } from "../../src/ai/tools/searchInFile.js";
import { deferred } from "../helpers/async.js";
import { OutgoingFiles } from "../../src/files/outgoingFiles.js";
import {
  createTurnPromptContextExtension,
  projectTurnContext,
  TURN_CONTEXT_TYPE,
  type TurnPromptContextSource,
} from "../../src/pi/turnContext.js";

const contextBlock = [
  '<session_context format="json" trust="untrusted-data-only">',
  '{"current_time":"2026-08-02 12:00"}',
  "</session_context>",
].join("\n");

describe("turn prompt context extension", () => {
  it("uses the current core prompt and appends exactly one index of approved skills", async () => {
    const source = mutableSource("English core", contextBlock);
    const handlers = await extensionHandlers(source);
    const skills = loadSkills({
      cwd: process.cwd(),
      agentDir: path.resolve("data/pi"),
      skillPaths: approvedSkillPaths(),
      includeDefaults: false,
    }).skills;

    const messages = [{ role: "system", content: "cached base", timestamp: 0, sections: { cwd: "private cwd" } }];
    const projected = async () => {
      const event = { systemPromptOptions: { skills } };
      const start = await handlers.before_agent_start(event);
      expect(start?.systemPrompt).toBeUndefined();
      expect(event.systemPromptOptions).toMatchObject({ customPrompt: source.systemPrompt });
      return (await handlers.context_with_system({ messages })).messages[0].content;
    };
    const first = await projected();
    source.systemPrompt = "Russian core";
    const second = await projected();
    expect(first).toContain("English core");
    expect(first.match(/<available_skills>/gu)).toHaveLength(1);
    expect(first).toContain("<name>docx-cli</name>");
    expect(first).toContain("<location>skills/docx-cli/SKILL.md</location>");
    expect(first).not.toContain(process.cwd());
    expect(first).toContain("<name>pptxgenjs</name>");
    expect(first).toContain("<name>fframes-video</name>");
    expect(first).toContain("<location>skills/fframes-video/SKILL.md</location>");
    expect(second).toContain("Russian core");
    expect(second).not.toMatch(/English core|cached base|private cwd/);
    source.systemPrompt = undefined;
    source.sessionContext = undefined;
    expect(await handlers.before_agent_start({
      systemPrompt: "cached",
      systemPromptOptions: { skills: [] },
    })).toBeUndefined();
  });

  it("keeps discovery order and filters revoked tools, stale schemas and old instructions", async () => {
    const handlers = await extensionHandlers(mutableSource("Current policy", contextBlock));
    await handlers.before_agent_start({ systemPromptOptions: { skills: [] } });
    const read = { name: "read" }, removed = { name: "memo" }, search = { name: "search", description: "current" };
    const request = { role: "user", content: "Read a file", timestamp: 1 };
    const messages = [
      { role: "system", content: "Previous policy", toolsAdded: [read, removed, { name: "search", description: "stale" }] },
      request,
      { role: "system", content: "Previous permissions", toolsRemoved: [removed], timestamp: 2 },
      { role: "system", content: "", toolsAdded: [search], timestamp: 3 },
    ];
    expect((await handlers.context_with_system({ messages })).messages).toEqual([
      { role: "system", content: "Current policy", toolsAdded: [read], timestamp: 0 },
      request,
      { role: "system", content: "", toolsAdded: [search], timestamp: 3 },
    ]);
  });

  it("persists bounded snapshots and emits only changes, including explicit file removals", async () => {
    const manager = SessionManager.inMemory();
    const old = { id: "00000000-0000-4000-8000-000000000001", name: "old" };
    const kept = { id: "00000000-0000-4000-8000-000000000002", name: "keep" };
    const added = { id: "00000000-0000-4000-8000-000000000003", name: "new" };
    const anotherAdded = { id: "00000000-0000-4000-8000-000000000004", name: "also new" };
    const anotherOld = { id: "00000000-0000-4000-8000-000000000005", name: "also old" };
    const source = mutableSource("core", block({ current_time: "12:00", thread_title: "Old", files: [anotherOld, old, kept] }));
    const handlers = await extensionHandlers(source, manager);
    const event = { systemPromptOptions: { skills: [] } };
    const first = (await handlers.before_agent_start(event)).message;
    manager.appendCustomMessageEntry(first.customType, first.content, first.display, first.details);
    expect(JSON.parse(first.content.split("\n").slice(1, -1).join("\n"))).toMatchObject({ kind: "snapshot", thread_title: "Old" });
    expect(await handlers.before_agent_start(event)).toBeUndefined();
    source.sessionContext = block({ current_time: "12:01", files: [anotherAdded, kept, added] });
    const second = (await handlers.before_agent_start(event)).message;
    expect(JSON.parse(second.content.split("\n").slice(1, -1).join("\n"))).toEqual({
      kind: "update", set: { current_time: "12:01" }, unset: ["thread_title"], files: { upsert: [added, anotherAdded], remove: [old.id, anotherOld.id] },
    });
    expect(second.details.snapshot).toEqual({ current_time: "12:01", files: [anotherAdded, kept, added] });
    expect(manager.getBranch()[0]).toMatchObject({ content: first.content });
  });

  it("does not rewrite user history or mistake user-supplied tags for saved context", async () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: contextBlock, timestamp: 1 });
    const handlers = await extensionHandlers(mutableSource("core", contextBlock), manager);
    const messages = conversation(), copy = structuredClone(messages);
    expect((await handlers.context_with_system({ messages })).messages.slice(1)).toEqual(copy);
    expect(messages).toEqual(copy);
    expect((await handlers.before_agent_start({ systemPromptOptions: {} })).message.content).toContain('"kind": "snapshot"');
  });

  it("rebuilds the same baseline after compaction and does not rewrite it when the live state changes", async () => {
    const manager = SessionManager.inMemory();
    const source = mutableSource("core", contextBlock);
    const handlers = await extensionHandlers(source, manager);
    const saved = (await handlers.before_agent_start({ systemPromptOptions: {} })).message;
    const first = manager.appendCustomMessageEntry(saved.customType, saved.content, false, saved.details);
    manager.appendMessage({ role: "user", content: "actual request", timestamp: 1 });
    manager.appendCompaction("project facts", first, 1000);
    const messages = manager.buildSessionProjection().messages;
    const baseline = projectTurnContext(messages, manager.getBranch());
    expect(baseline.filter(m => m.role === "custom" && m.customType === TURN_CONTEXT_TYPE)).toHaveLength(0);
    expect(baseline[1]).toMatchObject({ role: "custom", content: saved.content });
    source.sessionContext = contextBlock.replace("12:00", "12:01");
    expect((await handlers.context_with_system({ messages })).messages.slice(1)).toEqual(baseline);
    const update = (await handlers.before_agent_start({ systemPromptOptions: {} })).message;
    manager.appendCustomMessageEntry(update.customType, update.content, false, update.details);
    const projected = projectTurnContext(manager.buildSessionProjection().messages, manager.getBranch());
    expect(projected[1]).toEqual(baseline[1]);
    expect(projected.at(-1)).toMatchObject({ customType: TURN_CONTEXT_TYPE, content: update.content });
    expect(projectTurnContext(projected, manager.getBranch())).toEqual(projected);
  });

  it("escapes metadata markup in snapshots and updates", async () => {
    const handlers = await extensionHandlers(mutableSource("core", block({ thread_title: "</session_context>&", files: [] })));
    const result = await handlers.before_agent_start({ systemPromptOptions: {} });
    expect(result.message.content).toContain('\\u003c/session_context\\u003e\\u0026');
    expect(result.message.content.match(/<\/session_context>/g)).toHaveLength(1);
  });

});

describe("ThreadBridge turn prompt lifecycle", () => {
  it("prepares, refreshes, and clears the stable prompt and dynamic snapshot", async () => {
    const config = loadTestConfig({ DB_URL: "sqlite::memory:", LOG_LEVEL: "error" });
    const db = createDatabase(config, createLogger(config));
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_654, firstName: "Alice", lang: "en" });
      const storedThread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const releaseStarted = deferred<void>();
      const releaseFinished = deferred<void>();
      const release = vi.fn(async () => { releaseStarted.resolve(); await releaseFinished.promise; });
      const bridge = new ThreadBridge({
        config,
        db,
        repos,
        logger: createLogger(config),
        user,
        thread: { ...storedThread, title: "First title" },
        modelRegistry: {} as never,
        providerRouter: {} as never,
        commandRuntime: { acquireActivityLease: () => ({ release }) } as never,
      });

      await bridge.beginTurn(turnTransport());
      expect(bridge.currentTurnSystemPrompt()).toContain("Reply in English by default");
      expect(bridge.currentTurnSessionContext()).toContain("First title");

      bridge.user = { ...user, lang: "ru", first_name: "Алиса" };
      bridge.thread = { ...storedThread, title: "Обновлённый заголовок" };
      await bridge.beginTurn(turnTransport());
      expect(bridge.currentTurnSystemPrompt()).toContain("Reply in Russian by default");
      expect(bridge.currentTurnSessionContext()).toContain("Обновлённый заголовок");

      bridge.holdCommandActivity();
      const dispose = vi.spyOn(bridge.officeValidation, "dispose").mockRejectedValue(new Error("cleanup unavailable"));
      const releasing = bridge.releaseCommandActivity();
      await releaseStarted.promise;
      let ended = false;
      const ending = bridge.endTurn().then(() => { ended = true; });
      await Promise.resolve();
      expect(ended).toBe(false);
      releaseFinished.resolve();
      await Promise.all([releasing, ending]);
      expect(dispose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(bridge.currentTurnSystemPrompt()).toBeUndefined();
      expect(bridge.currentTurnSessionContext()).toBeUndefined();
    } finally {
      await db.destroy();
    }
  });

  it("reuses acceptance visibility, admits current attachments, and checks source availability live", async () => {
    const config = loadTestConfig();
    const db = createDatabase(config);
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_699, firstName: "Scope", lang: "en" });
      const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const accepted = await repos.messages.insert({ threadId: thread.id, role: "user", content: { text: "accepted" }, textPlain: "accepted" });
      const file = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, name: "current.txt", type: "txt", size: 4, isInline: true, contentMd: "body" });
      await repos.files.setMessageId(file.id, accepted.id);
      const chain = vi.spyOn(repos.threads, "chain");
      const bridge = new ThreadBridge({ config, db, repos, user, thread, logger: createLogger(config), modelRegistry: {} as never, providerRouter: {} as never });
      await bridge.beginTurn({ ...turnTransport(), userMessageId: accepted.id, currentFileIds: [file.id] });
      const future = await repos.messages.insert({ threadId: thread.id, role: "user", content: { text: "future" }, textPlain: "future" });
      expect(bridge.currentTurnSessionContext()).toContain("current.txt");
      expect((await bridge.currentScope()).messageIds).not.toContain(future.id);
      expect((await bridge.currentScope()).fileIds).toContain(file.id);
      expect(chain).toHaveBeenCalledOnce();
      vi.spyOn(repos.files, "listRecoverableIds").mockResolvedValue([]);
      expect((await bridge.currentScope()).fileIds).not.toContain(file.id);
      expect(chain).toHaveBeenCalledOnce();
      await bridge.endTurn();
    } finally { await db.destroy(); }
  });

  it("keeps file bytes within one turn and rejects late, stale and cancelled reads", async () => {
    const config = loadTestConfig();
    const db = createDatabase(config);
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_700, firstName: "Files" });
      const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const file = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, name: "file.txt",
        type: "txt", size: 4, isInline: true, contentMd: "body", contentSha256: "first" });
      const bridge = new ThreadBridge({ config, db, repos, user, thread, logger: createLogger(config),
        modelRegistry: {} as never, providerRouter: {} as never });
      const value = (text: string) => ({ bytes: Buffer.from(text), size: text.length, mimeType: "text/plain", contentSha256: text,
        source: { transport: "test", connectionKey: "test", remoteKey: file.id, locator: {} } });
      const slow = deferred<ReturnType<typeof value>>();
      const read = vi.fn(async () => value("first")).mockReturnValueOnce(slow.promise);
      await bridge.beginTurn({ ...turnTransport(), resolveFile: read });
      const scope = vi.spyOn(bridge, "currentScope");
      const handlers = await inlineExtensionHandlers(createChatFileContextExtension(bridge));
      await handlers.context_with_system({ messages: conversation() });
      expect(scope).not.toHaveBeenCalled();
      const late = bridge.resolveFile(file);
      await bridge.endTurn();
      await bridge.beginTurn({ ...turnTransport(), resolveFile: read });
      slow.resolve(value("old"));
      await expect(late).rejects.toMatchObject({ name: "AbortError" });
      expect((await bridge.resolveFile(file)).contentSha256).toBe("first");
      expect((await bridge.resolveFile(file)).contentSha256).toBe("first");
      expect(read).toHaveBeenCalledTimes(2);
      await expect(bridge.resolveFile(file, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
      read.mockResolvedValueOnce(value("changed"));
      expect((await bridge.resolveFile({ ...file, content_sha256: "changed" })).contentSha256).toBe("changed");
      expect(read).toHaveBeenCalledTimes(3);

      const gate = deferred<ReturnType<typeof value>>();
      const controller = new AbortController();
      const blocked = vi.fn(() => gate.promise);
      await bridge.beginTurn({ ...turnTransport(), resolveFile: blocked, currentFileIds: [file.id] });
      const extension = await inlineExtensionHandlers(createChatFileContextExtension(bridge), undefined, controller.signal);
      const injecting = extension.context_with_system({ messages: [{ role: "user", content: `[[chat-file:${file.id}]]`, timestamp: 1 }] });
      await vi.waitFor(() => expect(blocked).toHaveBeenCalledWith(expect.objectContaining({ id: file.id }), controller.signal));
      controller.abort();
      await expect(injecting).resolves.toBeUndefined();
      gate.resolve(value("ignored"));
      await bridge.endTurn();
    } finally { await db.destroy(); }
  });

  it("clears an earlier snapshot and aborts when next-turn preparation fails", async () => {
    const config = loadTestConfig({ DB_URL: "sqlite::memory:", LOG_LEVEL: "error" });
    const db = createDatabase(config, createLogger(config));
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_655, firstName: "Alice", lang: "en" });
      const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const bridge = new ThreadBridge({
        config,
        db,
        repos,
        logger: createLogger(config),
        user,
        thread,
        modelRegistry: {} as never,
        providerRouter: {} as never,
      });

      await bridge.beginTurn(turnTransport());
      repos.threads.chain = async () => {
        throw new Error("context preparation failed");
      };

      await expect(bridge.beginTurn(turnTransport())).rejects.toThrow("context preparation failed");
      expect(bridge.currentTurnSystemPrompt()).toBeUndefined();
      expect(bridge.currentTurnSessionContext()).toBeUndefined();
    } finally {
      await db.destroy();
    }
  });

  it("keeps materialized attachment context after metadata and the user request", async () => {
    const config = loadTestConfig({ DB_URL: "sqlite::memory:", LOG_LEVEL: "error" });
    const db = createDatabase(config, createLogger(config));
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_656, firstName: "Alice", lang: "en" });
      const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const file = await repos.files.insertFile({
        userId: user.tg_id,
        threadId: thread.id,
        type: "txt",
        contentSha256: "abc123",
        mimeType: "text/markdown",
        name: "notes.md",
        size: 18,
        contentMd: "# Attachment body",
        summary: "Notes",
        isInline: true,
      });
      const bridge = new ThreadBridge({
        config,
        db,
        repos,
        logger: createLogger(config),
        user,
        thread,
        modelRegistry: {} as never,
        providerRouter: {} as never,
      });
      await bridge.beginTurn({ ...turnTransport(), currentFileIds: [file.id] });
      bridge.selectDurableContextFiles([file.id]);
      const turnHandlers = await extensionHandlers(bridge);
      const fileHandlers = await inlineExtensionHandlers(createChatFileContextExtension(bridge));
      const messages: AgentMessage[] = [{
        role: "user",
        content: [{ type: "text", text: `Review this [[chat-file:${file.id}]]` }],
        timestamp: 1,
      }];

      const metadata = (await turnHandlers.before_agent_start({ systemPromptOptions: {} })).message;
      const original = [...messages, { ...metadata, role: "custom", timestamp: 1 }];
      const withFile = await fileHandlers.context_with_system({ messages: original });
      expect(withFile.messages[1]).toBe(original[1]);
      expect(withFile.messages[0]).not.toBe(original[0]);
      expect(original[0].content).toHaveLength(1);
      const latest = withFile.messages[0] as AgentMessage;
      if (latest.role !== "user" || typeof latest.content === "string") throw new Error("unexpected content");
      expect(latest.content[0]).toEqual({ type: "text", text: `Review this [[chat-file:${file.id}]]` });
      expect(latest.content[1]?.type === "text" ? latest.content[1].text : "").toContain("# Attachment body");
      expect(withFile.messages[1].content).toContain("<session_context");
    } finally {
      await db.destroy();
    }
  });

  it.each([
    ["large.csv", "a,b\n".repeat(MAX_INDEXED_TEXT_BYTES / 4 + 1), null],
    ["wide.csv", ",".repeat(3_000), null],
    ["large.txt", "x".repeat(MAX_INDEXED_TEXT_BYTES + 1), null],
    ["proposal.docx", "PK\x03\x04word/document.xml", "docx-cli"],
    ["Review.PPTX", "PK\x03\x04ppt/presentation.xml", "pptx-edit"],
    ["Sales.xlsx", "PK\x03\x04xl/workbook.xml", "xlsx"],
  ])("routes source-only %s through sandbox metadata and inspection guidance", async (name, content, skill) => {
    const config = loadTestConfig();
    const db = createDatabase(config);
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_659, lang: "en" });
      const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const file = await ingestFileBytes({ config, repo: repos.files, userId: user.tg_id, threadId: thread.id, name, bytes: Buffer.from(content) });
      const message = await repos.messages.insert({ threadId: thread.id, role: "user", kind: "file", content: {}, textPlain: `Inspect [[chat-file:${file.fileId}]]` });
      await repos.files.setMessageId(file.fileId, message.id);
      await repos.files.rememberTelegramObservation(file.fileId, telegramFileSource({ fileId: "source-only-text" }), {
        direction: "inbound", mediaKind: "document", telegramMessageId: 7,
        refs: [{ fileId: "source-only-text", size: Buffer.byteLength(content), primary: true }],
      });
      const bridge = new ThreadBridge({ config, db, repos, logger: createLogger(config), user, thread, modelRegistry: {} as never, providerRouter: {} as never });
      await bridge.beginTurn({ ...turnTransport(), currentFileIds: [file.fileId] });
      expect(bridge.currentTurnSessionContext()).toMatch(/"mode":\s*"sandbox source"/u);
      if (skill) expect(bridge.currentTurnSessionContext()).toContain("inspect_office_file");
      const resolveFile = vi.spyOn(bridge, "resolveFile");
      const input = { config, db, repos, user, thread, resolveFile, selectContextFiles: (ids: string[]) => bridge.selectContextFiles(ids) };
      const loaded = await createLoadMessageTool(input).execute({ message_id: message.id, file_ids: [file.fileId] });
      expect(loaded).toMatchObject({
        files: [expect.objectContaining({ source_only: true, recommended_tool: skill ? "inspect_office_file" : "materialize_chat_files" })],
        sandbox_file_ids: [file.fileId], materialized_file_ids: [],
      });
      const handlers = await inlineExtensionHandlers(createChatFileContextExtension(bridge));
      const result = await handlers.context_with_system({ messages: [{ role: "user", content: message.text_plain, timestamp: 1 }] });
      const context = JSON.stringify(result.messages);
      expect(context).toContain("materialize_chat_files");
      if (skill) {
        expect(context).toContain(skill);
        expect(context).toContain("inspect_office_file");
      } else {
        expect(context).toContain("sandbox");
        expect(context).not.toContain("docx");
      }
      expect(resolveFile).not.toHaveBeenCalled();
      const responses = [
        await createSearchInFileTool(input).execute({ file_id: file.fileId, query: "needle", limit: 1 }),
        await createReadFileSectionTool(input).execute({ file_id: file.fileId, chunk_index: 0, count: 1 }),
      ];
      for (const response of responses) {
        expect(response).toMatchObject({ error: "sandbox_required", message: expect.stringContaining("materialize_chat_files") });
        if (skill) expect(JSON.stringify(response)).toContain("inspect_office_file");
        else expect(JSON.stringify(response)).not.toMatch(/PDF|DOCX|docx/u);
      }
      await bridge.endTurn();
    } finally { await db.destroy(); }
  });

  it("keeps audio and video as metadata without downloading them again for model context", async () => {
    const config = loadTestConfig();
    const db = createDatabase(config);
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_658, lang: "en" });
      const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const file = await repos.files.insertFile({
        userId: user.tg_id, threadId: thread.id, type: "audio", extractionStatus: "source_only",
        mimeType: "audio/ogg", name: "voice.ogg", size: 100, isInline: false,
      });
      await repos.files.rememberTelegramObservation(file.id, telegramFileSource({ fileId: "voice-source" }), {
        direction: "inbound", mediaKind: "voice", telegramMessageId: 5,
        refs: [{ fileId: "voice-source", size: 100, primary: true }],
      });
      const video = await repos.files.insertFile({
        userId: user.tg_id, threadId: thread.id, type: "other", extractionStatus: "source_only",
        mimeType: "video/mp4", name: "movie.mp4", size: 100, isInline: false,
      });
      await repos.files.rememberTelegramObservation(video.id, telegramFileSource({ fileId: "video-source" }), {
        direction: "inbound", mediaKind: "document", telegramMessageId: 6,
        refs: [{ fileId: "video-source", size: 100, primary: true }],
      });
      const bridge = new ThreadBridge({ config, db, repos, logger: createLogger(config), user, thread, modelRegistry: {} as never, providerRouter: {} as never });
      await bridge.beginTurn({ ...turnTransport(), currentFileIds: [file.id, video.id] });
      const resolve = vi.spyOn(bridge, "resolveFile");
      const handlers = await inlineExtensionHandlers(createChatFileContextExtension(bridge));
      const messages: AgentMessage[] = [{ role: "user", content: `Help me plan tomorrow. [[chat-file:${file.id}]] [[chat-file:${video.id}]]`, timestamp: 1 }];
      const result = await handlers.context_with_system({ messages });
      expect(JSON.stringify(result.messages)).toContain("Reuse the transcript");
      expect(JSON.stringify(result.messages)).toContain(`Video attachment #${video.id}. Use video_view`);
      expect(JSON.stringify(result.messages)).toContain(JSON.stringify(`file_id: "${file.id}"`).slice(1, -1));
      expect(JSON.stringify(result.messages)).not.toContain("docx");
      expect(resolve).not.toHaveBeenCalled();
      await bridge.endTurn();
    } finally { await db.destroy(); }
  });

  it("materializes a sourceless attachment from current-turn memory", async () => {
    const config = loadTestConfig({ DB_URL: "sqlite::memory:", LOG_LEVEL: "error" });
    const db = createDatabase(config, createLogger(config));
    await db.initialize();
    try {
      const repos = createRepos(db.db, db.search);
      const user = await repos.users.ensure({ tgId: 987_657, firstName: "Alice", lang: "en" });
      const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
      const bytes = Buffer.from("current-turn-image");
      const file = await repos.files.insertFile({
        userId: user.tg_id,
        threadId: thread.id,
        type: "image",
        name: "browser-screenshot.png",
        size: bytes.length,
        mimeType: "image/png",
        isInline: false,
      });
      const bridge = new ThreadBridge({
        config,
        db,
        repos,
        logger: createLogger(config),
        user,
        thread,
        modelRegistry: {} as never,
        providerRouter: {} as never,
      });
      await bridge.beginTurn(turnTransport());
      bridge.outgoingFiles = new OutgoingFiles({ config, repos, user, thread }, [{
        fileId: file.id,
        type: "image",
        name: file.name,
        mimeType: "image/png",
        data: bytes,
        size: bytes.length,
        inline: false,
        card: `[[chat-file:${file.id}]]`,
      }]);
      bridge.selectContextFiles([file.id]);
      const handlers = await inlineExtensionHandlers(createChatFileContextExtension(bridge));
      const messages: AgentMessage[] = [{
        role: "user",
        content: [{ type: "text", text: `Inspect [[chat-file:${file.id}]]` }],
        timestamp: 1,
      }];

      const result = await handlers.context_with_system({ messages });
      const latest = result.messages[0] as AgentMessage;
      if (latest.role !== "user" || typeof latest.content === "string") throw new Error("unexpected content");
      expect(latest.content.at(-1)).toEqual({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: "image/png",
      });
      await expect(repos.files.listSources(file.id)).resolves.toEqual([]);
    } finally {
      await db.destroy();
    }
  });
});

function mutableSource(
  systemPrompt: string | undefined,
  sessionContext: string | undefined,
): TurnPromptContextSource & { systemPrompt?: string; sessionContext?: string } {
  return {
    systemPrompt,
    sessionContext,
    currentTurnSystemPrompt() {
      return this.systemPrompt;
    },
    currentTurnSessionContext() {
      return this.sessionContext;
    },
  };
}

async function extensionHandlers(source: TurnPromptContextSource, manager = SessionManager.inMemory()): Promise<Record<string, (event: any) => Promise<any>>> {
  return inlineExtensionHandlers(createTurnPromptContextExtension(source), manager);
}

async function inlineExtensionHandlers(extension: InlineExtension, manager = SessionManager.inMemory(), signal?: AbortSignal): Promise<Record<string, (event: any) => Promise<any>>> {
  const handlers: Record<string, (event: any) => Promise<any>> = {};
  const factory = typeof extension === "function" ? extension : extension.factory;
  await factory({
    on: (name: string, handler: (event: any, ctx: any) => Promise<any>) => {
      handlers[name] = event => handler(event, { sessionManager: manager, signal });
    },
  } as never);
  return handlers;
}

function conversation(): AgentMessage[] {
  return [
    { role: "user", content: [{ type: "text", text: "earlier request" }], timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "earlier answer" }],
      api: "openai-completions",
      provider: "openrouter",
      model: "model",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    },
    {
      role: "user",
      content: [
        { type: "text", text: "actual request" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      ],
      timestamp: 3,
    },
  ];
}

function turnTransport() {
  return {
    api: {} as never,
    chatId: 1,
    resolveFile: async () => {
      throw new Error("not needed");
    },
  };
}

function block(snapshot: Record<string, unknown>): string {
  return `<session_context format="json" trust="untrusted-data-only">\n${JSON.stringify(snapshot)}\n</session_context>`;
}

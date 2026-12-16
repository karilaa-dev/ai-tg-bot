import { OUTGOING_BUFFER_BYTES } from "../../src/files/outgoingBuffers.js";
import { InputFile } from "grammy";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localCodex } from "../helpers/localCodex.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { loadTestConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { testTools } from "../helpers/codexTools.js";
import { CodexRuntimeManager } from "../../src/codex/runtime.js";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import { testOutgoingFiles } from "../helpers/outgoingFiles.js";
import type { ToolBuildInput } from "../../src/ai/tools/types.js";
import type { SandboxCommandRequest } from "../../src/sandbox/types.js";
import { createPrepareResponseTool } from "../../src/ai/tools/prepareResponse.js";
import { messageView } from "../../src/web/message-view.js";
import { validateOpenUi } from "../../src/openui/validate.js";
import { threadChainScope } from "../../src/memory/retrieval.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe("prepare_response", () => {
  it("ignores OpenUI on Telegram and rejects direct execution bypasses", async () => {
    const { input } = await setup();
    const tool = testTools({ buildInput: () => input }).find(tool => tool.name === "prepare_response")!;
    expect(JSON.stringify(tool.parameters)).toContain("openui"); // Shared between clients on resume.
    const openui = 'root = Stack([Text("UI")])';
    const bypass = await createPrepareResponseTool(input).execute({ text: "Fallback", openui });
    expect(bypass).toMatchObject({ completed: false, error: expect.stringContaining("messages sent from the website") });
    expect(input.responseDraft?.text).toBe("");
    const accepted = await finish(input, { text: "Fallback", openui });
    expect(accepted.details).toMatchObject({ text: "Fallback", completed: true });
    expect(accepted.details).not.toHaveProperty("openui");
  });

  it("requires fallback text and rejects malformed UI before completing a web response", async () => {
    const { input } = await setup("web");
    const tool = testTools({ buildInput: () => input }).find(tool => tool.name === "prepare_response")!;
    expect(JSON.stringify(tool.parameters)).toContain("openui");
    expect((await finish(input, { openui: 'root = Stack([Text("UI")])' })).details)
      .toMatchObject({ completed: false, error: expect.stringContaining("accompanying answer") });
    expect((await finish(input, { text: "Fallback", openui: "root = Stack([root])" })).details)
      .toMatchObject({ completed: false });
    expect((await finish(input, { text: "Fallback" })).details).toMatchObject({ completed: true, text: "Fallback" });
  });

  it("persists the answer's OpenUI language through inference independently of the account language", async () => {
    const openui = 'root = Stack([Card("Plan", [Text("A useful plan"), Button("Expand", "Expand this plan")])])';
    const { input, runtime, contexts } = await setupCodex([{ name: "prepare_response", arguments: { text: "A useful plan", openui, openui_language: "en" } }], "A useful plan", "web");
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, user: { ...input.user, lang: "ru", stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Make a plan", codex: { runtime: async () => runtime }, t: key => key,
    });
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    const assistant = messages.find(message => message.role === "assistant")!;
    expect(assistant.text_plain).toBe("A useful plan");
    expect(messageView(assistant, [])).toMatchObject({ text: "A useful plan", openui: validateOpenUi(openui), openuiLanguage: "en" });
    expect(JSON.parse(assistant.content_json).openuiLanguage).toBe("en");
    expect(JSON.stringify(send.mock.calls)).toContain("A useful plan");
    expect(JSON.stringify(send.mock.calls)).not.toContain("Stack(");
    expect(JSON.stringify(send.mock.calls)).not.toContain("openui");
    expect(JSON.stringify(contexts[1]?.payload.input)).toContain("function_call_output");
  });

  it("keeps a Telegram-origin inference text-only even when a model supplies web UI", async () => {
    const openui = 'root = Stack([Text("UI")])';
    const { input, runtime, contexts } = await setupCodex([{ name: "prepare_response", arguments: { text: "Plain answer", openui } }], "Plain answer");
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Continue from the website", codex: { runtime: async () => runtime }, t: key => key,
    });
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    const assistant = messages.find(message => message.role === "assistant")!;
    expect(assistant.text_plain).toBe("Plain answer");
    expect(messageView(assistant, []).openui).toBeUndefined();
    expect(JSON.stringify(contexts[1]?.payload.input)).toContain("function_call_output");
  });

  it("prepares with two workers, registers requested order, retains bytes and durable sources, and stages them", async () => {
    const { input, read } = await setup();
    let active = 0;
    let peak = 0;
    const original = read.getMockImplementation()!;
    read.mockImplementation(async (request) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, request.virtualPath === "/a.stl" ? 25 : 1));
      try { return await original(request); } finally { active--; }
    });
    const result = await finish(input, { text: "Ready", files: [{ path: "/a.stl" }, { path: "/b.stl" }, { path: "/c.stl" }] });
    expect(result.isError).toBe(false);
    expect(peak).toBe(2);
    expect(input.outgoingFiles!.items.map((file) => file.sourceVirtualPath)).toEqual(["/a.stl", "/b.stl", "/c.stl"]);
    for (const attachment of input.outgoingFiles!.items) {
      expect((await input.repos.files.listSources(attachment.fileId)).map(source => source.transport)).toEqual(expect.arrayContaining(["local", "modal"]));
    }
    expect(input.outgoingFiles!.items.filter((file) => file.data).length).toBeGreaterThanOrEqual(2);
    expect(input.outgoingFiles!.buffers.snapshot().peakBufferedBytes).toBeLessThanOrEqual(OUTGOING_BUFFER_BYTES);
    expect(result.details).toMatchObject({ completed: true, text: "Ready" });
  });

  it.each(["prepare_response", "create_file", "retain_drafts", "failed replacement"])("invalidates a staged image card after %s", async change => {
    const { input, read } = await setup("web");
    const files = [{ path: "/photo.jpg" }];
    await finish(input, { files });
    const id = input.outgoingFiles!.ready[0].fileId;
    const openui = 'root = Stack([Image("file:' + id + '","Photo","")])';
    expect((await finish(input, { text: "Fallback", openui })).details).toMatchObject({ completed: true });
    await finish(input, { files: [{ path: "/other.stl" }] });
    expect(input.responseDraft?.openui).toBeTruthy();
    if (change === "create_file") {
      await testTools({ buildInput: () => input }).find(tool => tool.name === change)!.execute("replace", files[0]);
    } else if (change === "retain_drafts") {
      await finish(input, { retain_drafts: ["/photo.jpg"] });
    } else {
      if (change === "failed replacement") read.mockRejectedValueOnce(new Error("missing"));
      await finish(input, { files });
    }
    expect(input.responseDraft).toEqual({ text: "Fallback" });
  });

  it("reserves the last slot before loading direct bytes and frees it after failure", async () => {
    const { input } = await setup();
    await finish(input, { files: Array.from({ length: 24 }, (_, index) => ({ path: "/" + index + ".stl" })) });
    const queue = input.outgoingFiles!;
    let fail!: () => void;
    const wait = new Promise<never>((_, reject) => { fail = () => reject(new Error("export failed")); });
    const first = queue.bytes(() => wait);
    const load = vi.fn(async () => { throw new Error("unexpected export"); });
    await expect(queue.bytes(load)).rejects.toThrow("limit");
    expect(load).not.toHaveBeenCalled();
    fail();
    await expect(first).rejects.toThrow("export failed");
    expect((await finish(input, { files: [{ path: "/last.stl" }] })).isError).toBe(false);
  });

  it("reserves capacity and rejects duplicate normalized paths before any exports", async () => {
    const { input, read } = await setup();
    await finish(input, { files: Array.from({ length: 25 }, (_, index) => ({ path: `/${index}.stl` })) });
    read.mockClear();
    expect((await finish(input, { files: [{ path: "/new.stl" }] })).details).toMatchObject({ completed: false, error: expect.stringContaining("limit") });
    expect(read).not.toHaveBeenCalled();
    expect((await finish(input, { files: [{ path: "/0.stl" }, { path: "/home/user/workspace/0.stl" }] })).details).toMatchObject({ completed: false, error: expect.stringContaining("unique") });
    expect(input.outgoingFiles!.ready).toHaveLength(24);
    expect(input.outgoingFiles!.unresolved).toMatchObject([{ path: "/0.stl" }]);
    expect(read).not.toHaveBeenCalled();
    expect((await finish(input, { files: [{ path: "/0.stl" }] })).isError).toBe(false);
    expect(input.outgoingFiles!.items).toHaveLength(25);
  });

  it("retains partial successes and repairs a failed earlier slot without re-exporting successes", async () => {
    const { input, read } = await setup();
    read.mockRejectedValueOnce(new Error("missing STL"));
    const partial = await finish(input, { files: [{ path: "/a.stl" }, { path: "/b.stl" }] });
    expect(partial.isError).toBe(true);
    expect(partial.details).toMatchObject({ completed: false, prepared: [{ path: "/b.stl" }], errors: [{ path: "/a.stl" }] });
    const successfulId = input.outgoingFiles!.items[0]!.fileId;
    const incomplete = await finish(input, { text: "Done" });
    expect(incomplete.isError).toBe(true);
    expect(incomplete.details).toMatchObject({ completed: false, errors: [{ path: "/a.stl", error: expect.stringContaining("missing STL") }] });
    const unrelated = await finish(input, { files: [{ path: "/c.stl" }] });
    expect(unrelated.isError).toBe(true);
    expect(unrelated.details).toMatchObject({ completed: false, prepared: [{ path: "/c.stl" }], errors: [{ path: "/a.stl" }] });
    const repaired = await finish(input, { files: [{ path: "/home/user/workspace/a.stl" }] });
    expect(repaired.isError).toBe(false);
    expect(input.outgoingFiles!.items.map((file) => file.sourceVirtualPath)).toEqual(["/a.stl", "/b.stl", "/c.stl"]);
    expect(input.outgoingFiles!.items[1]!.fileId).toBe(successfulId);
    expect(read.mock.calls.filter(([request]) => request.virtualPath === "/b.stl")).toHaveLength(1);
  });

  it("keeps a failed replacement unresolved until its new revision is prepared", async () => {
    const { input, read } = await setup();
    await input.outgoingFiles!.workspace([{ path: "/a.stl" }]);
    const oldId = input.outgoingFiles!.items[0]!.fileId;
    read.mockRejectedValueOnce(new Error("replacement not ready"));
    await finish(input, { files: [{ path: "/a.stl" }] });
    expect(input.outgoingFiles!.items[0]!.fileId).toBe(oldId);
    expect(input.outgoingFiles!.ready).toEqual([]);
    expect((await threadChainScope(input.repos, input.thread)).fileIds).not.toContain(oldId);
    expect((await finish(input, { text: "Done" })).details).toMatchObject({ completed: false, errors: [{ path: "/a.stl" }] });
    expect((await finish(input, { files: [{ path: "/a.stl" }] })).isError).toBe(false);
    expect(input.outgoingFiles!.ready).toHaveLength(1);
    expect(await input.repos.files.get(oldId)).toBeUndefined();
  });

  it("keeps explicit text and web visuals in details without echoing them into model history", async () => {
    const { input } = await setup("web");
    const openui = 'root = Stack([Text("Plan")])';
    const result = await finish(input, { text: "A useful plan", openui, files: [{ path: "/report.stl" }] });
    const ids = input.outgoingFiles!.ready.map(file => file.fileId);
    expect(result.details).toMatchObject({ completed: true, text: "A useful plan", openui, file_ids: ids });
    expect(result.content).toEqual([{ type: "inputText", text: JSON.stringify({ completed: true, file_ids: ids }) }]);
    const inherited = await finish(input, {});
    expect(JSON.stringify(inherited.content)).toContain("A useful plan");
  });

  it.each([
    { retry: {}, expected: "Ready to print" },
    { retry: { text: "Revised final text" }, expected: "Revised final text" },
    { retry: { text: "" }, expected: "" },
  ])("keeps the latest explicit text across file-only retries: $expected", async ({ retry, expected }) => {
    const { input, read } = await setup();
    read.mockRejectedValueOnce(new Error("missing STL"));
    const partial = await finish(input, { text: " Ready to print ", files: [{ path: "/a.stl" }, { path: "/b.stl" }] });
    expect(partial.isError).toBe(true);
    const incomplete = await finish(input, { ...retry, files: [{ path: "/c.stl" }] });
    expect(incomplete.isError).toBe(true);
    const repaired = await finish(input, { files: [{ path: "/a.stl" }] });
    expect(repaired.isError).toBe(false);
    expect(repaired.details).toMatchObject({ completed: true, text: expected });
    expect(read.mock.calls.filter(([request]) => request.virtualPath === "/b.stl")).toHaveLength(1);
  });

  it("reserves failed slots so other files cannot exhaust their repair capacity", async () => {
    const { input, read } = await setup();
    read.mockRejectedValueOnce(new Error("missing first"));
    await finish(input, { files: Array.from({ length: 25 }, (_, index) => ({ path: `/${index}.stl` })) });
    read.mockClear();
    expect((await finish(input, { files: [{ path: "/extra.stl" }] })).details)
      .toMatchObject({ completed: false, error: expect.stringContaining("limit") });
    await expect(input.outgoingFiles!.bytes(async () => ({ name: "browser.pdf", bytes: Buffer.alloc(1) })))
      .rejects.toThrow("limit");
    expect(read).not.toHaveBeenCalled();
    expect((await finish(input, { files: [{ path: "/0.stl" }] })).isError).toBe(false);
    expect(input.outgoingFiles!.items).toHaveLength(25);
  });

  it("cancels preparation without queuing files or terminating successfully", async () => {
    const { input, read } = await setup();
    const controller = new AbortController();
    read.mockImplementation(async () => { controller.abort(new Error("cancelled")); throw controller.signal.reason; });
    await expect(finish(input, { files: [{ path: "/a.stl" }, { path: "/b.stl" }] }, controller.signal)).rejects.toThrow("cancelled");
    expect(input.outgoingFiles!.items).toEqual([]);
    expect(input.outgoingFiles!.buffers.snapshot().bufferedBytes).toBe(0);
  });

  it("repairs a prepare_response slot through create_file without changing queue order", async () => {
    const { input, read } = await setup();
    read.mockRejectedValueOnce(new Error("missing first file"));
    await finish(input, { files: [{ path: "/first.stl" }, { path: "/second.stl" }] });
    const tools = testTools({ buildInput: () => input });
    const create = tools.find((tool) => tool.name === "create_file")!;
    await create.execute("extra", { path: "/third.stl" }, undefined);
    await create.execute("repair", { path: "/first.stl" }, undefined);
    expect(input.outgoingFiles!.items.map((file) => file.sourceVirtualPath)).toEqual(["/first.stl", "/second.stl", "/third.stl"]);
    const result = await finish(input, { text: "Ready" });
    expect(result.isError).toBe(false);
    expect(read.mock.calls.filter(([request]) => request.virtualPath === "/second.stl")).toHaveLength(1);
  });

  it("releases prepared successes if another worker is cancelled before registration", async () => {
    const { input, read } = await setup();
    const original = read.getMockImplementation()!;
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    read.mockImplementation(async (request) => {
      if (request.virtualPath === "/second.stl") {
        await gate;
        controller.signal.throwIfAborted();
      }
      return original(request);
    });
    const result = finish(input, { files: [{ path: "/first.stl" }, { path: "/second.stl" }] }, controller.signal);
    const rejected = expect(result).rejects.toThrow("cancelled");
    try {
      await vi.waitFor(async () => expect(await input.repos.files.listForThreads([input.thread.id])).toHaveLength(1));
    } finally {
      controller.abort(new Error("cancelled"));
      release();
    }
    await rejected;
    expect(input.outgoingFiles!.items).toEqual([]);
    expect(input.outgoingFiles!.buffers.snapshot().bufferedBytes).toBe(0);
    await vi.waitFor(async () => expect(await input.repos.files.listForThreads([input.thread.id])).toEqual([]));
  });

  it("removes abandoned files and sources at turn end while retaining confirmed and ambiguous sends", async () => {
    const { input, runtime } = await setupCodex([], "");
    const queue = runtime.bridge.outgoingFiles;
    await queue.workspace(["abandoned", "confirmed", "unknown", "rejected"].map((name) => ({ path: `/${name}.stl` })));
    const [abandoned, confirmed, unknown, rejected] = queue.items;
    const generated = await queue.bytes(async () => ({ name: "generated.png", bytes: Buffer.from("image"), origin: "generated_image", summary: "Generated" }));
    const browser = await queue.bytes(async () => ({ name: "browser.png", bytes: Buffer.from("screenshot") }));
    // An acknowledged send must survive even if its metadata could not be saved.
    confirmed!.telegramDelivery = { messageId: 55, fileId: null, fileUniqueId: null };
    unknown!.telegramDeliveryUnknown = true;
    rejected!.telegramDeliveryFailure = "telegram_rejected";
    const remove = vi.spyOn(input.repos.files, "deleteFileIfUnattached");

    await runtime.bridge.endTurn();
    await runtime.bridge.endTurn();

    expect(remove).toHaveBeenCalledTimes(4);
    for (const file of [abandoned!, rejected!, generated, browser]) {
      expect(await input.repos.files.get(file.fileId)).toBeUndefined();
      expect(await input.repos.files.listSources(file.fileId)).toEqual([]);
    }
    for (const file of [confirmed!, unknown!]) {
      expect(await input.repos.files.get(file.fileId)).toBeDefined();
      expect((await input.repos.files.listSources(file.fileId)).map(source => source.transport)).toEqual(expect.arrayContaining(["local", "modal"]));
    }
    expect(queue.buffers.snapshot().bufferedBytes).toBe(0);
    expect(queue.items).toEqual([]);
  });

  it.each(["web", "telegram"] as const)("accepts a normal final message after tool use on %s", async origin => {
    const { input, runtime, contexts, calls } = await setupCodex([
      { name: "search_thread", arguments: { query: "tools", limit: 1 } },
    ], "A direct reply", origin);
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, origin, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Which tools are available?", codex: { runtime: async () => runtime }, t: key => key,
    });
    expect(JSON.stringify(contexts[0])).toContain("search_thread");
    expect(calls()).toBe(2);
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    expect(messages.filter(message => message.role === "assistant")).toMatchObject([{ text_plain: "A direct reply", codex_turn_id: expect.any(String) }]);
    // Telegram may also send a separate progress message.
    expect(send.mock.calls.filter(args => JSON.stringify(args).includes("A direct reply"))).toHaveLength(1);
  });

  it("persists final text against the Codex turn so forks retain a complete exchange", async () => {
    const { input, runtime } = await setupCodex([{ name: "prepare_response", arguments: { text: "Draft" } }], "Persisted final");
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Complete this", codex: { runtime: async () => runtime }, t: (key) => key,
    });
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    const assistant = messages.find((message) => message.role === "assistant")!;
    expect(assistant.text_plain).toBe("Persisted final");
    expect(assistant.codex_turn_id).toBeTruthy();
    expect(assistant.codex_turn_id).toBe(messages[0]!.codex_turn_id);
    expect(JSON.stringify(send.mock.calls)).toContain("Persisted final");
  });

  it("delivers one attachment and clean prose even if Codex repeats an old file marker", async () => {
    const marker = "[[chat-file:d15a9ac0-4791-4f73-9487-a855f08b76ca]]";
    const { input, runtime, contexts } = await setupCodex([
      { name: "create_file", arguments: { path: "/model.stl", caption: "Model" } },
    ], `Ready\n\n${marker}`, "web");
    const sendRichMessage = vi.fn(async () => ({ message_id: 7 }));
    const sendDocument = vi.fn(async () => ({ message_id: 8, document: { file_id: "stl" } }));
    const onDraft = vi.fn();
    await runTurn({ ...input, origin: "web", user: { ...input.user, stream_mode: 1 }, logger: input.logger!,
      api: { raw: { sendRichMessage, editMessageText: async () => true }, sendDocument, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Send the model", codex: { runtime: async () => runtime }, t: key => key, onDraft,
    });
    expect(JSON.stringify(contexts.at(-1))).not.toContain("[[chat-file:");
    expect(JSON.stringify(onDraft.mock.calls)).not.toContain("[[chat-file:");
    expect(JSON.stringify(sendRichMessage.mock.calls)).toContain("Ready");
    expect(JSON.stringify(sendRichMessage.mock.calls)).not.toContain("[[chat-file:");
    expect(sendDocument).toHaveBeenCalledOnce();
    const rows = await input.repos.messages.listForThreadChain([input.thread]);
    const assistant = rows.find(message => message.role === "assistant")!;
    expect(assistant.text_plain).toEqual("Ready");
    expect(assistant.content_json).not.toContain("[[chat-file:");
    expect(await input.repos.files.listForMessage(assistant.id)).toHaveLength(1);
  });

  it("mirrors a web collage to Telegram as an unmodified photo upload with a separate credits document", async () => {
    const { input, runtime, contexts } = await setupCodex([
      { name: "prepare_response", arguments: { files: [{ path: "/collage.jpg" }, { path: "/credits.txt" }] } },
    ], "Ready", "web");
    const sendPhoto = vi.fn(async () => ({ message_id: 8, photo: [{ file_id: "collage" }] }));
    const sendDocument = vi.fn(async () => ({ message_id: 9, document: { file_id: "credits" } }));
    await runTurn({ ...input, origin: "web", user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: async () => ({ message_id: 7 }), editMessageText: async () => true },
        sendPhoto, sendDocument, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Create a collage", codex: { runtime: async () => runtime }, t: key => key,
    });
    expect(JSON.stringify(contexts[0].payload.input)).toContain("Send finished images including collages as photos");
    expect(sendPhoto).toHaveBeenCalledOnce();
    expect(sendPhoto).toHaveBeenCalledWith(input.user.tg_id, new InputFile(Buffer.from([255, 216, 255, 224, 0]), "collage.jpg"), expect.any(Object), undefined);
    expect(sendDocument).toHaveBeenCalledOnce();
    expect(sendDocument).toHaveBeenCalledWith(input.user.tg_id, expect.objectContaining({ filename: "credits.txt" }), expect.any(Object), undefined);
  });

  it("persists and sends retained text before files after repair through create_file", async () => {
    const { input, runtime, read, calls } = await setupCodex([
      { name: "prepare_response", arguments: { text: "Ready to print", files: [{ path: "/model.stl" }, { path: "/model.final.png" }] } },
      { name: "create_file", arguments: { path: "/model.stl" } },
      { name: "prepare_response", arguments: {} },
    ], "Ready to print");
    read.mockRejectedValueOnce(new Error("missing STL"));
    const sent: string[] = [];
    await runTurn({ ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: {
        raw: { sendRichMessage: async (message: unknown) => {
          if (JSON.stringify(message).includes("Ready to print")) sent.push("text");
          return { message_id: 7 };
        }, editMessageText: async () => true },
        sendDocument: async () => { sent.push("STL"); return { message_id: 8, document: { file_id: "stl" } }; },
        sendPhoto: async () => { sent.push("photo"); return { message_id: 9, photo: [{ file_id: "photo" }] }; },
        sendChatAction: async () => true,
      } as never,
      chatId: input.user.tg_id, text: "Send the model", codex: { runtime: async () => runtime }, t: (key) => key,
    });

    expect(calls()).toBe(4);
    expect(sent).toEqual(["text", "STL", "photo"]);
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    expect(messages.find((message) => message.role === "assistant")!.text_plain).toBe("Ready to print");
    expect(read.mock.calls.filter(([request]) => request.virtualPath === "/model.final.png")).toHaveLength(1);
  });

  it("clears pending text when the turn ends so the next turn can send files without text", async () => {
    const { input, runtime, read } = await setupCodex([], "");
    read.mockRejectedValueOnce(new Error("missing STL"));
    await finish(runtime.bridge.buildInput(), { text: "Abandoned final text", files: [{ path: "/a.stl" }] });
    await runtime.bridge.endTurn();
    await runtime.bridge.beginTurn({ api: {} as never, chatId: input.user.tg_id, resolveFile: async () => { throw new Error("Unexpected reload"); } });

    const result = await finish(runtime.bridge.buildInput(), { files: [{ path: "/b.stl" }] });
    expect(result.details).toMatchObject({ completed: true, text: "" });
  });

  it.each(["confirmed", "ambiguous"])("preserves a %s send through turn cleanup when delivery metadata is unavailable", async (outcome) => {
    const { input, runtime } = await setupCodex([{ name: "prepare_response", arguments: { files: [{ path: "/model.stl" }] } }], "Here it is.");
    const metadata = vi.spyOn(input.repos.files, "rememberTelegramObservation").mockRejectedValue(new Error("metadata unavailable"));
    const sendDocument = vi.fn(async () => {
      if (outcome === "ambiguous") throw new Error("connection closed after upload");
      return { message_id: 7, document: { file_id: "sent-stl", file_unique_id: "unique-stl" } };
    });
    await runTurn({ ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { sendDocument, raw: { sendRichMessage: async () => ({ message_id: 8 }), editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Send the model", codex: { runtime: async () => runtime }, t: (key) => key,
    });

    expect(sendDocument).toHaveBeenCalledOnce();
    expect(metadata).toHaveBeenCalledTimes(outcome === "confirmed" ? 2 : 0);
    const retained = await input.repos.files.listForThreads([input.thread.id]);
    expect(retained).toHaveLength(1);
    expect((await input.repos.files.listSources(retained[0]!.id)).map(source => source.transport)).toEqual(["local", "modal"]);
    expect(runtime.bridge.attachments).toEqual([]);
  });


});

async function finish(input: ToolBuildInput, args: unknown, signal?: AbortSignal) {
  return testTools({ buildInput: () => input }).find((tool) => tool.name === "prepare_response")!.execute("finish", args, signal);
}

async function setup(origin: "telegram" | "web" = "telegram") {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-prepare-test-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const config = loadTestConfig({ CODEX_AUTH_DIR: directory, FILE_STORAGE_PATH: path.join(directory, "files"), CODEX_AUTH_FILE: path.join(directory, "no-auth.json"), BROWSER_USE_API_KEY: undefined });
  const db = createDatabase(config);
  await db.initialize();
  cleanups.push(() => db.destroy());
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 9191, firstName: "Test", lang: "en" });
  const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Harness", origin });
  const read = vi.fn(async (request: { virtualPath: string }) => {
    const bytes = request.virtualPath.endsWith(".stl") ? Buffer.alloc(84)
      : request.virtualPath.endsWith(".txt") ? Buffer.from("Artist credits") : Buffer.from([255, 216, 255, 224, 0]);
    return { bytes, size: bytes.length, sandboxId: "test", canonicalPath: request.virtualPath, sourceCanonicalPath: "/home/user/.file-sources/test", contentSha256: createHash("sha256").update(bytes).digest("hex") };
  });
  const execute = vi.fn(async (request: SandboxCommandRequest) => ({
    stdout: request.args?.[1]?.includes("MISSING:magick") ? "1 100 100\n" : "Build validated",
    stderr: "", exitCode: 0, timedOut: false, stdoutTruncated: false, stderrTruncated: false,
    threadFiles: { directory: "/home/user/telegram-files", available: 0, files: [] },
  }));
  const input: ToolBuildInput = { config, db, repos, user, thread,
    responseDraft: { text: "" },
    commandRuntime: { execute, readWorkspaceFile: read, dispose: async () => undefined } as never,
    logger: createLogger({ LOG_LEVEL: "error" }),
  };
  input.outgoingFiles = testOutgoingFiles(input);
  return { input, read, execute };
}

async function setupCodex(calls: { name: string; arguments: object }[], final: string, origin: "telegram" | "web" = "telegram") {
  const { input, read, execute } = await setup(origin);
  const local = await localCodex((_request, n) => calls[n - 1] ?? final);
  cleanups.push(local.close);
  const codex = new CodexRuntimeManager({
    config: input.config, db: input.db, repos: input.repos, logger: input.logger!,
    commandRuntime: { ...input.commandRuntime!, ...local.runtime },
  });
  cleanups.push(() => codex.dispose());
  const runtime = await codex.runtime(input.thread, input.user, origin);
  if (!calls.length) await runtime.bridge.beginTurn({ api: {} as never, chatId: input.user.tg_id, resolveFile: async () => { throw new Error("Unexpected reload"); } });
  return { input, runtime, contexts: local.requests, read, execute, calls: () => local.requests.length };
}

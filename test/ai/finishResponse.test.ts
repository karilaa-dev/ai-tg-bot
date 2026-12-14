import { OUTGOING_BUFFER_BYTES } from "../../src/files/outgoingBuffers.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage, type TranscriptContext, type JsonObject } from "@earendil-works/pi-ai";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { loadTestConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { createPiToolAdapters } from "../../src/pi/toolAdapter.js";
import { PiRuntimeManager } from "../../src/pi/runtime.js";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import { currentTurnAssistantResult } from "../../src/ai/currentTurnResult.js";
import { testOutgoingFiles } from "../helpers/outgoingFiles.js";
import type { ToolBuildInput } from "../../src/ai/tools/types.js";
import type { SandboxCommandRequest } from "../../src/sandbox/types.js";
import { createFinishResponseTool } from "../../src/ai/tools/finishResponse.js";
import { messageView } from "../../src/web/message-view.js";
import { validateOpenUi } from "../../src/openui/validate.js";
import { threadChainScope } from "../../src/memory/retrieval.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe("finish_response", () => {
  it("does not expose OpenUI on Telegram and rejects direct execution bypasses", async () => {
    const { input } = await setup();
    const tool = createPiToolAdapters({ buildInput: () => input }).find(tool => tool.name === "finish_response")!;
    expect(JSON.stringify(tool.parameters)).not.toContain("openui");
    const openui = 'root = Stack([Text("UI")])';
    const bypass = await createFinishResponseTool(input).execute({ text: "Fallback", openui });
    expect(bypass).toMatchObject({ completed: false, error: expect.stringContaining("messages sent from the website") });
    expect(input.responseDraft?.text).toBe("");
    const accepted = await finish(input, { text: "Fallback", openui });
    expect(accepted.details).toMatchObject({ text: "Fallback", completed: true });
    expect(accepted.details).not.toHaveProperty("openui");
  });

  it("requires fallback text and rejects malformed UI before completing a web response", async () => {
    const { input } = await setup("web");
    const tool = createPiToolAdapters({ buildInput: () => input }).find(tool => tool.name === "finish_response")!;
    expect(JSON.stringify(tool.parameters)).toContain("openui");
    expect((await finish(input, { openui: 'root = Stack([Text("UI")])' })).details)
      .toMatchObject({ completed: false, error: expect.stringContaining("accompanying answer") });
    expect((await finish(input, { text: "Fallback", openui: "root = Stack([root])" })).details)
      .toMatchObject({ completed: false });
    expect((await finish(input, { text: "Fallback" })).details).toMatchObject({ completed: true, text: "Fallback" });
  });

  it("persists the answer's OpenUI language through inference independently of the account language", async () => {
    const openui = 'root = Stack([Card("Plan", [Text("A useful plan"), Button("Expand", "Expand this plan")])])';
    const { input, runtime, contexts } = await setupPi([[{ name: "finish_response", arguments: { text: "A useful plan", openui, openui_language: "en" } }]], "web");
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, user: { ...input.user, lang: "ru", stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Make a plan", pi: { runtime: async () => runtime }, t: key => key,
    });
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    const assistant = messages.find(message => message.role === "assistant")!;
    expect(assistant.text_plain).toBe("A useful plan");
    expect(messageView(assistant, [])).toMatchObject({ text: "A useful plan", openui: validateOpenUi(openui), openuiLanguage: "en" });
    expect(JSON.parse(assistant.content_json).openuiLanguage).toBe("en");
    expect(JSON.stringify(send.mock.calls)).toContain("A useful plan");
    expect(JSON.stringify(send.mock.calls)).not.toContain("Stack(");
    expect(JSON.stringify(send.mock.calls)).not.toContain("openui");
    expect(JSON.stringify(contexts[0])).toContain("finish_response.openui");
  });

  it("keeps a Telegram-origin inference text-only even when a model supplies web UI", async () => {
    const openui = 'root = Stack([Text("UI")])';
    const { input, runtime, contexts } = await setupPi([[{ name: "finish_response", arguments: { text: "Plain answer", openui } }]]);
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Continue from the website", pi: { runtime: async () => runtime }, t: key => key,
    });
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    const assistant = messages.find(message => message.role === "assistant")!;
    expect(assistant.text_plain).toBe("Plain answer");
    expect(messageView(assistant, []).openui).toBeUndefined();
    expect(JSON.stringify(contexts[0])).not.toContain("finish_response.openui");
  });

  it("prepares with two workers, registers requested order, retains bytes and durable sources, and terminates", async () => {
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
    expect(result.terminate).toBe(true);
    expect(peak).toBe(2);
    expect(input.outgoingFiles!.items.map((file) => file.sourceVirtualPath)).toEqual(["/a.stl", "/b.stl", "/c.stl"]);
    for (const attachment of input.outgoingFiles!.items) {
      expect((await input.repos.files.listSources(attachment.fileId)).map(source => source.transport)).toEqual(expect.arrayContaining(["local", "modal"]));
    }
    expect(input.outgoingFiles!.items.filter((file) => file.data).length).toBeGreaterThanOrEqual(2);
    expect(input.outgoingFiles!.buffers.snapshot().peakBufferedBytes).toBeLessThanOrEqual(OUTGOING_BUFFER_BYTES);
    expect(result.details).toMatchObject({ completed: true, text: "Ready" });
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
    expect((await finish(input, { files: [{ path: "/0.stl" }] })).terminate).toBe(true);
    expect(input.outgoingFiles!.items).toHaveLength(25);
  });

  it("retains partial successes and repairs a failed earlier slot without re-exporting successes", async () => {
    const { input, read } = await setup();
    read.mockRejectedValueOnce(new Error("missing STL"));
    const partial = await finish(input, { files: [{ path: "/a.stl" }, { path: "/b.stl" }] });
    expect(partial.terminate).not.toBe(true);
    expect(partial.details).toMatchObject({ completed: false, prepared: [{ path: "/b.stl" }], errors: [{ path: "/a.stl" }] });
    const successfulId = input.outgoingFiles!.items[0]!.fileId;
    const incomplete = await finish(input, { text: "Done" });
    expect(incomplete.terminate).not.toBe(true);
    expect(incomplete.details).toMatchObject({ completed: false, errors: [{ path: "/a.stl", error: expect.stringContaining("missing STL") }] });
    const unrelated = await finish(input, { files: [{ path: "/c.stl" }] });
    expect(unrelated.terminate).not.toBe(true);
    expect(unrelated.details).toMatchObject({ completed: false, prepared: [{ path: "/c.stl" }], errors: [{ path: "/a.stl" }] });
    const repaired = await finish(input, { files: [{ path: "/home/user/workspace/a.stl" }] });
    expect(repaired.terminate).toBe(true);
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
    expect((await finish(input, { files: [{ path: "/a.stl" }] })).terminate).toBe(true);
    expect(input.outgoingFiles!.ready).toHaveLength(1);
    expect(await input.repos.files.get(oldId)).toBeUndefined();
  });

  it("keeps explicit text and web visuals in details without echoing them into model history", async () => {
    const { input } = await setup("web");
    const openui = 'root = Stack([Text("Plan")])';
    const result = await finish(input, { text: "A useful plan", openui, files: [{ path: "/report.stl" }] });
    const ids = input.outgoingFiles!.ready.map(file => file.fileId);
    expect(result.details).toMatchObject({ completed: true, text: "A useful plan", openui, file_ids: ids });
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify({ completed: true, file_ids: ids }) }]);
    const inherited = await finish(input, {});
    expect(JSON.stringify(inherited.content)).toContain("A useful plan");
  });

  it.each(["stop", "empty", "budget", "error", "length"] as const)("protects queued files on a %s exit", async reason => {
    const replacement = reason === "stop" || reason === "budget";
    const { input, read, runtime } = await setupPi([
      [{ name: "tool_search", arguments: { query: "create_file", limit: 1 } }],
      [{ name: "create_file", arguments: { path: "/report.stl" } }],
      ...(replacement ? [[{ name: "finish_response", arguments: { files: [{ path: "/report.stl" }] } }]] : []),
      { text: reason === "empty" ? "" : "Partial report", stopReason: reason === "budget" || reason === "empty" ? "stop" : reason },
    ]);
    if (replacement) read.mockImplementationOnce(read.getMockImplementation()!).mockRejectedValueOnce(new Error("stale export"));
    if (reason === "budget") input.config.PI_MAX_CONSECUTIVE_TOOL_FAILURES = 1;
    const sendDocument = vi.fn();
    const failed = vi.fn(async (_code: string) => undefined);
    const confirmed = vi.fn(async () => undefined);
    await runTurn({
      ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { sendDocument, raw: { sendRichMessage: async () => ({ message_id: 7 }) } } as never,
      chatId: input.user.tg_id, text: "Revise it", pi: { runtime: async () => runtime }, t: key => key,
      onExecutionFailure: failed, onDeliveryConfirmed: confirmed,
    });
    const reply = (await input.repos.messages.listThread(input.thread.id)).at(-1)!;
    expect(failed).toHaveBeenCalledWith({
      stop: "attachment_preparation_failed", budget: "consecutive_tool_failures",
      error: "response_interrupted", length: "response_truncated", empty: "empty_answer",
    }[reason]);
    expect(confirmed).toHaveBeenCalledOnce();
    expect(sendDocument).not.toHaveBeenCalled();
    expect(await input.repos.files.listForMessage(reply.id)).toEqual([]);
    expect(reply.text_plain).toContain("files-withheld");
    if (reason === "error" || reason === "length") expect(reply.text_plain).toContain("answer-incomplete\n\nPartial report");
  });

  it.each([
    { retry: {}, expected: "Ready to print" },
    { retry: { text: "Revised final text" }, expected: "Revised final text" },
    { retry: { text: "" }, expected: "" },
  ])("keeps the latest explicit text across file-only retries: $expected", async ({ retry, expected }) => {
    const { input, read } = await setup();
    read.mockRejectedValueOnce(new Error("missing STL"));
    const partial = await finish(input, { text: " Ready to print ", files: [{ path: "/a.stl" }, { path: "/b.stl" }] });
    expect(partial.terminate).not.toBe(true);
    const incomplete = await finish(input, { ...retry, files: [{ path: "/c.stl" }] });
    expect(incomplete.terminate).not.toBe(true);
    const repaired = await finish(input, { files: [{ path: "/a.stl" }] });
    expect(repaired.terminate).toBe(true);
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
    expect((await finish(input, { files: [{ path: "/0.stl" }] })).terminate).toBe(true);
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

  it("repairs a finish_response slot through create_file without changing queue order", async () => {
    const { input, read } = await setup();
    read.mockRejectedValueOnce(new Error("missing first file"));
    await finish(input, { files: [{ path: "/first.stl" }, { path: "/second.stl" }] });
    const tools = createPiToolAdapters({ buildInput: () => input });
    const create = tools.find((tool) => tool.name === "create_file")!;
    await create.execute("extra", { path: "/third.stl" }, undefined, undefined, {} as never);
    await create.execute("repair", { path: "/first.stl" }, undefined, undefined, {} as never);
    expect(input.outgoingFiles!.items.map((file) => file.sourceVirtualPath)).toEqual(["/first.stl", "/second.stl", "/third.stl"]);
    const result = await finish(input, { text: "Ready" });
    expect(result.terminate).toBe(true);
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
    const { input, runtime } = await setupPi([]);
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

  it("executes four Pi cycles with both inspections and ends with one STL and final photo", async () => {
    const { runtime, contexts, calls } = await setupPi([
      [{ name: "read", arguments: { path: path.resolve("skills/openscad/SKILL.md") } }],
      [{ name: "bash", arguments: { script: "openscad-build preview model.scad", inspect_images: ["/model.preview.png"] } }],
      [{ name: "bash", arguments: { script: "openscad-build final model.scad", inspect_images: ["/model.final.png"] } }],
      [{ name: "finish_response", arguments: { text: "Ready to print", files: [{ path: "/model.stl", delivery: "document" }, { path: "/model.final.png", mime: "image/png", delivery: "photo_only" }] } }],
    ]);
    await runtime.session.prompt("Build the adapter", { expandPromptTemplates: false });
    expect(calls(), JSON.stringify(runtime.session.messages)).toBe(4);
    expect(runtime.bridge.currentTurnBudget()!.snapshot()).toMatchObject({ modelCycles: 4, toolCalls: 4 });
    expect(runtime.bridge.attachments.map(({ name, delivery }) => ({ name, delivery }))).toEqual([
      { name: "model.stl", delivery: "document" }, { name: "model.final.png", delivery: "photo" },
    ]);
    expect(runtime.bridge.attachments.every((file) => file.data)).toBe(true);
    const inspected = contexts[3]!.messages.filter((message) => message.role === "toolResult" && message.content.some((part) => part.type === "image"));
    expect(inspected).toHaveLength(2);
    expect(currentTurnAssistantResult(runtime.session.messages)).toMatchObject({ completed: true, text: "Ready to print" });
    const stored = await fs.readFile(runtime.session.sessionFile!, "utf8");
    expect(stored).toContain("Ready to print");
  });

  it.each(["web", "telegram"] as const)("accepts a normal final message after tool use on %s", async origin => {
    const { input, runtime, contexts, calls } = await setupPi([
      [{ name: "tool_search", arguments: { query: "search_thread", limit: 1 } }],
      { text: "A direct reply", stopReason: "stop" },
    ], origin);
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, origin, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Which tools are available?", pi: { runtime: async () => runtime }, t: key => key,
    });
    expect(JSON.stringify(contexts[0])).toContain("For text-only replies, answer directly");
    expect(calls()).toBe(2);
    const entries = runtime.session.sessionManager.getEntries();
    const final = entries.findLast(entry => entry.type === "message" && entry.message.role === "assistant")!;
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    expect(messages.filter(message => message.role === "assistant")).toMatchObject([{ text_plain: "A direct reply", pi_entry_id: final.id }]);
    // Telegram may also send a separate progress message.
    expect(send.mock.calls.filter(args => JSON.stringify(args).includes("A direct reply"))).toHaveLength(1);
  });

  it("persists final text against the terminal result entry so forks retain a complete exchange", async () => {
    const { input, runtime } = await setupPi([[{ name: "finish_response", arguments: { text: "Persisted final" } }]]);
    const send = vi.fn(async () => ({ message_id: 7 }));
    await runTurn({ ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { raw: { sendRichMessage: send, editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Complete this", pi: { runtime: async () => runtime }, t: (key) => key,
    });
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    const assistant = messages.find((message) => message.role === "assistant")!;
    const terminal = runtime.session.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "finish_response")!;
    expect(assistant.text_plain).toBe("Persisted final");
    expect(assistant.pi_entry_id).toBe(terminal.id);
    expect(JSON.stringify(send.mock.calls)).toContain("Persisted final");
  });

  it("persists and sends retained text before files after repair through create_file", async () => {
    const { input, runtime, read, calls } = await setupPi([
      [{ name: "finish_response", arguments: { text: "Ready to print", files: [{ path: "/model.stl" }, { path: "/model.final.png" }] } }],
      [{ name: "tool_search", arguments: { query: "create_file", limit: 1 } }],
      [{ name: "create_file", arguments: { path: "/model.stl" } }],
      [{ name: "finish_response", arguments: {} }],
    ]);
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
      chatId: input.user.tg_id, text: "Send the model", pi: { runtime: async () => runtime }, t: (key) => key,
    });

    expect(calls()).toBe(4);
    expect(sent).toEqual(["text", "STL", "photo"]);
    expect(currentTurnAssistantResult(runtime.session.messages)).toMatchObject({ completed: true, text: "Ready to print" });
    const messages = await input.repos.messages.listForThreadChain([input.thread]);
    expect(messages.find((message) => message.role === "assistant")!.text_plain).toBe("Ready to print");
    expect(read.mock.calls.filter(([request]) => request.virtualPath === "/model.final.png")).toHaveLength(1);
  });

  it("clears pending text when the turn ends so the next turn can send files without text", async () => {
    const { input, runtime, read } = await setupPi([]);
    read.mockRejectedValueOnce(new Error("missing STL"));
    await finish(runtime.bridge.buildInput(), { text: "Abandoned final text", files: [{ path: "/a.stl" }] });
    await runtime.bridge.endTurn();
    await runtime.bridge.beginTurn({ api: {} as never, chatId: input.user.tg_id, resolveFile: async () => { throw new Error("Unexpected reload"); } });

    const result = await finish(runtime.bridge.buildInput(), { files: [{ path: "/b.stl" }] });
    expect(result.details).toMatchObject({ completed: true, text: "" });
  });

  it.each(["confirmed", "ambiguous"])("preserves a %s send through turn cleanup when delivery metadata is unavailable", async (outcome) => {
    const { input, runtime } = await setupPi([[{ name: "finish_response", arguments: { files: [{ path: "/model.stl" }] } }]]);
    const metadata = vi.spyOn(input.repos.files, "rememberTelegramObservation").mockRejectedValue(new Error("metadata unavailable"));
    const sendDocument = vi.fn(async () => {
      if (outcome === "ambiguous") throw new Error("connection closed after upload");
      return { message_id: 7, document: { file_id: "sent-stl", file_unique_id: "unique-stl" } };
    });
    await runTurn({ ...input, user: { ...input.user, stream_mode: 0 }, logger: input.logger!,
      api: { sendDocument, raw: { sendRichMessage: async () => ({ message_id: 8 }), editMessageText: async () => true }, sendChatAction: async () => true } as never,
      chatId: input.user.tg_id, text: "Send the model", pi: { runtime: async () => runtime }, t: (key) => key,
    });

    expect(sendDocument).toHaveBeenCalledOnce();
    expect(metadata).toHaveBeenCalledTimes(outcome === "confirmed" ? 2 : 0);
    const retained = await input.repos.files.listForThreads([input.thread.id]);
    expect(retained).toHaveLength(1);
    expect((await input.repos.files.listSources(retained[0]!.id)).map(source => source.transport)).toEqual(["local", "modal"]);
    expect(runtime.bridge.attachments).toEqual([]);
  });

  it("blocks every tool in a mixed terminal batch before mutations, then allows repair", async () => {
    const { runtime, calls, read, execute } = await setupPi([
      [{ name: "bash", arguments: { script: "touch unwanted" } }, { name: "finish_response", arguments: { files: [{ path: "/a.stl" }] } }],
      [{ name: "finish_response", arguments: { text: "Done" } }],
    ]);
    await runtime.session.prompt("Complete the task", { expandPromptTemplates: false });
    expect(calls(), JSON.stringify(runtime.session.messages)).toBe(2);
    expect(read).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(currentTurnAssistantResult(runtime.session.messages)).toMatchObject({ text: "Done", completed: true });
  });
});

async function finish(input: ToolBuildInput, args: unknown, signal?: AbortSignal) {
  return createPiToolAdapters({ buildInput: () => input }).find((tool) => tool.name === "finish_response")!.execute("finish", args, signal, undefined, {} as never);
}

async function setup(origin: "telegram" | "web" = "telegram") {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "pi-finish-test-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const config = loadTestConfig({ PI_CODING_AGENT_DIR: directory, FILE_STORAGE_PATH: path.join(directory, "files"), CODEX_AUTH_FILE: path.join(directory, "no-auth.json"), BROWSER_USE_API_KEY: undefined });
  const db = createDatabase(config);
  await db.initialize();
  cleanups.push(() => db.destroy());
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 9191, firstName: "Test", lang: "en" });
  const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Harness", origin });
  const read = vi.fn(async (request: { virtualPath: string }) => {
    const bytes = request.virtualPath.endsWith(".stl") ? Buffer.alloc(84) : Buffer.from([255, 216, 255, 224, 0]);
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

type ScriptedCycle = Array<{ name: string; arguments: JsonObject }> | { text: string; stopReason: "stop" | "error" | "length" };

async function setupPi(cycles: ScriptedCycle[], origin: "telegram" | "web" = "telegram") {
  const { input, read, execute } = await setup(origin);
  const contexts: TranscriptContext[] = [];
  let call = 0;
  const pi = new PiRuntimeManager({ config: input.config, db: input.db, repos: input.repos, logger: input.logger!, commandRuntime: input.commandRuntime,
    providerStreams: { openRouter: (model, context) => {
      contexts.push({ ...context, messages: structuredClone(context.messages) });
      const cycle = cycles[call++];
      if (!cycle) throw new Error("Unexpected extra model cycle");
      const reason = Array.isArray(cycle) ? "toolUse" : cycle.stopReason;
      const message: AssistantMessage = {
        role: "assistant", provider: model.provider, api: model.api, model: model.id, timestamp: Date.now(), stopReason: reason,
        content: Array.isArray(cycle)
          ? cycle.map((tool, index) => ({ type: "toolCall", id: `call-${call}-${index}`, ...tool }))
          : [{ type: "text", text: cycle.text }],
        ...(reason === "error" ? { errorMessage: "invalid request" } : {}),
        usage: { input: 10, output: 5, cacheRead: 10, cacheWrite: 0, totalTokens: 25, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      if (reason === "error") stream.push({ type: "error", reason, error: message });
      else stream.push({ type: "done", reason, message });
      return stream;
    } },
  });
  cleanups.push(() => pi.dispose());
  const runtime = await pi.runtime(input.thread, input.user);
  await runtime.bridge.beginTurn({ api: {} as never, chatId: input.user.tg_id, resolveFile: async () => { throw new Error("Unexpected reload"); } });
  return { input, runtime, contexts, read, execute, calls: () => call };
}

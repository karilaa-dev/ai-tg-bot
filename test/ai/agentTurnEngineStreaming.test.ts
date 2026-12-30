import { fixtureUuid } from "./uuid.js";
import type { Emit } from "../../src/codex/turn.js";
import { describe, expect, it, vi } from "vitest";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import { ToolActivityCollector } from "../../src/ai/toolActivity.js";
import type { TurnDraft, TurnInput } from "../../src/ai/types.js";
import { loadTestConfig } from "../../src/config.js";
import { deferred } from "../helpers/async.js";
import { DraftStreamer } from "../../src/telegram/draftStreamer.js";

function completed(text = "Completed answer") {
  return { text, turnId: "turn", provider: "openai", model: "test" };
}

describe("turn streaming", () => {
  it.each([
    { chat: "computer", computer: true, cloud: false, progress: true },
    { chat: "opted-in cloud", computer: false, cloud: true, progress: true },
    { chat: "default cloud", computer: false, cloud: false, progress: false },
  ])("handles $chat progress independently of disabled reply streaming", async ({ computer, cloud, progress }) => {
    const controller = new AbortController();
    const drafts: TurnDraft[] = [];
    await runTurn({
      api: { sendMessage: async () => ({ message_id: 0 }) }, chatId: 1, config: loadTestConfig(),
      repos: { messages: { insert: async () => ({ id: 1 }) }, files: { listForMessage: async () => [] } },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      user: { tg_id: 1, stream_mode: 0, cloud_activity: Number(cloud), lang: "en" },
      thread: { id: fixtureUuid(1), title: "Test", device_workspace: computer ? "{}" : null },
      origin: "web", text: "work", t: (key: string) => key, signal: controller.signal,
      onDraft: (draft: TurnDraft) => drafts.push(draft),
      codex: { runtime: async () => ({
        bridge: { beginTurn: async () => undefined, endTurn: async () => undefined },
        run: async (_input: unknown, _message: unknown, emit: Emit) => {
          emit({ type: "commentary", delta: "Inspecting files." });
          emit({ type: "tool_execution_start", toolCallId: "read", toolName: "read", args: {} });
          emit({ type: "tool_execution_end", toolCallId: "read", toolName: "read", result: {}, isError: false });
          emit({ type: "commentary", delta: "Found the issue." });
          emit({ type: "answer", delta: "Draft answer" });
          controller.abort();
          return completed();
        },
      }) },
    } as unknown as TurnInput);
    expect(drafts[0]?.thinking).toBe(progress ? "Inspecting files." : "");
    expect(drafts.at(-1)?.toolActivity?.reasoning.includes("Found the issue.")).toBe(progress);
    expect(drafts.every(draft => draft.text === "")).toBe(true);
  });

  it("honors Stop for the answer draft while its final summary is being sent", async () => {
    const controller = new AbortController();
    const summaryStarted = deferred<void>();
    const releaseSummary = deferred<void>();
    let draftId: number | undefined;
    const sent: string[] = [];
    const api = { raw: {
      sendRichMessageDraft: async (payload: { draft_id: number }) => { draftId ??= payload.draft_id; return true; },
      sendRichMessage: async (payload: { rich_message: { markdown: string } }) => {
        sent.push(payload.rich_message.markdown);
        summaryStarted.resolve();
        await releaseSummary.promise;
        return { message_id: 1 };
      },
    } };
    const execution = runTurn({
      api, chatId: 1, config: loadTestConfig(),
      repos: { messages: { insert: async () => ({ id: 1 }) }, files: { listForMessage: async () => [] } },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      user: { tg_id: 1, stream_mode: true, lang: "en" }, thread: { id: fixtureUuid(1), title: "Test" },
      text: "work", t: (key: string) => key, signal: controller.signal,
      onCancel: async () => { controller.abort(); return true; },
      codex: { runtime: async () => ({
        bridge: { beginTurn: async () => undefined, endTurn: async () => undefined,
          responseDraft: { text: "" },
          attachments: [], outgoingFiles: { verifyOfficeAttachments: async () => undefined, unresolved: [] } },
        run: async (_input: unknown, _message: unknown, emit: Emit) => {
          emit({ type: "commentary", delta: "Preparing the answer" });
          emit({ type: "answer", delta: "Completed answer" });
          return completed();
        },
      }) },
    } as unknown as TurnInput);
    try {
      await summaryStarted.promise;
      expect(draftId).toBeDefined();
      expect(await DraftStreamer.stopGeneration(api, {
        chat: { id: 1, type: "private", first_name: "Test" }, draft_id: draftId!,
      })).toBe(true);
      expect(controller.signal.aborted).toBe(true);
    } finally { controller.abort(); releaseSummary.resolve(); await execution; }
    expect(sent).toHaveLength(1);
    expect(sent).not.toContain("Completed answer");
    expect(await DraftStreamer.stopGeneration(api, {
      chat: { id: 1, type: "private", first_name: "Test" }, draft_id: draftId!,
    })).toBe(false);
  });

  it("keeps the Codex bridge alive through final delivery and cleans up afterwards", async () => {
    const events: string[] = [];
    const deliveryStarted = deferred<void>();
    const releaseDelivery = deferred<void>();
    const api = { raw: {
      sendRichMessageDraft: async () => true,
      sendRichMessage: async () => {
        events.push("deliver");
        deliveryStarted.resolve();
        await releaseDelivery.promise;
        return { message_id: 1 };
      },
    } };
    const runtime = {
      bridge: { beginTurn: async () => { events.push("beginTurn"); }, endTurn: async () => { events.push("endTurn"); },
        responseDraft: { text: "" }, releaseCommandActivity: async () => undefined,
        attachments: [], outgoingFiles: { verifyOfficeAttachments: async () => undefined, unresolved: [] } },
      run: async (_input: unknown, _message: unknown, emit: Emit) => {
        events.push("prompt");
        emit({ type: "answer", delta: "Completed answer" });
        return completed();
      },
    };
    const execution = runTurn({
      api, chatId: 1, config: loadTestConfig(),
      repos: { messages: { insert: async () => ({ id: 1 }) }, files: { listForMessage: async () => [] } },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      user: { tg_id: 1, stream_mode: true, lang: "en" }, thread: { id: fixtureUuid(1), title: "Test" },
      text: "work", t: (key: string) => key,
      codex: {
        runtime: async () => { events.push("acquire"); return runtime; },
      },
    } as unknown as TurnInput);
    await deliveryStarted.promise;
    // Streaming has ended, but delivery and attachment cleanup still depend on this runtime.
    expect(events).toEqual(["acquire", "beginTurn", "prompt", "deliver"]);
    releaseDelivery.resolve();
    await execution;
    expect(events).toEqual(["acquire", "beginTurn", "prompt", "deliver", "endTurn"]);
  });

  it("releases the Codex runtime when the turn is cancelled during preparation, before streaming", async () => {
    const controller = new AbortController();
    const endTurn = vi.fn(async () => undefined);
    await runTurn({
      api: { raw: { sendRichMessageDraft: async () => true, sendRichMessage: async () => ({ message_id: 1 }) } },
      chatId: 1, config: loadTestConfig(), signal: controller.signal,
      repos: { messages: { insert: async () => ({ id: 1 }) }, files: { listForMessage: async () => [] } },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      user: { tg_id: 1, stream_mode: false, lang: "en" }, thread: { id: fixtureUuid(1), title: "Test" },
      text: "work", t: (key: string) => key,
      codex: { runtime: async () => ({
        bridge: { beginTurn: async () => { controller.abort(); throw new Error("preparation aborted"); }, endTurn },
      }) },
    } as unknown as TurnInput);
    expect(endTurn).toHaveBeenCalledOnce();
  });

  it("stops drafts immediately while the cancelled model is still settling", async () => {
    const controller = new AbortController();
    const prompt = deferred<void>();
    const abort = vi.fn(async () => undefined);
    const sendRichMessageDraft = vi.fn(async (_payload: unknown) => true);
    const sendRichMessage = vi.fn(async () => ({ message_id: 1 }));
    const api = { raw: { sendRichMessageDraft, sendRichMessage } };
    const onCancel = vi.fn(async () => { controller.abort(); return true; });
    const execution = runTurn({
      api, chatId: 1, config: loadTestConfig({ DRAFT_UPDATE_MS: 60_000 }),
      repos: { messages: { insert: async () => ({ id: 1 }) }, files: { listForMessage: async () => [] } },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      user: { tg_id: 1, stream_mode: true, lang: "en" },
      thread: { id: fixtureUuid(1), title: "Test" }, text: "work", t: (key: string) => key,
      signal: controller.signal, onCancel,
      codex: { runtime: async () => ({
        bridge: { beginTurn: async () => undefined, endTurn: async () => undefined },
        run: async (input: TurnInput, _message: unknown, emit: Emit) => {
          input.signal!.addEventListener("abort", abort, { once: true });
          emit({ type: "answer", delta: "Partial" });
          await prompt.promise;
          return completed();
        },
      }) },
    } as unknown as TurnInput);
    try {
      await vi.waitFor(() => expect(sendRichMessageDraft).toHaveBeenCalledOnce());
      const payload = sendRichMessageDraft.mock.calls[0]![0] as { draft_id: number; can_stop: boolean };
      expect(payload.can_stop).toBe(true);
      expect(await DraftStreamer.stopGeneration(api, {
        chat: { id: 1, type: "private", first_name: "Test" }, draft_id: payload.draft_id,
      })).toBe(true);
      expect(onCancel).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(abort).toHaveBeenCalledOnce());
      expect(sendRichMessage).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      prompt.resolve();
      await execution;
    }
    expect(sendRichMessageDraft).toHaveBeenCalledOnce();
    expect(sendRichMessage).not.toHaveBeenCalled();
  });

  it("keeps working after provisional text and subsequent tool calls", async () => {
    const prompt = deferred<void>();
    const releaseStarted = deferred<void>();
    const releaseCommandActivity = deferred<void>();
    let emit: Emit | undefined;
    const onDeliveryConfirmed = vi.fn(async () => undefined);
    const onDraft = vi.fn();
    const drafts: string[] = [];
    const sent: string[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const execution = runTurn({
      api: { raw: {
        sendRichMessageDraft: async (payload: { rich_message: { markdown: string } }) => {
          drafts.push(payload.rich_message.markdown);
          return true;
        },
        sendRichMessage: async (payload: { rich_message: { markdown: string } }) => {
          sent.push(payload.rich_message.markdown);
          return { message_id: sent.length };
        },
        editMessageText: async () => true,
      } },
      chatId: 123,
      config: loadTestConfig(),
      repos: {
        messages: {
          insert: async () => ({ id: 99 }),
          setDeliveryContent: async () => undefined,
          setThinking: async () => undefined,
        },
        files: { listForMessage: async () => [] },
      },
      logger,
      user: { tg_id: 1, stream_mode: true, lang: "en" },
      thread: { id: fixtureUuid(2), title: "Adapter" },
      text: "Create an adapter",
      onDeliveryConfirmed,
      onDraft,
      t: (key: string, params?: Record<string, string | number>) => {
        if (key === "thinking-summary-final") return `Thought for ${params?.time}`;
        return key;
      },
      codex: { runtime: async () => ({
        bridge: {
          beginTurn: async () => undefined,
          endTurn: async () => undefined,
          releaseCommandActivity: async () => { releaseStarted.resolve(); await releaseCommandActivity.promise; },
          attachments: [],
          outgoingFiles: { verifyOfficeAttachments: async () => undefined, unresolved: [] },
          responseDraft: { text: "" },
        },
        run: async (_input: unknown, _message: unknown, listener: Emit) => {
          emit = listener;
          await prompt.promise;
          return completed("Created and validated the STL.");
        },
      }) },
    } as unknown as TurnInput);

    try {
      await vi.waitFor(() => expect(emit).toBeDefined());
      emit!({ type: "commentary", delta: "**Refining the wall offset**" });
      emit!({ type: "commentary", delta: " Checking geometry." });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(drafts).toEqual([]);
      expect(onDraft.mock.calls.at(-1)?.[0]?.thinking).toContain("Checking geometry.");
      const redact = vi.spyOn(ToolActivityCollector.prototype, "sanitizeText");
      try {
        emit!({ type: "answer", delta: "I'll use " });
        emit!({ type: "answer", delta: "3" });
        expect(redact).not.toHaveBeenCalled();
        expect(onDraft.mock.calls.at(-1)?.[0]?.thinking).toContain("Refining the wall offset");
      } finally { redact.mockRestore(); }
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect([...sent]).toEqual([]);
      expect(drafts.at(-1)).not.toContain("Thinking");
      expect(drafts.at(-1)).toContain("I'll use 3");
      expect(drafts.at(-1)).not.toContain("Refining the wall offset");
      const count = drafts.length;

      emit!({ type: "tool_execution_start", toolCallId: "build", toolName: "exec_command", args: { command: "build" } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(drafts).toHaveLength(count);
      expect(drafts.join(" ")).not.toContain("Running bash");
      expect(sent).toEqual([]);
      expect(onDraft.mock.calls.at(-1)?.[0]?.toolActivity.calls[0]).toMatchObject({ name: "exec_command", status: "running" });
      emit!({ type: "tool_execution_update", toolCallId: "build", toolName: "exec_command", args: { command: "build" },
        partialResult: { content: [{ type: "text", text: "Partial precise result: 123.4500" }] } });
      expect(onDraft.mock.calls.at(-1)?.[0]?.toolActivity.calls[0]).toMatchObject({ status: "running", result: { text: "Partial precise result: 123.4500" } });
      emit!({
        type: "tool_execution_end", toolCallId: "build", toolName: "exec_command",
        result: { content: [{ type: "text", text: "Build complete" }], details: {} }, isError: false,
      });
      emit!({ type: "commentary", delta: "Inspecting the generated file.", summary: true });
      emit!({ type: "commentary", delta: "The build finished." });
      const activity = onDraft.mock.calls.at(-1)?.[0]?.toolActivity;
      expect(activity.reasoning.slice(-2)).toEqual(["Inspecting the generated file.", "The build finished."]);
      expect(activity.summaryIndices).toEqual([1]);
      const openui = 'root = Stack([Text("Private DSL")])';
      emit!({ type: "tool_execution_start", toolCallId: "finish", toolName: "prepare_response", args: { text: "Fallback", openui } });
      emit!({
        type: "tool_execution_end", toolCallId: "finish", toolName: "prepare_response",
        result: { content: [{ type: "text", text: JSON.stringify({ openui }) }], details: { completed: true, text: "Fallback", openui } }, isError: false,
      });
      emit!({ type: "reset" });
      emit!({ type: "answer", delta: "Created and validated the STL." });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect([...sent]).toEqual([]);
      expect(drafts.at(-1)).not.toContain("Thinking");
      expect(drafts.at(-1)).toContain("Created and validated the STL.");
      expect(onDraft).toHaveBeenLastCalledWith(expect.objectContaining({ text: "Created and validated the STL.", thinking: expect.any(String),
        toolActivity: expect.objectContaining({ calls: [expect.objectContaining({ name: "exec_command", status: "succeeded" })] }) }));
      expect(JSON.stringify(onDraft.mock.calls)).not.toContain("Private DSL");
      expect(JSON.stringify(drafts)).not.toContain("Private DSL");
    } finally {
      prompt.resolve();
      await releaseStarted.promise;
      expect(onDeliveryConfirmed).not.toHaveBeenCalled();
      releaseCommandActivity.resolve();
      await execution;
    }
    expect(onDeliveryConfirmed).toHaveBeenCalledOnce();
    expect(logger.error).not.toHaveBeenCalled();
    expect(sent[0]).toContain("Thought for");
    expect(sent.at(-1)).toBe("Created and validated the STL.");
    expect(JSON.stringify(sent)).not.toContain("Private DSL");
  });
});

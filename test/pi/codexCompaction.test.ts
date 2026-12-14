import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { streamSimple as streamCodex } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { loadTestConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { InferenceUsageCollector } from "../../src/pi/usage.js";
import { PiRuntimeManager } from "../../src/pi/runtime.js";
import { createCodexCompactionExtension } from "../../src/pi/codexCompaction.js";
import { asRecord } from "../../src/util/records.js";
import { createTurnPromptContextExtension } from "../../src/pi/turnContext.js";
import { createOptMemExtension, OPTMEM_WAKE_CONTEXT } from "../../src/pi/optmem.js";
import type { CodexCheckpoint } from "../../src/pi/codexCheckpoint.js";
import type { MemoryState } from "../../src/memory/userMemory.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.unstubAllGlobals(); });

describe("persistent Pi server compaction", () => {
  it("filters old checkpoint instructions without rewriting the saved transcript or duplicating its tail", async () => {
    const { session, manager, requests, open, memory } = await setup({ optmem: true });
    // Legacy versions persisted startup notices in the transcript and checkpoints.
    manager.appendCustomMessageEntry(OPTMEM_WAKE_CONTEXT, "Permanent memory was checked and is empty. Skip memo wake.", false);
    await session.prompt("Remember this request", { expandPromptTemplates: false });
    const notice = manager.getBranch().find(entry => entry.type === "custom_message" && entry.customType === OPTMEM_WAKE_CONTEXT);
    if (notice?.type !== "custom_message" || typeof notice.content !== "string") throw new Error("Missing startup instruction");
    await session.compact();
    session.dispose();
    const boundary = manager.getBranch().findLast(entry => entry.type === "compaction")!;
    const saved = asRecord(boundary.details)!.codexCompaction as CodexCheckpoint;
    delete saved.omitsMemoryNotices;
    saved.items.unshift({ role: "user", content: [{ type: "input_text", text: notice.content }] });
    manager.appendCustomMessageEntry(OPTMEM_WAKE_CONTEXT, notice.content, false);
    const original = structuredClone(saved);
    memory.value = "disabled";
    await (await open(manager)).prompt("Continue the task", { expandPromptTemplates: false });
    const text = JSON.stringify(requests.at(-1)!.input);
    expect(text).toContain("opaque-1");
    expect(text).toContain("Remember this request");
    expect(text).not.toContain("Permanent memory was checked and is empty");
    expect(text).not.toContain("Portable summary of project facts");
    expect(saved).toEqual(original);
  });

  it("refreshes one transient memory snapshot across compaction, restart, fallback and disable", async () => {
    const { session, manager, requests, memory, open, runtime, wake } = await setup({ optmem: true, turnContext: true });
    memory.output = "#0 2026-11-01 ephemeral note\nYou are awake.\n";
    await session.prompt("Keep this request", { expandPromptTemplates: false });
    expect(JSON.stringify(requests.at(-1)!.input).match(/ephemeral note/g)).toHaveLength(1);
    await session.compact();
    expect(wake).toHaveBeenCalledOnce();
    expect(JSON.stringify(requests.at(-1)!.input)).not.toContain("ephemeral note");
    expect(JSON.stringify(manager.getBranch())).not.toContain("ephemeral note");
    memory.output = "#0 2026-11-01 refreshed note\nYou are awake.\n";
    await session.prompt("After compaction", { expandPromptTemplates: false });
    const after = JSON.stringify(requests.at(-1)!.input);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(after).toContain("opaque-1");
    expect(after).not.toContain("ephemeral note");
    expect(after.match(/refreshed note/g)).toHaveLength(1);
    session.dispose();
    const resumed = await open(manager);
    await resumed.prompt("After restart", { expandPromptTemplates: false });
    expect(JSON.stringify(requests.at(-1)!.input).match(/refreshed note/g)).toHaveLength(1);
    const probe = runtime.providerRouter.circuit.acquire();
    if (!probe.allowed) throw new Error("Expected a closed circuit");
    probe.recordFailure(Date.now() + 60000);
    await resumed.prompt("After fallback", { expandPromptTemplates: false });
    expect(JSON.stringify(requests.at(-1)!.messages).match(/refreshed note/g)).toHaveLength(1);
    memory.value = "disabled";
    await resumed.prompt("Disable memory", { expandPromptTemplates: false });
    expect(JSON.stringify(requests.at(-1)!.messages)).not.toContain("refreshed note");
    expect(wake).toHaveBeenCalledTimes(3);
  });

  it("preserves the compacted prefix on resume and drops obsolete memory instructions when disabled", async () => {
    const { session, requests, memory, open } = await setup({ optmem: true, turnContext: true });
    await session.prompt("Keep this user request", { expandPromptTemplates: false });
    await session.compact();
    const file = session.sessionFile!;
    session.dispose();
    const resumed = await open(SessionManager.open(file));
    await resumed.prompt("First after compaction", { expandPromptTemplates: false });
    const first = requests.at(-1)!.input as unknown[];
    await resumed.prompt("Second after compaction", { expandPromptTemplates: false });
    const next = requests.at(-1)!.input as unknown[];
    expect(JSON.stringify(next.slice(0, first.length))).toBe(JSON.stringify(first));
    memory.value = "disabled";
    await resumed.prompt("Continue with memory disabled", { expandPromptTemplates: false });
    const disabled = JSON.stringify(requests.at(-1)!.input);
    expect(disabled).toContain("opaque-1");
    expect(disabled.match(/Keep this user request/g)).toHaveLength(1);
    expect(disabled.match(/First after compaction/g)).toHaveLength(1);
    expect(disabled.match(/Second after compaction/g)).toHaveLength(1);
    expect(disabled.match(/12:00/g)).toHaveLength(1);
    expect(disabled).not.toContain("memo wake output");
    expect(JSON.stringify(first).match(/memo wake output/g)).toHaveLength(1);
  });

  it.each(["threshold", "overflow"] as const)("keeps OptMem startup in actual Codex and fallback requests after %s compaction", async (automatic) => {
    const { session, requests, runtime } = await setup({ optmem: true, automatic });
    await session.prompt("Continue the task", { expandPromptTemplates: false });
    if (automatic === "threshold") await session.prompt("Continue after automatic compaction", { expandPromptTemplates: false });
    const latest = JSON.stringify(requests.at(-1)!.input);
    expect(latest).toContain("opaque-1");
    expect(latest).toContain("Context was compacted. memo wake output");
    const attempt = runtime.providerRouter.circuit.acquire();
    if (!attempt.allowed) throw new Error("Expected a closed circuit");
    attempt.recordFailure(Date.now() + 60000);
    await session.prompt("Continue through fallback", { expandPromptTemplates: false });
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("memo wake output");
  });
  it("preserves the previous request prefix when turn metadata changes, including after restart", async () => {
    const { session, manager, requests, open, context } = await setup({ turnContext: true });
    await session.prompt("First question", { expandPromptTemplates: false });
    const original = structuredClone(requests.at(-1)!.input) as unknown[];
    context.value = context.value.replace("12:00", "12:01");
    await session.prompt("Second question", { expandPromptTemplates: false });
    expect((requests.at(-1)!.input as unknown[]).slice(0, original.length)).toEqual(original);
    expect(manager.getBranch().filter(entry => entry.type === "custom_message")).toHaveLength(2);
    const saved = session.sessionFile!;
    session.dispose();
    const resumed = await open(SessionManager.open(saved));
    const beforeResume = structuredClone(requests.at(-1)!.input) as unknown[];
    context.value = context.value.replace("12:01", "12:02");
    await resumed.prompt("Third question", { expandPromptTemplates: false });
    expect((requests.at(-1)!.input as unknown[]).slice(0, beforeResume.length)).toEqual(beforeResume);
  });
  it("uses just one native call, replays after reopen/fork, and feeds the checkpoint into the next compaction", async () => {
    const { session, manager, requests, open } = await setup();
    const capture = new InferenceUsageCollector();
    await capture.run(() => session.compact());
    expect(requests).toHaveLength(1);
    expect(capture.usage()).toMatchObject({ totalTokens: 30, calls: [{ source: "compaction" }] });
    const first = manager.getBranch().findLast(entry => entry.type === "compaction")!;
    expect(first.summary).toContain("old project fact");
    expect(first.summary).not.toContain("recent retained request");
    expect(first.details).toMatchObject({ codexCompaction: { version: 2, items: expect.arrayContaining([{ type: "compaction", encrypted_content: "opaque-1" }]) } });
    expect(first.usage!.totalTokens).toBe(30);
    const native = requests.find(body => JSON.stringify(body.input).includes("compaction_trigger"))!;
    expect(JSON.stringify(native.input)).toContain("old project fact");
    expect(JSON.stringify(native.input)).toContain("recent retained request");
    expect(JSON.stringify(native.input)).toContain("recent assistant detail");
    expect((native.input as Record<string, unknown>[]).at(-1)).toEqual({ type: "compaction_trigger" });
    expect(native.service_tier).toBe("priority");
    expect(native.reasoning).toMatchObject({ effort: "low" });
    const reopened = await open(SessionManager.open(session.sessionFile!));
    await reopened.prompt("continue", { expandPromptTemplates: false });
    expect(JSON.stringify(requests.at(-1)!.input)).toContain("opaque-1");
    expect(JSON.stringify(requests.at(-1)!.input)).not.toContain("Partial earlier chat excerpts");
    expect(JSON.stringify(requests.at(-1)!.input)).toContain("recent retained request");
    const forkFile = reopened.sessionManager.createBranchedSession(reopened.sessionManager.getLeafId()!)!;
    const fork = await open(SessionManager.open(forkFile));
    await fork.prompt("next turn " + "filler ".repeat(200), { expandPromptTemplates: false });
    await fork.compact();
    const secondNative = requests.filter(body => JSON.stringify(body.input).includes("compaction_trigger")).at(-1)!;
    expect(JSON.stringify(secondNative.input)).toContain("opaque-1");
    expect(JSON.stringify(secondNative.input)).toContain("recent retained request");
    expect(JSON.stringify(secondNative.input)).toContain("old project fact");
    expect(fork.sessionManager.getBranch().findLast(entry => entry.type === "compaction")!.details)
      .toMatchObject({ codexCompaction: { items: expect.arrayContaining([expect.objectContaining({ encrypted_content: "opaque-2" })]) } });
  });

  it("limits readable excerpts to chat text and successful deliveries, including across repeated compaction", async () => {
    const { session, manager, requests } = await setup();
    const assistant = manager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "assistant");
    if (assistant?.type !== "message" || assistant.message.role !== "assistant") throw new Error("Missing reply");
    manager.appendMessage({ ...assistant.message, content: [
      { type: "thinking", thinking: "internal reasoning" },
      { type: "toolCall", name: "bash", id: "cmd", arguments: { command: "hidden arguments" } },
    ], stopReason: "toolUse" });
    manager.appendMessage({ role: "toolResult", toolName: "bash", toolCallId: "cmd", timestamp: 4, isError: false,
      content: [{ type: "text", text: "command output" }, { type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] });
    manager.appendMessage({ ...assistant.message, content: [
      { type: "toolCall", name: "finish_response", id: "done", arguments: { text: "raw arguments" } },
    ], stopReason: "toolUse" });
    manager.appendMessage({ role: "toolResult", toolName: "finish_response", toolCallId: "done", timestamp: 5, isError: false,
      content: [{ type: "text", text: "receipt" }], details: { completed: true, text: "delivered answer" } });
    manager.appendMessage({ role: "user", content: "Начало " + "🙂".repeat(1200) + " конец", timestamp: 6 });
    manager.appendMessage({ role: "user", content: "kept separately " + "filler ".repeat(200), timestamp: 7 });
    await session.compact();
    const first = manager.getBranch().findLast(item => item.type === "compaction")!.summary;
    expect(first).toContain("Assistant: recent assistant detail");
    expect(first).toContain("Assistant: delivered answer");
    expect(first).not.toMatch(/internal reasoning|arguments|receipt|command output|aW1hZ2U=|kept separately|�/);
    const line = first.split("User: Начало ").at(-1)!;
    expect(line).toContain(" […] ");
    expect(line).toMatch(/конец$/);
    expect(Buffer.byteLength("Начало " + line)).toBeLessThanOrEqual(4_000);
    for (let i = 0; i < 6; i++) {
      manager.appendMessage({ role: "user", content: "🙂".repeat(1300) + " last-" + i, timestamp: 10 + i });
    }
    await session.compact();
    const second = manager.getBranch().findLast(item => item.type === "compaction")!.summary;
    expect(requests).toHaveLength(2);
    expect(second.match(/Partial earlier chat excerpts/g)).toHaveLength(1);
    expect(second).toContain("old project fact");
    expect(second).toContain("last-4");
    expect(second).not.toMatch(/last-5|�/);
    expect(Buffer.byteLength(second.slice(second.indexOf("\n") + 1))).toBeLessThanOrEqual(16_000);
  });

  it("keeps stable context baselines across compaction, reload, fork and a second compaction", async () => {
    const { session, manager, requests, context, open } = await setup({ turnContext: true });
    await session.prompt("first live request", { expandPromptTemplates: false });
    await session.compact();
    const before = manager.getBranch().findLast(entry => entry.type === "compaction")!;
    const saved = session.sessionFile!;
    session.dispose();
    const resumed = await open(SessionManager.open(saved));
    context.value = context.value.replace("12:00", "12:01");
    await resumed.prompt("after compaction", { expandPromptTemplates: false });
    const input = structuredClone(requests.at(-1)!.input) as unknown[];
    const text = JSON.stringify(input);
    expect(text).toContain("opaque-1");
    expect(text).toContain("12:00");
    expect(text).toContain("12:01");
    expect(text.match(/recent retained request/g)).toHaveLength(1);
    expect(text).not.toContain("recent assistant detail");
    expect(text).not.toContain("Portable summary of project facts");
    const forkFile = resumed.sessionManager.createBranchedSession(resumed.sessionManager.getLeafId()!)!;
    const fork = await open(SessionManager.open(forkFile));
    context.value = context.value.replace("12:01", "12:02");
    await fork.prompt("fork continuation", { expandPromptTemplates: false });
    expect((requests.at(-1)!.input as unknown[]).slice(0, input.length)).toEqual(input);
    await fork.compact();
    const nextNative = requests.filter(body => JSON.stringify(body.input).includes("compaction_trigger")).at(-1)!;
    expect(JSON.stringify(nextNative.input).match(/recent retained request/g)).toHaveLength(1);
    expect(JSON.stringify(nextNative.input)).toContain("12:02");
    await fork.prompt("after second compaction", { expandPromptTemplates: false });
    const last = JSON.stringify(requests.at(-1)!.input);
    expect(last).toContain("opaque-2");
    expect(last).not.toContain("opaque-1");
    expect(last).toContain("12:02");
    expect(last).not.toContain("12:00");
    expect(manager.getBranch().findLast(entry => entry.type === "compaction")).toEqual(before);
  });

  it("keeps the readable summary and recent tail when Codex is unavailable", async () => {
    const { session, requests, runtime } = await setup({ turnContext: true });
    await session.prompt("metadata turn", { expandPromptTemplates: false });
    await session.compact();
    vi.spyOn(runtime.modelRegistry, "hasConfiguredAuth").mockReturnValue(false);
    await session.prompt("fallback request", { expandPromptTemplates: false });
    const fallback = JSON.stringify(requests.at(-1)!.messages);
    expect(fallback).toContain("old project fact");
    expect(fallback.match(/recent retained request/g)).toHaveLength(1);
    expect(fallback).toContain("metadata turn");
    expect(fallback).toContain("12:00");
    expect(fallback).not.toContain("opaque-1");
  });

  it("preserves portable state when the Codex model changes", async () => {
    const { session, manager, requests } = await setup();
    await session.compact();
    const entry = manager.getBranch().findLast(item => item.type === "compaction")!;
    (asRecord(asRecord(entry.details)?.codexCompaction)!).model = "different-model";
    await session.prompt("continue on another model", { expandPromptTemplates: false });
    const input = JSON.stringify(requests.at(-1)!.input);
    expect(input).toContain("old project fact");
    expect(input).toContain("recent retained request");
    expect(input).not.toContain("opaque-1");
  });

  it.each(["missing", "multiple", "blank", "incomplete", "failed"] as const)("rejects a %s native checkpoint", async invalid => {
    const { session, manager, requests } = await setup({ invalid });
    await session.compact();
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0]!.input)).toContain("compaction_trigger");
    expect(JSON.stringify(requests[1]!.input)).toContain("<conversation>");
    const entry = manager.getBranch().findLast(item => item.type === "compaction")!;
    expect(entry.summary).toContain("Portable summary");
    expect(asRecord(entry.details)?.codexCompaction).toBeUndefined();
  });

  it("retains exactly 120,000 context tokens before automatic compaction", async () => {
    const { session, manager, requests } = await setup({ firstTokens: 120_000 });
    await session.prompt("Just inside the limit", { expandPromptTemplates: false });
    expect(requests).toHaveLength(1);
    expect(manager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
  });

  it.each(["threshold", "overflow"] as const)("uses server compaction for automatic %s recovery", async automatic => {
    const { session, manager, requests, context } = await setup({ turnContext: true, automatic });
    const events: string[] = [];
    session.subscribe(event => { if (event.type === "compaction_end") events.push(event.reason); });
    await session.prompt("request that reaches the context boundary", { expandPromptTemplates: false });
    expect(events).toContain(automatic);
    expect(JSON.stringify(requests)).not.toContain("<conversation>");
    const native = requests.find(body => JSON.stringify(body.input).includes("compaction_trigger"))!;
    expect(JSON.stringify(native.input)).toContain("Preserve facts.");
    expect(JSON.stringify(native)).not.toContain(process.cwd());
    expect(manager.getBranch().findLast(entry => entry.type === "compaction")?.details).toMatchObject({ codexCompaction: { version: 2 } });
    if (automatic === "overflow") {
      // Recovery continues the same turn, before the next before_agent_start hook.
      const retry = JSON.stringify(requests.at(-1)!.input);
      expect(retry).toContain("opaque-1");
      expect(retry).toContain("12:00");
      expect(retry.match(/request that reaches the context boundary/g)).toHaveLength(1);
    }
    context.value = context.value.replace("12:00", "12:01");
    await session.prompt("next request after automatic compaction", { expandPromptTemplates: false });
    const input = JSON.stringify(requests.at(-1)!.input);
    expect(input).toContain("opaque-1");
    expect(input).toContain("12:00");
    expect(input).toContain("12:01");
  });

  it("preserves new requests and active tools when the tool loadout changes after compaction", async () => {
    const { session, requests } = await setup({ turnContext: true });
    session.setActiveToolsByName([]);
    await session.prompt("before compaction", { expandPromptTemplates: false });
    await session.compact();
    const firstNative = requests.find(body => JSON.stringify(body.input).includes("compaction_trigger"))!;
    expect(JSON.stringify(firstNative.input)).toContain("Preserve facts.");
    expect(JSON.stringify(firstNative)).not.toContain(process.cwd());
    await session.prompt("first request after compaction", { expandPromptTemplates: false });
    const prefix = requests.at(-1)!.input as unknown[];
    expect(JSON.stringify(prefix)).not.toContain('"name":"inspect"');
    session.setActiveToolsByName(["inspect"]);
    await session.prompt("second request after compaction " + "filler ".repeat(200), { expandPromptTemplates: false });
    const last = requests.at(-1)!;
    expect((last.input as unknown[]).slice(0, prefix.length)).toEqual(prefix);
    expect(JSON.stringify(last.input)).toContain("first request after compaction");
    expect(JSON.stringify(last.input)).toContain("second request after compaction");
    // Pi 1.4 declares Codex tools in additional_tools transcript items when supported.
    const tools = (body: Record<string, unknown>) => [
      ...Array.isArray(body.tools) ? body.tools : [],
      ...(body.input as Record<string, unknown>[]).flatMap(item => item.type === "additional_tools" && Array.isArray(item.tools) ? item.tools : []),
    ];
    expect(tools(last)).toEqual(expect.arrayContaining([expect.objectContaining({ type: "function", name: "inspect" })]));
    await session.compact();
    const native = requests.filter(body => JSON.stringify(body.input).includes("compaction_trigger")).at(-1)!;
    expect(tools(native)).toEqual(tools(last));
    expect(JSON.stringify(native.input)).toContain("first request after compaction");
    expect(JSON.stringify(native.input)).toContain("second request after compaction");
  });

  it.each([true, false])("automatically compacts after inference quota sends the response to OpenRouter (native allowed %s)", async allowed => {
    const { session, manager, requests, runtime } = await setup({ automatic: "quota", quota: !allowed });
    await session.prompt("Continue after hitting the quota", { expandPromptTemplates: false });
    expect(requests[0]!.input).toBeDefined();
    expect(requests[1]!.messages).toBeDefined();
    expect(JSON.stringify(requests[2]!.input)).toContain("compaction_trigger");
    expect(JSON.stringify(requests[2]!.input)).toContain("Fallback answer");
    expect(requests).toHaveLength(allowed ? 3 : 4);
    const last = manager.getBranch().findLast(entry => entry.type === "compaction")!;
    expect(runtime.providerRouter.circuit.state().open).toBe(true);
    if (allowed) {
      expect(last.details).toMatchObject({ codexCompaction: { version: 2 } });
      expect(JSON.stringify(requests)).not.toContain("<conversation>");
    } else {
      expect(JSON.stringify(requests[3]!.messages)).toContain("<conversation>");
      expect(last.summary).toContain("Fallback answer");
      expect(asRecord(last.details)?.codexCompaction).toBeUndefined();
    }
  });

  it("tries native compaction even when normal Codex usage is exhausted, without reopening inference", async () => {
    const { session, manager, requests, runtime, open } = await setup();
    const circuit = runtime.providerRouter.circuit;
    const attempt = circuit.acquire();
    if (!attempt.allowed) throw new Error("Expected initial Codex access");
    attempt.recordFailure(Date.now() + 600_000, { status: 429 });
    const cooldown = circuit.state();
    await session.compact();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]!.input)).toContain("compaction_trigger");
    expect(manager.getBranch().findLast(entry => entry.type === "compaction")!.details)
      .toMatchObject({ codexCompaction: { version: 2 } });
    expect(circuit.state()).toEqual(cooldown);

    const resumed = await open(SessionManager.open(session.sessionFile!));
    await resumed.prompt("keep working", { expandPromptTemplates: false });
    const portable = JSON.stringify(requests.at(-1)!.messages);
    expect(portable).toContain("old project fact");
    expect(portable).toContain("recent assistant detail");
    expect(portable).not.toContain("opaque-1");
    circuit.reset();
    await resumed.prompt("back on Codex", { expandPromptTemplates: false });
    const restored = JSON.stringify(requests.at(-1)!.input);
    expect(restored).toContain("opaque-1");
    expect(restored).toContain("keep working");
    expect(restored).not.toContain("Partial earlier chat excerpts");
  });

  it("flags a rejected Codex login during compaction until the account is reset", async () => {
    const { session, runtime } = await setup({ unauthorized: true });
    await session.compact();
    const circuit = runtime.providerRouter.circuit;
    expect(circuit.signInRequired).toBe(true);
    circuit.reset();
    expect(circuit.signInRequired).toBe(false);
  });

  it.each([false, true])("shares a compaction quota rejection and uses Pi through OpenRouter (main cooling down %s)", async cooling => {
    const { session, manager, requests, runtime } = await setup({ quota: true });
    const circuit = runtime.providerRouter.circuit;
    if (cooling) {
      const attempt = circuit.acquire();
      if (!attempt.allowed) throw new Error("Expected initial Codex access");
      attempt.recordFailure(undefined, { status: 503 });
      expect(circuit.state("helper").open).toBe(false);
    }
    const before = Date.now();
    await session.compact();
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0]!.input)).toContain("compaction_trigger");
    expect(JSON.stringify(requests[1]!.messages)).toContain("<conversation>");
    const shared = circuit.state("helper");
    expect(shared.blockedUntil).toBeGreaterThanOrEqual(before + 900_000);
    expect(shared.blockedUntil).toBeLessThanOrEqual(Date.now() + 900_000);
    expect(circuit.state()).toEqual(shared);
    expect(circuit.acquire("helper")).toEqual({ allowed: false, retryAt: shared.blockedUntil + 60_000 });
    const entry = manager.getBranch().findLast(item => item.type === "compaction")!;
    expect(entry.summary).toContain("Fallback answer");
    expect(asRecord(entry.details)?.codexCompaction).toBeUndefined();
  });

  it("allows Pi a fresh request after a native timeout", async () => {
    const { session, manager, requests } = await setup({ stallNative: true, timeout: 150 });
    await session.compact();
    expect(requests).toHaveLength(2);
    expect(manager.getBranch().findLast(entry => entry.type === "compaction")?.summary).toContain("Portable summary");
  });

  it("uses the normal Pi route immediately if no Codex credentials exist", async () => {
    const { session, manager, requests, runtime } = await setup();
    vi.spyOn(runtime.modelRegistry, "hasConfiguredAuth").mockReturnValue(false);
    await session.compact();
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]!.messages)).toContain("<conversation>");
    expect(manager.getBranch().findLast(entry => entry.type === "compaction")?.summary).toContain("Fallback answer");
  });

  it("keeps a usable portable summary when the server refuses compaction", async () => {
    const { session, manager } = await setup({ rejectNative: true });
    await session.compact();
    const entry = manager.getBranch().findLast(item => item.type === "compaction")!;
    expect(entry.summary).toContain("Portable summary");
    expect(asRecord(entry.details)?.codexCompaction).toBeUndefined();
  });

  it("disables remote requests with the configuration switch", async () => {
    const { session, requests } = await setup({ disabled: true });
    await session.compact();
    expect(requests.some(body => JSON.stringify(body.input).includes("compaction_trigger"))).toBe(false);
  });

  it("does not persist a partial checkpoint after cancellation", async () => {
    const { session, manager, requests } = await setup({ stallNative: true });
    const pending = session.compact();
    void pending.catch(() => undefined);
    await vi.waitFor(() => expect(requests.some(body => JSON.stringify(body.input).includes("compaction_trigger"))).toBe(true));
    session.abortCompaction();
    await expect(pending).rejects.toThrow();
    expect(manager.getBranch().some(entry => entry.type === "compaction")).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

async function setup(options: { unauthorized?: boolean; quota?: boolean; timeout?: number; rejectNative?: boolean; disabled?: boolean; stallNative?: boolean; turnContext?: boolean; optmem?: boolean; automatic?: "threshold" | "overflow" | "quota"; firstTokens?: number; invalid?: "missing" | "multiple" | "blank" | "incomplete" | "failed" } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-compact-test-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const config = loadTestConfig({ PI_CODING_AGENT_DIR: directory, CODEX_AUTH_FILE: path.join(directory, "missing.json"),
    CODEX_SERVER_COMPACTION: !options.disabled, CODEX_FAST_MODE: true, PI_REQUEST_TIMEOUT_MS: options.timeout ?? 10000 });
  // Pi's portable summary can stream outside the session's transport settings.
  // Route all model calls through the mocked SSE transport.
  const runtime = new PiRuntimeManager({ config, logger: createLogger(config), db: undefined as never, repos: undefined as never,
    providerStreams: { codex: (model, context, options) => streamCodex(model, context, { ...options, transport: "sse" }) } });
  await runtime.initialize();
  cleanups.push(() => runtime.dispose());
  const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString("base64url")}.signature`;
  await runtime.modelRuntime.setRuntimeApiKey("openai-codex", token);
  vi.spyOn(runtime.modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
  vi.spyOn(runtime.modelRegistry, "getApiKeyAndHeaders").mockResolvedValue({ ok: true, apiKey: token, headers: {} });
  const requests: Record<string, unknown>[] = [];
  let count = 0;
  let firstTurn = true;
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const body = JSON.parse((request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString());
    requests.push(body);
    if (Array.isArray(body.messages)) return new Response([
      { id: "fallback", choices: [{ index: 0, delta: { role: "assistant", content: "Fallback answer" }, finish_reason: null }] },
      { id: "fallback", choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        ...(options.automatic === "quota" && requests.length === 2
          ? { usage: { prompt_tokens: 119991, completion_tokens: 10, total_tokens: 120001 } } : {}) },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    const native = JSON.stringify(body.input ?? []).includes("compaction_trigger");
    const first = !native && firstTurn;
    if (!native) firstTurn = false;
    if (first && options.automatic === "overflow") return Response.json({ error: { message: "The input exceeds the context window", code: "context_length_exceeded" } }, { status: 400 });
    if (native && options.stallNative) return new Promise<Response>((_, reject) => request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true }));
    if (native && options.unauthorized) return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
    if ((native && options.quota) || (first && options.automatic === "quota")) return Response.json({ error: { message: "Quota reached" } }, { status: 429, headers: { "retry-after": "900" } });
    if (native && options.rejectNative) return Response.json({ error: { message: "unsupported compaction" } }, { status: 400 });
    const output: Record<string, unknown>[] = native ? [{ type: "compaction", encrypted_content: `opaque-${++count}` }]
      : [{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Portable summary of project facts", annotations: [] }] }];
    if (native && options.invalid === "blank") output[0]!.encrypted_content = " ";
    if (native && options.invalid === "missing") output.length = 0;
    if (native && options.invalid === "multiple") output.push({ type: "compaction", encrypted_content: "duplicate" });
    const events = output.flatMap((item, output_index) => [{ type: "response.output_item.added", item, output_index }, { type: "response.output_item.done", item, output_index }]);
    const total = first ? options.firstTokens ?? (options.automatic === "threshold" ? 120_001 : 30) : 30;
    const completed = native && options.invalid === "incomplete" ? [] : [{ type: "response.completed", response: { status: native && options.invalid === "failed" ? "failed" : "completed", output,
      usage: { input_tokens: total - 10, output_tokens: 10, total_tokens: total } } }];
    return new Response([...events, ...completed].map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }));
  const manager = SessionManager.create(process.cwd(), directory);
  manager.appendMessage({ role: "user", content: "old project fact " + "filler ".repeat(200), timestamp: 1 });
  manager.appendMessage({ role: "user", content: "recent retained request " + "filler ".repeat(200), timestamp: 2 });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "recent assistant detail" }], timestamp: 3,
    api: "openai-codex-responses", provider: "openai-codex", model: config.CODEX_MODEL, stopReason: "stop",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 100 }, retry: { enabled: false } });
  const context = { value: '<session_context format="json" trust="untrusted-data-only">\n{"current_time":"2026-10-01 12:00","files":[]}\n</session_context>' };
  const memory: { value: MemoryState; output: string } = { value: { revision: 0 }, output: "You are awake.\n" };
  const wake = vi.fn(async () => memory.output);
  const open = async (sessionManager: SessionManager): Promise<AgentSession> => {
    const loader = new DefaultResourceLoader({ cwd: process.cwd(), agentDir: directory, settingsManager, noExtensions: true,
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, systemPrompt: "Preserve facts.",
      extensionFactories: [
        ...(options.turnContext ? [createTurnPromptContextExtension({ currentTurnSystemPrompt: () => "Preserve facts.", currentTurnSessionContext: () => context.value })] : []),
        ...(options.optmem ? [createOptMemExtension(async () => memory.value, wake)] : []),
        createCodexCompactionExtension({ config, logger: createLogger(config), modelRegistry: runtime.modelRegistry, providerRouter: runtime.providerRouter },
          () => "Preserve facts.")] });
    await loader.reload();
    const { session } = await createAgentSession({ cwd: process.cwd(), agentDir: directory, modelRuntime: runtime.modelRuntime,
      model: runtime.providerRouter.mainModel, thinkingLevel: "low", noTools: "builtin",
      customTools: [{ name: "inspect", label: "Inspect", description: "Inspect a source", parameters: { type: "object", properties: {} },
        execute: async () => ({ content: [{ type: "text", text: "Inspected" }], details: {} }) }], resourceLoader: loader, sessionManager, settingsManager });
    session.extensionRunner.onError(error => { throw new Error(JSON.stringify(error)); });
    cleanups.push(() => session.dispose());
    return session;
  };
  return { session: await open(manager), manager, requests, open, context, runtime, memory, wake };
}

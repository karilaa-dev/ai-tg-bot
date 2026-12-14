import { buildSessionProjection, SessionManager, type InlineExtension, type SessionMessageEntry, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { createContextPruningExtension, pruneOldToolResults } from "../../src/pi/contextPruning.js";
import { inferenceUsageFromEntries } from "../../src/pi/usage.js";

describe("Pi context pruning", () => {
  it("shortens old successful results while retaining sources, artifacts and validation", () => {
    const manager = SessionManager.inMemory();
    const sourceUrl = "https://example.com/important-source";
    const oldText = `${"head ".repeat(1800)}${sourceUrl}${" tail".repeat(1800)}`;
    const research = appendResult(manager, { toolName: "web_extract", content: [{ type: "text", text: oldText }], details: { results: [{ url: sourceUrl }] } });
    const vision = appendResult(manager, { toolName: "inspect_workspace_images", content: [
      { type: "text", text: "final_png=/model.final.png\nstl=/model.stl" },
      { type: "image", data: "large-image-data", mimeType: "image/png" },
    ], details: { path: "/model.final.png" } });
    const failure = appendResult(manager, { isError: true, content: [{ type: "text", text: oldText }] });
    const validation = appendResult(manager, { toolName: "validate_office_file", content: [{ type: "text", text: oldText }], details: { status: "passed", path: "/final.pptx" } });
    const terminal = appendResult(manager, { toolName: "finish_response", content: [{ type: "text", text: oldText }] });
    const memory = appendResult(manager, { toolName: "memo", content: [{ type: "text", text: oldText }] });
    const small = appendResult(manager, { content: [{ type: "text", text: "Still useful small result" }] });
    const recent = Array.from({ length: 6 }, () => appendResult(manager, { content: [{ type: "image", data: "recent-image", mimeType: "image/png" }] }));
    const originals = structuredClone(manager.getEntries());
    const usage = inferenceUsageFromEntries(originals);
    const originalLeaf = manager.getLeafId()!;

    const report = vi.fn();
    const edits = pruneOldToolResults(buildSessionProjection(manager.getBranch()).entries, { report });
    expect(report).toHaveBeenCalledExactlyOnceWith([
      { tool: "web_extract", newResults: 0, earlierResults: 1, beforeEstimatedTokens: expect.any(Number), afterEstimatedTokens: expect.any(Number), omittedImages: 0 },
      { tool: "inspect_workspace_images", newResults: 0, earlierResults: 1, beforeEstimatedTokens: expect.any(Number), afterEstimatedTokens: expect.any(Number), omittedImages: 1 },
    ]);
    expect(edits.map((edit) => edit.targetId)).toEqual([research, vision]);
    for (const edit of edits) manager.appendContextEdit(edit.targetId, edit.replacement);
    const projected = buildSessionProjection(manager.getBranch()).entries;
    const text = projected.find((entry) => entry.sourceEntry.id === research)!.messages[0]!;
    expect(JSON.stringify(text)).toContain(sourceUrl);
    expect(JSON.stringify(text).length).toBeLessThan(oldText.length / 2);
    const inspected = projected.find((entry) => entry.sourceEntry.id === vision)!.messages[0]!;
    expect(JSON.stringify(inspected)).toContain("/model.final.png");
    expect(JSON.stringify(inspected)).toContain("/model.stl");
    if (inspected.role !== "toolResult") throw new Error("Expected tool result");
    expect(inspected.content.every((part) => part.type === "text")).toBe(true);
    for (const id of [failure, validation, terminal, memory, small, ...recent]) {
      expect(projected.find((entry) => entry.sourceEntry.id === id)!.messages[0])
        .toEqual(originals.find((entry): entry is SessionMessageEntry => entry.id === id && entry.type === "message")!.message);
    }
    expect(manager.getEntries().slice(0, originals.length)).toEqual(originals);
    expect(inferenceUsageFromEntries(manager.getEntries())).toEqual(usage);
    expect(pruneOldToolResults(projected)).toEqual([]);

    manager.branch(originalLeaf);
    expect(buildSessionProjection(manager.getBranch()).entries.find((entry) => entry.sourceEntry.id === vision)!.messages[0])
      .toEqual(originals.find((entry): entry is SessionMessageEntry => entry.id === vision && entry.type === "message")!.message);
  });

  it("bounds a burst of new text before first use without losing image blocks, Unicode or original results", () => {
    const manager = SessionManager.inMemory();
    const image = { type: "image" as const, data: "preview", mimeType: "image/jpeg" };
    const text = "start-" + "🙂я".repeat(20_000) + "-end";
    const ids = Array.from({ length: 12 }, () => appendResult(manager, {
      toolName: "bash", content: [{ type: "text", text }, { type: "text", text: "label" }, image],
    }));
    const small = appendResult(manager, {});
    const entries = manager.buildSessionProjection().entries;
    const report = vi.fn();
    const edits = pruneOldToolResults(entries, { currentIds: [...ids, small], report });
    expect(report).toHaveBeenCalledExactlyOnceWith([{
      tool: "bash", newResults: 12, earlierResults: 0, omittedImages: 0,
      beforeEstimatedTokens: expect.any(Number), afterEstimatedTokens: expect.any(Number),
    }]);
    const [summary] = report.mock.calls[0]![0];
    expect(summary.beforeEstimatedTokens).toBeGreaterThan(summary.afterEstimatedTokens);
    expect(edits.map(edit => edit.targetId)).toEqual(ids);
    const excerpts = edits.map(edit => {
      const content = edit.replacement!.content;
      expect(content).toEqual([{ type: "text", text: expect.stringMatching(/^start-.*truncated.*-end$/su) }, { type: "text", text: "label" }, image]);
      if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("Expected text");
      expect(content[0].text).not.toContain("�");
      return Buffer.byteLength(content[0].text) + 5;
    });
    expect(excerpts.reduce((total, bytes) => total + bytes, 6)).toBeLessThanOrEqual(96_000);
    expect(manager.getEntry(ids[0]!)).toMatchObject({ message: { content: [{ type: "text", text }, { type: "text", text: "label" }, image] } });
  });

  it("shares the text limit across many interleaved codemode results without changing images", () => {
    const manager = SessionManager.inMemory();
    const content = Array.from({ length: 130 }, (_, i) => [
      { type: "text" as const, text: "a".repeat(500) },
      { type: "image" as const, data: String(i), mimeType: "image/png" },
    ]).flat();
    const id = appendResult(manager, { toolName: "codemode", content });
    const [edit] = pruneOldToolResults(manager.buildSessionProjection().entries, { currentIds: [id] });
    const parts = edit!.replacement!.content;
    if (!Array.isArray(parts)) throw new Error("Expected content blocks");
    expect(parts.filter(part => part.type === "image")).toEqual(content.filter(part => part.type === "image"));
    expect(parts.reduce((n, part) => n + (part.type === "text" ? Buffer.byteLength(part.text) : 0), 0)).toBeLessThanOrEqual(32_000);
  });

  it("keeps every source and extraction failure visible when a tool returns multiple long pages", () => {
    const manager = SessionManager.inMemory();
    const results = Array.from({ length: 5 }, (_, index) => ({
      url: `https://example.org/${index}`, content: 'a\n"🙂'.repeat(4000), chars: 20000, truncated: false,
    }));
    const failed_results = [{ url: "https://example.org/error", error: "404" }];
    const text = JSON.stringify({ results, failed_results });
    const id = appendResult(manager, { toolName: "web_extract", content: [{ type: "text", text }], details: { results, failed_results } });
    const edits = pruneOldToolResults(manager.buildSessionProjection().entries, { currentIds: [id] });
    const content = edits[0]!.replacement!.content;
    if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("Expected text");
    expect(Buffer.byteLength(content[0].text)).toBeLessThanOrEqual(32_000);
    expect(JSON.parse(content[0].text)).toMatchObject({ failed_results,
      results: results.map(({ url }) => ({ url, chars: 20000, truncated: true, content: expect.stringContaining("truncated") })),
    });
  });

  it("retains citations, diagnostics and short fields when balancing structured responses", () => {
    const manager = SessionManager.inMemory();
    const long = "漢字🙂".repeat(6000);
    const citations = [{ title: "A", url: "https://example.org/cited" }];
    const results = [{ ...citations[0], snippet: "Brief" }];
    const command = { stdout: long, stderr: long, exit_code: 10, stdout_truncated: false, stderr_truncated: false };
    const add = (toolName: string, data: ToolResultMessage["details"]) => appendResult(manager, {
      toolName, content: [{ type: "text", text: JSON.stringify(data) }], details: data,
    });
    const currentIds = [add("web_search", { answer: long, citations, results }), add("bash", command)];
    const [search, shell] = pruneOldToolResults(manager.buildSessionProjection().entries, { currentIds }).map(edit => {
      const content = edit.replacement!.content;
      if (!Array.isArray(content) || content[0]?.type !== "text") throw new Error("Expected text");
      expect(Buffer.byteLength(content[0].text)).toBeLessThanOrEqual(32_000);
      return JSON.parse(content[0].text);
    });
    expect(search).toEqual({ citations, results, answer: expect.stringContaining("truncated") });
    expect(shell).toEqual({ stdout: expect.stringContaining("truncated"), stderr: expect.stringContaining("truncated"),
      exit_code: 10, stdout_truncated: true, stderr_truncated: true });
  });

  it("does not reintroduce oversized URLs while shortening old output", () => {
    const manager = SessionManager.inMemory();
    const url = "https://example.org/" + "a".repeat(90_000);
    appendResult(manager, { toolName: "web_extract", content: [{ type: "text", text: url }], details: { url } });
    for (let index = 0; index < 6; index++) appendResult(manager, {});
    const edits = pruneOldToolResults(manager.buildSessionProjection().entries);
    expect(JSON.stringify(edits[0]!.replacement).length).toBeLessThan(6000);
  });

  it("keeps structured failures even when an older tool did not set isError", () => {
    const manager = SessionManager.inMemory();
    appendResult(manager, { content: [{ type: "text", text: "failure".repeat(1200) }], details: { exit_code: 7 } });
    for (let index = 0; index < 6; index++) appendResult(manager, {});
    expect(pruneOldToolResults(buildSessionProjection(manager.getBranch()).entries)).toEqual([]);
  });

  it("keeps partially failed research and scripts with failed or incomplete nested calls", () => {
    const manager = SessionManager.inMemory();
    const content = [{ type: "text" as const, text: "research output ".repeat(600) }];
    appendResult(manager, { content, toolName: "web_extract", details: { failed_results: [{ url: "https://example.com/missing", error: "not found" }] } });
    appendResult(manager, { content, toolName: "codemode", nestedCalls: { complete: true, calls: [{ id: "nested-1", name: "web_search", status: "error", error: "failed" }] } });
    appendResult(manager, { content, toolName: "codemode", nestedCalls: { complete: false, calls: [] } });
    for (let index = 0; index < 6; index++) appendResult(manager, {});

    expect(pruneOldToolResults(buildSessionProjection(manager.getBranch()).entries)).toEqual([]);
  });

  it("releases only complete reviewed preview batches and preserves results from the current response", () => {
    const manager = SessionManager.inMemory();
    const revision = appendPreview(manager, [1, 2], "other-file");
    const partial = appendPreview(manager, [2, 25]);
    const reviewed = Array.from({ length: 6 }, (_, i) => appendPreview(manager, [1, 2, 3, 4].map(page => i * 4 + page)));
    const validation = appendResult(manager, { toolName: "validate_office_file" });
    const next = appendPreview(manager, [26, 27]);
    const recheck = appendPreview(manager, [1]);
    const options = { currentIds: [validation, next, recheck], office: {
      pagesPassed: (hash: string, pages: number[]) => hash === "deck" && pages.every(page => page <= 24),
    } };
    const edits = pruneOldToolResults(manager.buildSessionProjection().entries, options);
    expect(edits.map(edit => edit.targetId)).toEqual(reviewed);
    expect(JSON.stringify(edits[0]?.replacement)).toContain("/deck.pptx");
    expect(JSON.stringify(edits[0]?.replacement)).toContain("[1,2,3,4]");
    expect(JSON.stringify(edits)).not.toMatch(/image-data|review_due/);
    for (const edit of edits) manager.appendContextEdit(edit.targetId, edit.replacement);
    const projected = manager.buildSessionProjection().entries;
    for (const id of [revision, partial, next, recheck]) {
      expect(JSON.stringify(projected.find(entry => entry.sourceEntry.id === id)?.messages)).toContain("image-data");
    }
    expect(pruneOldToolResults(projected, options)).toEqual([]);
  });

  it("batches frequent partial reviews instead of invalidating the prefix for every preview", () => {
    const manager = SessionManager.inMemory();
    const office = { pagesPassed: () => true };
    const ids = [];
    for (let page = 1; page <= 24; page++) {
      ids.push(appendPreview(manager, [page]));
      const review = appendResult(manager, { toolName: "validate_office_file" });
      const edits = pruneOldToolResults(manager.buildSessionProjection().entries, { currentIds: [review], office });
      expect(edits.map(edit => edit.targetId)).toEqual(page === 24 ? ids : []);
    }
  });

  it("keeps a full review batch in view if the model ignores the review reminder", () => {
    const manager = SessionManager.inMemory();
    const ids = Array.from({ length: 48 }, (_, i) => appendPreview(manager, [i + 1]));
    const entries = manager.buildSessionProjection().entries;
    expect(pruneOldToolResults(entries, { currentIds: [ids[47]!] })).toEqual([]);
    const latest = appendPreview(manager, [49]);
    const edits = pruneOldToolResults(manager.buildSessionProjection().entries, { currentIds: [latest] });
    expect(edits.map(edit => edit.targetId)).toEqual(ids.slice(0, 24));
  });

  it("makes room for new images near compaction without hiding the current batch or recording a review", () => {
    const manager = SessionManager.inMemory();
    const ids = Array.from({ length: 9 }, (_, i) => appendPreview(manager, [i + 1]));
    const entries = manager.buildSessionProjection().entries;
    const currentIds = ids.slice(-2);
    expect(pruneOldToolResults(entries, { currentIds, remainingTokens: 10_000 })).toEqual([]);
    const edits = pruneOldToolResults(entries, { currentIds, remainingTokens: 2_000 });
    expect(edits.map(edit => edit.targetId)).toEqual(ids.slice(0, 3));
    expect(JSON.stringify(edits)).not.toMatch(/passed|approved/);
  });

  it("bounds deferred results by count, estimated tokens and available context", () => {
    const manager = SessionManager.inMemory();
    const long = { content: [{ type: "text" as const, text: "a".repeat(6200) }] };
    const ids = Array.from({ length: 11 }, () => appendResult(manager, long));
    const entries = manager.buildSessionProjection().entries;
    const options = { currentIds: [ids[10]!] };
    expect(pruneOldToolResults(entries, options)).toEqual([]);
    expect(pruneOldToolResults(entries, { ...options, remainingTokens: 500 }).map(edit => edit.targetId)).toEqual(ids.slice(0, 5));
    const last = appendResult(manager, long);
    const batch = pruneOldToolResults(manager.buildSessionProjection().entries, { currentIds: [last] });
    expect(batch.map(edit => edit.targetId)).toEqual(ids.slice(0, 6));
    const parallel = [...ids, last];
    expect(pruneOldToolResults(manager.buildSessionProjection().entries, { currentIds: parallel, remainingTokens: 10 })).toEqual([]);

    const huge = SessionManager.inMemory();
    const large = appendResult(huge, { content: [{ type: "text", text: "b".repeat(100_000) }] });
    const recent = Array.from({ length: 6 }, () => appendResult(huge, {}));
    expect(pruneOldToolResults(huge.buildSessionProjection().entries, { currentIds: recent }).map(edit => edit.targetId)).toEqual([large]);
  });

  it("appends edits at the turn boundary without requesting another inference cycle", async () => {
    const manager = SessionManager.inMemory();
    appendResult(manager, { content: [{ type: "image", data: "old", mimeType: "image/png" }] });
    for (let index = 0; index < 6; index++) appendResult(manager, {});
    let handler!: (event: TurnEndEvent) => unknown;
    const extension = createContextPruningExtension({ pagesPassed: () => false }, () => 120_000) as Exclude<InlineExtension, Function>;
    await extension.factory({ on: (name: string, fn: typeof handler) => { if (name === "turn_end") handler = fn; } } as never);
    const previous = { type: "custom" as const, customType: "other-extension", data: {} };
    const event = { outcome: "completed", entries: [previous], message: { role: "assistant", usage: { totalTokens: 100 } },
      toolResultEntryIds: [], context: { contextEntries: buildSessionProjection(manager.getBranch()).entries } } as unknown as TurnEndEvent;

    expect(handler(event)).toMatchObject({ entries: [previous, { type: "context_edit" }] });
    expect(handler(event)).not.toHaveProperty("continue");
    expect(handler({ ...event, outcome: "aborted" })).toBeUndefined();
  });
});

function appendPreview(manager: SessionManager, pages: number[], hash = "deck") {
  return appendResult(manager, {
    toolName: "render_office_preview",
    details: { rendered: true, path: "/deck.pptx", source_sha256: hash, images: pages.map(page => ({ page })) },
    content: [{ type: "text", text: "review_due" }, ...pages.map(() => ({ type: "image" as const, data: "image-data", mimeType: "image/png" }))],
  });
}

function appendResult(manager: SessionManager, overrides: Partial<ToolResultMessage>): string {
  const toolName = overrides.toolName ?? "web_search";
  const toolCallId = `call-${manager.getEntries().length}`;
  manager.appendMessage({
    role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: {} }],
    api: "openai-completions", provider: "openrouter", model: "openai/gpt-6.1-sol", stopReason: "toolUse", timestamp: 0,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  } satisfies AssistantMessage);
  return manager.appendMessage({ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "result" }], isError: false, timestamp: 0, ...overrides });
}

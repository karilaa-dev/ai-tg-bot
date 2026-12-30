import { describe, expect, it } from "vitest";
import { StreamShaper } from "../../src/ai/shaper.js";
import { fixtureUuid } from "./uuid.js";

describe("StreamShaper", () => {
  it("tracks public summaries separately from assistant updates after filtering hidden sections", () => {
    const shaper = new StreamShaper();
    shaper.onReasoningDelta("<!-- hidden -->", true);
    shaper.onReasoningDelta("Checking");
    shaper.onReasoningDelta(" files");
    shaper.onReasoningDelta("Reviewing results", true);
    shaper.onReasoningDelta("Tests passed");
    expect(shaper.runSummary()).toMatchObject({ reasoningSummaries: ["Checking files", "Reviewing results", "Tests passed"], summaryIndices: [1] });
  });

  it("keeps a literal trailing bracket once a reasoning block is complete", () => {
    const shaper = new StreamShaper();
    shaper.onReasoningDelta("Checking [");
    expect(shaper.streamingThinkingMd().trim()).toBe("Checking");
    expect(shaper.runSummary(true).reasoningSummaries.join("").trim()).toBe("Checking");
    expect(shaper.runSummary().reasoningSummaries).toEqual(["Checking ["]);
  });

  it("never previews partial attachment markers in either stream", () => {
    const shaper = new StreamShaper();
    shaper.onTextDelta("Done");
    shaper.onReasoningDelta("Checking");
    for (const char of `[[chat-file:${fixtureUuid(1)}]]`) {
      shaper.onTextDelta(char);
      shaper.onReasoningDelta(char);
      expect(shaper.finalAnswer()).toBe("Done");
      expect(shaper.streamingThinkingMd()).toBe("Checking");
    }
    shaper.onTextDelta(" in [Japan](https://example.com)");
    expect(shaper.finalAnswer()).toBe("Done in [Japan](https://example.com)");
    expect(shaper.runSummary().reasoningSummaries).toEqual(["Checking"]);
  });

  it("counts chat and workspace image references without exposing their identifiers", () => {
    const s = new StreamShaper();
    s.onToolCall("generate_image", { prompt: "Blend", references: [{ file_id: fixtureUuid(2) }, { path: "/private.png" }] });
    expect(s.toolStatusMd()).toContain("Blend +2 refs");
    expect(s.toolStatusMd()).not.toContain("private.png");
  });

  it("shows UUID file subjects while keeping message IDs numeric", () => {
    const s = new StreamShaper();
    s.onToolCall("search_in_file", { file_id: fixtureUuid(1) });
    s.onToolCall("materialize_chat_files", { file_ids: [fixtureUuid(2), fixtureUuid(3), 4, "invalid"] });
    s.onToolCall("load_message", { message_id: 42 });
    expect(s.toolStatusMd()).toContain(`<code>#${fixtureUuid(1)}</code>`);
    expect(s.toolStatusMd()).toContain(`<code>#${fixtureUuid(2)}, #${fixtureUuid(3)}</code>`);
    expect(s.toolStatusMd()).toContain("<code>#42</code>");
    expect(s.toolStatusMd()).not.toContain("invalid");
  });

  it("retains reasoning and tool summaries without provisional answers", () => {
    const s = new StreamShaper();
    s.onReasoningDelta([
      "Comparing runtimes effectively",
      "For comparing runtimes, I will inspect the available data.",
    ].join("\n"));
    s.onReasoningDelta([
      "",
      "",
      "Creating files and verification",
      "I need to create output files and verify them.",
    ].join("\n"));
    s.onReasoningDelta("\n\n<!-- -->");
    s.onTextDelta("I will check this first.");
    s.onToolCall("web_search", { query: "alpha" });
    s.onToolResult("web_search", "5 results");

    expect(s.streamingThinkingMd()).toContain("For comparing runtimes, I will inspect the available data.");
    expect(s.streamingThinkingMd()).toContain("I need to create output files and verify them.");
    expect(s.streamingThinkingMd()).toContain("🔎 Searching web <code>alpha</code> (5 results)");
    expect(s.streamingThinkingMd()).not.toContain("I will check this first");
    expect(s.runSummary()).toEqual({
      reasoningSummaries: [
        "Comparing runtimes effectively\nFor comparing runtimes, I will inspect the available data.",
        "Creating files and verification\nI need to create output files and verify them.",
      ],
      toolCallCount: 1,
      toolCounts: [{ label: "🔎 Searching web", count: 1 }],
    });
  });

  it("normalizes streamed reasoning comment separators before rendering and persistence", () => {
    const s = new StreamShaper();
    s.onReasoningDelta("**Planning file reading**<!");
    expect(s.streamingThinkingMd()).toBe("**Planning file reading**");

    s.onReasoningDelta("-- -->**Searching the chapter**<!-- -->**Summarizing results**");

    const expected = [
      "**Planning file reading**",
      "**Searching the chapter**",
      "**Summarizing results**",
    ].join("\n\n");
    expect(s.streamingThinkingMd()).toBe(expected);
    expect(s.streamingThinkingMd()).not.toContain("<!--");
    expect(s.runSummary()).toEqual({
      reasoningSummaries: [expected],
      toolCallCount: 0,
      toolCounts: [],
    });
  });

  it("keeps consecutive protocol reasoning blocks separate without an intervening tool call", () => {
    const s = new StreamShaper();
    s.onReasoningStart();
    s.onReasoningDelta("**Planning image ");
    s.onReasoningDelta("sourcing**");
    s.onReasoningEnd();
    s.onReasoningStart();
    s.onReasoningDelta("**Evaluating image placement and slide restructuring**");
    s.onReasoningEnd();

    expect(s.streamingThinkingMd()).toBe([
      "**Planning image sourcing**",
      "**Evaluating image placement and slide restructuring**",
    ].join("\n\n"));
    expect(s.streamingThinkingMd()).not.toContain("****");
    expect(s.runSummary()).toEqual({
      reasoningSummaries: [
        "**Planning image sourcing**",
        "**Evaluating image placement and slide restructuring**",
      ],
      toolCallCount: 0,
      toolCounts: [],
    });
  });

  it("separates provider-concatenated titled reasoning sections", () => {
    const s = new StreamShaper();
    s.onReasoningStart();
    s.onReasoningDelta([
      "**Planning the deck**",
      "",
      "I will use a simple visual system.**Designing the slides**",
      "",
      "I will create the layouts next.",
    ].join("\n"));
    s.onReasoningEnd();

    expect(s.streamingThinkingMd()).toBe([
      "**Planning the deck**",
      "",
      "I will use a simple visual system.",
      "",
      "**Designing the slides**",
      "",
      "I will create the layouts next.",
    ].join("\n"));
    expect(s.runSummary().reasoningSummaries).toEqual([s.streamingThinkingMd()]);
  });

  it("keeps ordinary end-of-line bold text inline", () => {
    const s = new StreamShaper();
    s.onReasoningStart();
    s.onReasoningDelta("The answer is **yes**");
    s.onReasoningEnd();

    expect(s.streamingThinkingMd()).toBe("The answer is **yes**");
    expect(s.runSummary().reasoningSummaries).toEqual(["The answer is **yes**"]);
  });

  it("updates repeated tool calls for the same subject without x-count suffixes", () => {
    const s = new StreamShaper();
    s.onToolCall("web_search", { query: "alpha" });
    s.onToolResult("web_search", "5 results");
    s.onToolCall("web_search", { query: "alpha" });
    expect(s.toolStatusMd()).toBe("🔎 Searching web <code>alpha</code>");
    s.onToolResult("web_search", "2 results");
    expect(s.toolStatusMd()).toBe("🔎 Searching web <code>alpha</code> (2 results)");
    expect(s.runSummary()).toEqual({
      reasoningSummaries: [],
      toolCallCount: 2,
      toolCounts: [{ label: "🔎 Searching web", count: 2 }],
    });
  });

  it("registers a tool result arriving with no prior tool call", () => {
    const s = new StreamShaper();
    s.onToolResult("web_search", "5 results");
    expect(s.toolStatusMd()).toBe("🔎 Searching web (5 results)");
    expect(s.runSummary()).toEqual({
      reasoningSummaries: [],
      toolCallCount: 0,
      toolCounts: [],
    });
  });

  it("keeps separate status lines for different tool subjects", () => {
    const s = new StreamShaper();
    s.onToolCall("web_search", { query: "alpha" });
    s.onToolResult("web_search", "5 results");
    s.onToolCall("web_search", { query: "beta" });
    s.onToolResult("web_search", "2 results");

    expect(s.toolStatusMd()).toBe([
      "🔎 Searching web <code>alpha</code> (5 results)",
      "🔎 Searching web <code>beta</code> (2 results)",
    ].join("\n"));
  });

  it("names loaded skills in live status, final thinking, and tool counts", () => {
    const s = new StreamShaper();
    s.onToolCall("read", { path: "/app/skills/pptxgenjs/SKILL.md" });
    expect(s.toolStatusMd()).toBe("📚 Loading skill <code>pptxgenjs</code>");
    s.onToolResult("read", "loaded");
    s.onToolCall("read", { path: "skills/xlsx/SKILL.md" });
    expect(s.streamingThinkingMd()).toContain("📚 Loading skill <code>xlsx</code>");
    expect(s.runSummary().toolCounts).toEqual([
      { label: "📚 Loading skill <code>pptxgenjs</code>", count: 1 },
      { label: "📚 Loading skill <code>xlsx</code>", count: 1 },
    ]);
  });

  it("escapes skill names and treats supporting files as file reads", () => {
    const s = new StreamShaper();
    s.onToolCall("read", { path: "skills/<example>/SKILL.md" });
    expect(s.toolStatusMd()).toContain("<code>&lt;example&gt;</code>");
    s.onToolCall("read", { path: "skills/xlsx/references/formulas.md" });
    expect(s.toolStatusMd()).toContain("📖 Reading file <code>skills/xlsx/references/formulas.md</code>");
  });

});

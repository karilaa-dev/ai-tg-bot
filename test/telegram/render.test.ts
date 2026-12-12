import { describe, expect, it } from "vitest";
import { renderAnswerDraft, renderDraft, renderFinalAnswer, renderFinalThinking } from "../../src/telegram/render.js";

describe("Telegram rich messages", () => {
  const t = (key: string, params?: Record<string, string | number>) => {
    if (key === "thinking-placeholder") return "Thinking...";
    if (key === "thinking-summary-running") return `Thinking for ${params?.time}`;
    if (key === "thinking-summary-generating-image") return `Generating image for ${params?.time}`;
    if (key === "thinking-summary-final") return `Thought for ${params?.time}`;
    return key;
  };

  it.each(["characters", "blocks", "single cell"])("keeps compact tables valid when splitting by %s", kind => {
    const rows = kind === "blocks" ? 600 : kind === "single cell" ? 1 : 200;
    const size = kind === "single cell" ? 70_000 : kind === "characters" ? 160 : 5;
    const data = Array.from({ length: rows }, (_, index) => `row-${index}-${"x".repeat(size)}-end-${index}`);
    const answer = `| Value |\n| --- |\n${data.map(value => `| ${value} |`).join("\n")}`;
    const parts = renderFinalAnswer({ answerMd: answer });
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const markdown = part.markdown ?? "";
      const stack: string[] = [];
      for (const match of markdown.matchAll(/<(\/?)(table|tr|th|td)\b[^>]*>/g)) {
        if (match[1]) expect(stack.pop()).toBe(match[2]);
        else stack.push(match[2]!);
      }
      expect(stack).toEqual([]);
      expect(markdown).toContain("<table compact>");
      expect(Array.from(markdown).length).toBeLessThanOrEqual(32768);
      expect((markdown.match(/<tr>/g)?.length ?? 0) + 2).toBeLessThanOrEqual(500);
    }
    const text = parts.map(part => (part.markdown ?? "").replace(/<[^>]*>/g, "")).join("");
    for (const value of data) expect(text).toContain(value);
    if (kind !== "characters") return;
    const draft = renderAnswerDraft(answer).markdown ?? "";
    expect(draft).toContain("<table compact>");
    expect(draft).toContain(`-end-${rows - 1}`);
    expect(draft.trimEnd()).toMatch(/<\/table>$/);
    const thinkingDraft = renderDraft({ thinkingMd: answer, answerMd: "", elapsedMs: 0, t }).markdown ?? "";
    expect(thinkingDraft.match(/<table\b/g)?.length ?? 0).toBe(thinkingDraft.match(/<\/table>/g)?.length ?? 0);
    expect(thinkingDraft).not.toContain("[truncated]");
  });

  it("caps thinking without cutting through blank lines inside an HTML table", () => {
    const rows = Array.from({ length: 165 }, (_, index) => `<tr><td>row-${index}-${"x".repeat(160)}-end-${index}</td></tr>`);
    const thinking = `<table>\n\n${rows.join("\n\n")}\n\n</table>`;
    const draft = renderDraft({ thinkingMd: thinking, answerMd: "", elapsedMs: 0, t });
    const final = renderFinalThinking({ thinkingLog: thinking, elapsedMs: 0, t });
    for (const payload of [draft, ...final]) {
      const markdown = payload.markdown ?? "";
      expect(markdown.match(/<table\b/g)?.length ?? 0).toBe(markdown.match(/<\/table>/g)?.length ?? 0);
      expect(Array.from(markdown).length).toBeLessThanOrEqual(32768);
    }
  });

  it("closes and reopens oversized code fences across split rich messages", () => {
    const answer = `\`\`\`ts\n${"const value = 1;\n".repeat(4000)}\`\`\``;
    const parts = renderFinalAnswer({ answerMd: answer });

    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const markdown = part.markdown ?? "";
      expect(markdown.match(/^```/gm)?.length ?? 0).toBeGreaterThanOrEqual(2);
      expect((markdown.match(/^```/gm)?.length ?? 0) % 2).toBe(0);
      expect(Buffer.byteLength(markdown, "utf8")).toBeLessThanOrEqual(32768);
    }
    expect(parts.slice(1).some((part) => (part.markdown ?? "").startsWith("```ts\n"))).toBe(true);
  });

  it("normalizes oversized reopened fence wrappers and keeps every emitted part within rich limits", () => {
    const oversizedFenceOpener = `\`\`\`${"<p>".repeat(600)}`;
    const answer = `${oversizedFenceOpener}\n${"z".repeat(70_000)}fence-tail\n\`\`\``;
    const parts = renderFinalAnswer({ answerMd: answer });

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.markdown ?? "").join("")).toContain("fence-tail");
    expect(parts.some((part) => (part.markdown ?? "").includes("[truncated]"))).toBe(false);
    for (const part of parts) {
      const markdown = part.markdown ?? "";
      const nonEmptyLines = markdown.split("\n").filter((line) => line.trim()).length;
      const explicitBlocks = markdown.match(
        /<(?:details|p|footer|hr|ul|ol|li|table|tr|blockquote|aside|figure|pre|h[1-6]|tg-(?:math-block|map|collage|slideshow|thinking))\b/gi,
      )?.length ?? 0;
      const media = (markdown.match(/!\[[^\]]*\]\([^)\n]+\)/g)?.length ?? 0)
        + (markdown.match(/<(?:img|video|audio)\b/gi)?.length ?? 0);
      expect(Array.from(markdown).length).toBeLessThanOrEqual(32768);
      expect(nonEmptyLines + explicitBlocks).toBeLessThanOrEqual(500);
      expect(media).toBeLessThanOrEqual(50);
    }
  });

  it("normalizes an exact-limit fence wrapper before streaming fenced content", () => {
    const exactLimitFenceOpener = `\`\`\`${"x".repeat(32760)}`;
    const parts = renderFinalAnswer({ answerMd: `${exactLimitFenceOpener}\nABC\n\`\`\`` });

    expect(parts).toHaveLength(2);
    expect(parts[1]?.markdown).toBe("```\nABC\n```");
    expect(parts.every((part) => Array.from(part.markdown ?? "").length <= 32768)).toBe(true);
    expect(parts.some((part) => Array.from(part.markdown ?? "").length === 1)).toBe(false);
  });

  it("uses Telegram's UTF-8 character limit rather than splitting by encoded byte size", () => {
    const answer = "🙂".repeat(40_000);
    const parts = renderFinalAnswer({ answerMd: answer });

    expect(parts).toHaveLength(2);
    expect(parts.map((part) => part.markdown ?? "").join("")).toBe(answer);
    expect(parts.every((part) => Array.from(part.markdown ?? "").length <= 32768)).toBe(true);
  });

  it("continues in a new message before exceeding the rich-message block limit", () => {
    const answer = Array.from({ length: 600 }, (_, index) => `- item ${index + 1}`).join("\n");
    const parts = renderFinalAnswer({ answerMd: answer });

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map((part) => part.markdown ?? "").join("\n")).toBe(answer);
    expect(parts.every((part) =>
      (part.markdown ?? "").split("\n").filter((line) => line.trim()).length <= 500)).toBe(true);
  });

  it("continues in a new message before exceeding the rich-message media limit", () => {
    const answer = Array.from({ length: 51 }, (_, index) => `![image ${index + 1}](https://example.com/${index + 1}.png)`).join("\n");
    const parts = renderFinalAnswer({ answerMd: answer });

    expect(parts).toHaveLength(2);
    expect(parts.map((part) => part.markdown ?? "").join("\n")).toBe(answer);
    expect(parts.every((part) => ((part.markdown ?? "").match(/!\[/g)?.length ?? 0) <= 50)).toBe(true);
  });

  it("streams the active continuation chunk after an answer exceeds one message", () => {
    const payload = renderAnswerDraft(`${"a".repeat(32768)}continuation-tail`);
    const markdown = payload.markdown ?? "";

    expect(markdown).toBe("continuation-tail");
  });

  it("uses the generated-image title when reasoning appears before the image tool", () => {
    const payload = renderDraft({
      thinkingMd: "Determining final text\n\n🎨 Generating image <code>blue square</code>",
      answerMd: "",
      elapsedMs: 31_000,
      t,
    });
    const markdown = payload.markdown ?? "";

    expect(markdown).toContain("<details>\n<summary>Generating image for 31s</summary>");
    expect(markdown).toContain("Determining final text");
    expect(markdown).toContain("🎨 Generating image <code>blue square</code>");
    expect(markdown).not.toContain("Thinking for 31s");
  });

  it("caps oversized final thinking without splitting its details wrapper", () => {
    const oversizedReasoning = `- ${"reasoning detail ".repeat(4000)}tail-marker`;
    const parts = renderFinalThinking({
      thinkingLog: `Tool calls: 2 · Reasoning blocks: 1\n\n${oversizedReasoning}`,
      elapsedMs: 12_000,
      t,
    });

    expect(parts).toHaveLength(1);
    const markdown = parts[0]?.markdown ?? "";
    expect(markdown).toContain("Tool calls: 2 · Reasoning blocks: 1");
    expect(markdown).toContain("…");
    expect(markdown).not.toContain("tail-marker");
    expect(markdown).toContain("<details>\n<summary>Thought for 12s</summary>");
    expect(markdown.match(/<\/details>/g)).toHaveLength(1);
    expect(Buffer.byteLength(markdown, "utf8")).toBeLessThanOrEqual(32768);
  });
});

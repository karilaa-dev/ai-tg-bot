import { fixtureUuid } from "./uuid-fixtures.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { CodeBlock } from "../../src/web/client/components/ui/code-block.js";
import { FileAttachment } from "../../src/web/client/file-attachment.js";
import { RichText } from "../../src/web/client/rich-text.js";
import { MessageUsage, UsageGraphs, TokenBreakdown, FastModeSummary, UsageCalls } from "../../src/web/client/usage.js";
import { emptyUsage } from "../../src/web/usage.js";
import { AdminGate } from "../../src/web/client/auth.js";
import { trustedVerificationUri } from "../../src/web/client/codex-connection.js";
import { apiFetch, SESSION_EXPIRED_EVENT } from "../../src/web/client/api.js";

it("rechecks the admin session when a private request is no longer signed in", async () => {
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 401 })));
  try {
    await expect(apiFetch(`/api/threads/${fixtureUuid(1)}/files/${fixtureUuid(2)}`)).rejects.toMatchObject({ status: 401 });
    expect(dispatchEvent.mock.calls[0]?.[0].type).toBe(SESSION_EXPIRED_EVENT);
  } finally { vi.unstubAllGlobals(); }
});

it("does not render private workspace content before the admin session is checked", () => {
  const html = renderToStaticMarkup(createElement(AdminGate, null, createElement("div", null, "private conversation")));
  expect(html).not.toContain("private conversation");
  expect(html).toContain("Checking your session");
  expect(html).not.toContain("<input");
});

it("only links device authorization to the trusted HTTPS OpenAI login host", () => {
  expect(trustedVerificationUri("https://auth.openai.com/codex/device")).toBe("https://auth.openai.com/codex/device");
  for (const value of [undefined, "javascript:alert(1)", "http://auth.openai.com/codex/device", "https://auth.openai.com.evil.test/codex/device", "https://evil.test/", "https://user:password@auth.openai.com/codex/device", "https://auth.openai.com:444/codex/device"]) {
    expect(trustedVerificationUri(value)).toBeNull();
  }
});

it("renders unavailable usage and partial estimates without fabricating a zero cost", () => {
  expect(renderToStaticMarkup(createElement(MessageUsage, {}))).toContain("Usage not recorded");
  const html = renderToStaticMarkup(createElement(MessageUsage, { usage: {
    ...emptyUsage(), totalTokens: 500, outputTokens: 500, recordedTurns: 1, unpricedTurns: 1,
    estimatedCostUsd: 0.00001, modelCalls: 2, models: [], reasoningTokens: 100,
  } }));
  expect(html).toContain("&lt;$0.0001");
  expect(html).toContain("partial");
  expect(html).toContain("Reasoning is included in output");
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('hidden=""');
});

it("distinguishes missing cache-write reporting from an explicitly reported zero", () => {
  const missing = renderToStaticMarkup(createElement(TokenBreakdown, { usage: {
    ...emptyUsage(), recordedTurns: 1, cacheWriteUnreportedCalls: 2,
  } }));
  expect(missing).toContain("Reported cache writes</dt><dd>Not reported</dd>");
  expect(missing).toContain("Reported in 0 of 2 calls");
  const zero = renderToStaticMarkup(createElement(TokenBreakdown, { usage: {
    ...emptyUsage(), recordedTurns: 1, cacheWriteReportedCalls: 2,
  } }));
  expect(zero).toContain("Reported cache writes</dt><dd>0</dd>");
  expect(zero).toContain("Reported in 2 of 2 calls");
});

it("keeps partial cache counts exact and labels historical aggregates as usage records", () => {
  const html = renderToStaticMarkup(createElement(TokenBreakdown, { usage: {
    ...emptyUsage(), recordedTurns: 3, aggregateUsageEntries: 1,
    cacheReadTokens: 15_970_000, cacheWriteTokens: 21_294,
    cacheWriteReportedCalls: 1, cacheWriteUnreportedCalls: 2,
  } }));
  expect(html).toContain(numberForTest(15_970_000));
  expect(html).toContain(numberForTest(21_294));
  expect(html).toContain("Reported in 1 of 3 usage records");
});

it("shows the estimated portions of cache totals alongside the recorded counters", () => {
  const html = renderToStaticMarkup(createElement(TokenBreakdown, { usage: {
    ...emptyUsage(), recordedTurns: 1, cacheReadTokens: 900, estimatedCacheReadTokens: 200,
    cacheWriteTokens: 400, estimatedCacheWriteTokens: 400, cacheReadReportedCalls: 1, cacheWriteReportedCalls: 1,
  } }));
  expect(html).toContain("700 reported · 200 estimated");
  expect(html).toContain("0 reported · 400 estimated");
  const details = renderToStaticMarkup(createElement(UsageCalls, { calls: [{
    provider: "openai-codex", model: "gpt-6.3-astra", inputTokens: 900, outputTokens: 100,
    cacheReadTokens: 700, cacheWriteTokens: 0, cacheWriteReported: true,
    estimatedCacheReadTokens: 200, estimatedCacheWriteTokens: 400,
  }] }));
  expect(details).toContain("Uncached input</dt><dd>300");
  expect(details).toContain("Reported cache writes</dt><dd>0");
  expect(details).toContain("Estimated writes</dt><dd>400");
});

it("preserves unknown historical fast mode and distinguishes requested from delivered service tier", () => {
  const modes = renderToStaticMarkup(createElement(FastModeSummary, { usage: {
    ...emptyUsage(), recordedTurns: 4, fastModeCalls: 1, standardModeCalls: 1, unknownFastModeCalls: 2,
  } }));
  expect(modes).toContain("Unknown <strong>2</strong>");
  const calls = renderToStaticMarkup(createElement(UsageCalls, { calls: [{
    provider: "openai-codex", model: "gpt-6-astra", inputTokens: 3200, outputTokens: 418,
    cacheReadTokens: 15_970_000, cacheWriteTokens: 0, cacheWriteReported: false,
    fastMode: true, requestedServiceTier: "priority", serviceTier: "default",
  }, { provider: "unknown", model: "Historical record", inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, aggregate: true }] }));
  expect(calls).toContain("Fast mode on");
  expect(calls).toContain("Fast mode unknown");
  expect(calls).toContain("Requested tier</dt><dd>priority");
  expect(calls).toContain("Delivered tier</dt><dd>default");
  expect(calls).toContain(numberForTest(15_973_618));
  expect(calls).toContain("Reported cache writes</dt><dd>Not reported");
  expect(calls).toContain("This record combines usage");
});

const numberForTest = (value: number) => value.toLocaleString();

it("renders empty and zero-value graphs with finite coordinates and a keyboard day selector", () => {
  expect(renderToStaticMarkup(createElement(UsageGraphs, { daily: [] }))).toBe("");
  const html = renderToStaticMarkup(createElement(UsageGraphs, { daily: [{ ...emptyUsage(), date: "2026-09-13" }] }));
  expect(html).not.toMatch(/NaN|Infinity/);
  expect(html).toContain('type="range"');
  expect(html).toContain('aria-valuetext="2026-09-13"');
  expect(html).toContain("Tokens per day");
  expect(html).toContain("Estimated cost per day");
});

it("renders message formatting without active HTML, unsafe links, or external image loads", () => {
  const html = renderToStaticMarkup(createElement(RichText, { text: '**Hello**\n\n<script>window.pwned=true</script>\n\n<img src="https://example.test/track" onerror="alert(1)">\n\n![tracking](https://example.test/image.png)\n\n[unsafe](javascript:alert(1))\n\n[safe](https://example.test)\n\n```html\n<script>literal code</script>\n```' }));
  expect(html).toContain("<strong>Hello</strong>");
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<img");
  expect(html).not.toContain('href="javascript:');
  expect(html).toContain('href="https://example.test"');
  expect(html.replace(/<[^>]*>/g, "")).toContain("&lt;script&gt;literal code&lt;/script&gt;");
});


it("provides an audio player without autoplay and an expandable escaped transcription", () => {
  const html = renderToStaticMarkup(createElement(FileAttachment, {
    file: { id: fixtureUuid(2), kind: "audio", name: "voice.ogg", mimeType: "audio/ogg", size: 50, caption: null, transcription: '<script>speech</script> & text' },
    state: { status: "ready", url: "blob:test", mime: "audio/ogg; codecs=opus" }, maxBytes: 20 * 1024 * 1024, load: () => {},
  }));
  expect(html).toContain('<audio');
  expect(html).toContain('controls=""');
  expect(html).toContain('preload="auto"');
  expect(html).not.toMatch(/autoplay/i);
  expect(html).toContain('<summary>Transcription</summary>');
  expect(html).not.toMatch(/<details[^>]*open/);
  expect(html).toContain('&lt;script&gt;speech&lt;/script&gt; &amp; text');
});

it("offers playback only for supported video types and hides controls until a frame decodes", () => {
  const render = (name: string, mimeType: string | null, verified?: string) => renderToStaticMarkup(createElement(FileAttachment, {
    file: { id: fixtureUuid(3), name, mimeType, size: null, caption: null },
    maxBytes: 20 * 1024 * 1024, load: () => {},
    state: verified ? { status: "ready", url: "blob:video", mime: verified } : undefined,
  }));
  vi.stubGlobal("document", { createElement: () => ({ canPlayType: (mime: string) => mime === "video/mp4" ? "maybe" : "" }) });
  try {
    const initial = render("demo.mp4", null);
    expect(initial).toContain("Open video");
    expect(initial).toContain("Download demo.mp4");
    const video = render("demo.mp4", null, "video/mp4");
    expect(video).toContain("<video");
    expect(video).toContain('hidden=""');
    expect(video).not.toMatch(/autoplay|controls=|width="640"|height="360"/i);
    expect(video).toContain('download="demo.mp4"');
    for (const unavailable of [
      render("demo.MOV", null), render("demo.MOV", "application/octet-stream"), render("demo.MOV", null, "video/quicktime"),
      render("demo.mp4", 'video/mp4; codecs="unknown"'), render("demo.mp4", 'video/mp4; codecs="unknown"', "video/mp4"),
      render("demo.mp4", null, "application/octet-stream"),
    ]) {
      expect(unavailable).toContain("Download demo.");
      expect(unavailable).not.toMatch(/<video|Open video|retry/i);
    }
  } finally { vi.unstubAllGlobals(); }
});

it.each(["image", "audio"] as const)("shows a %s caption unless it is already in the message", kind => {
  const props = {
    file: { id: fixtureUuid(1), kind, name: "media", mimeType: `${kind}/test`, size: 50, caption: "A separate <script>caption</script>" },
    messageText: "Here is the answer.", maxBytes: 20 * 1024 * 1024, load: () => {},
  };
  const html = renderToStaticMarkup(createElement(FileAttachment, props));
  expect(html).toContain('<p class="file-caption">A separate &lt;script&gt;caption&lt;/script&gt;</p>');
  expect(html).not.toContain("<script>");
  const duplicated = renderToStaticMarkup(createElement(FileAttachment, { ...props, messageText: props.file.caption }));
  expect(duplicated).not.toContain('class="file-caption"');
  for (const label of ["Generated image", "Attached file", "Attached files"]) {
    for (const messageAttachments of [[props.file], [props.file, { ...props.file, id: fixtureUuid(2), caption: "Second, with comma" }]]) {
      const messageText = `${label}: ${messageAttachments.map(f => f.caption).join(", ")}`;
      const fallback = renderToStaticMarkup(createElement(FileAttachment, { ...props, messageText, messageAttachments }));
      expect(fallback).not.toContain('class="file-caption"');
    }
  }
});

it("renders unknown fenced-code languages as escaped plain text using the real code block", () => {
  for (const language of ["mermaid", "unknown-language", "text"]) {
    const html = renderToStaticMarkup(createElement(CodeBlock, { code: '<script>example</script>\ngraph TD; A --> B;', language }));
    expect(html).toContain("graph TD; A --&gt; B;");
    expect(html).toContain("&lt;script&gt;example&lt;/script&gt;");
    expect(html).not.toContain("<script>");
  }
});

it("shows the transcript below the compact player in chat without starting playback", () => {
  const html = renderToStaticMarkup(createElement(FileAttachment, {
    chat: true, file: { id: fixtureUuid(2), kind: "audio", name: "voice.ogg", mimeType: "audio/ogg", size: 50, caption: null, transcription: "Hello" },
    state: { status: "ready", url: "blob:test", mime: "audio/ogg" }, maxBytes: 2048, load: () => {},
  }));
  expect(html).toMatch(/<details[^>]*open/);
  expect(html).toContain('type="range"');
  expect(html).not.toMatch(/autoplay/i);
});

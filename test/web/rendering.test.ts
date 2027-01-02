import { fixtureUuid } from "./uuid-fixtures.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { CodeBlock } from "../../src/web/client/components/ui/code-block.js";
import { FileAttachment } from "../../src/web/client/file-attachment.js";
import { RichText } from "../../src/web/client/rich-text.js";
import { MessageUsage, UsageGraphs } from "../../src/web/client/usage.js";
import { emptyUsage, summarizeUsage } from "../../src/web/usage.js";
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

it("shows only the model, token count and available cost for a reply", () => {
  expect(renderToStaticMarkup(createElement(MessageUsage, {}))).toBe("");
  const call = { provider: "openai-codex", model: "gpt-test", inputTokens: 400, outputTokens: 100,
    cacheReadTokens: 0, cacheWriteTokens: 0, fastMode: true, serviceTier: "default" };
  const usage = summarizeUsage({ ...call, usage: JSON.stringify({ ...call, calls: [call] }) },
    { "gpt-test": { input_cost_per_token: 0.00000001, output_cost_per_token: 0.00000001 } });
  const html = renderToStaticMarkup(createElement(MessageUsage, { usage }));
  expect(html).toContain("gpt-test · Fast");
  expect(html).toContain("500</span> tokens");
  expect(html).toContain("&lt;$0.0001");
  expect(html).not.toMatch(/VM|reported|estimated|cache|Fast mode|tier|partial|reasoning/i);
  const missing = { ...emptyUsage(), missingUsageTurns: 1, modelCalls: null, models: [] };
  expect(renderToStaticMarkup(createElement(MessageUsage, { usage: missing }))).toBe("");
});

it("distinguishes a new VM, reuse and no VM without inventing a price", () => {
  const render = (starts: number, operations: number, activeMs: number) => renderToStaticMarkup(createElement(MessageUsage, {
    usage: { ...emptyUsage(), recordedTurns: 1, totalTokens: 500, modelCalls: null, models: [], vm: { starts, operations, activeMs } },
  }));
  expect(render(1, 3, 62_000)).toContain("VM started · 1m 2s");
  expect(render(0, 1, 200)).toContain("VM reused · &lt;1s");
  expect(render(0, 0, 0)).toContain("No VM");
  expect(render(0, 0, 0)).not.toMatch(/unavailable|\$/i);
});

it("labels paired replies with the saved computer and mode instead of No VM", () => {
  const html = renderToStaticMarkup(createElement(MessageUsage, { usage: {
    ...emptyUsage(), totalTokens: 30, modelCalls: 1, models: [], vm: { starts: 0, operations: 0, activeMs: 0 },
    computer: { name: "Studio", platform: "macos", mode: "full" },
  } }));
  expect(html).toContain("Studio");
  expect(html).toContain("macOS · Full access");
  expect(html).not.toContain("No VM");
});

it("renders empty and zero-value graphs with finite coordinates and a keyboard day selector", () => {
  expect(renderToStaticMarkup(createElement(UsageGraphs, { daily: [] }))).toBe("");
  const html = renderToStaticMarkup(createElement(UsageGraphs, { daily: [{ ...emptyUsage(), date: "2026-09-13" }] }));
  expect(html).not.toMatch(/NaN|Infinity/);
  expect(html).toContain('type="range"');
  expect(html).toContain('aria-valuetext="2026-09-13"');
  expect(html).toContain("Tokens per day");
  expect(html).toContain("Cost per day");
});

it("graphs combined Minecraft prices and distinguishes quiet, partial and unknown days", () => {
  const html = renderToStaticMarkup(createElement(UsageGraphs, { costsOnly: true, daily: [
    { ...emptyUsage(), date: "2026-09-13", estimatedCostUsd: 0 },
    { ...emptyUsage(), date: "2026-09-14", missingUsageTurns: 1 },
    { ...emptyUsage(), date: "2026-09-15", estimatedCostUsd: 0.25, modalCostsIncomplete: true },
    { ...emptyUsage(), date: "2026-09-16", estimatedCostUsd: 0.5, modalCost: { usd: 1, basis: "reported" } },
  ] }));
  expect(html).toContain("2026-09-13 · Total $0.00");
  expect(html).toContain("2026-09-14 · Total Unavailable");
  expect(html).toContain("2026-09-15 · Total $0.25 · Partial");
  expect(html).toContain("2026-09-16 · Total $1.50 · Models $0.50 · Player VM $1.00");
  expect(html).not.toContain("Tokens per day");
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


it("renders a named audio file with playback, volume and speed controls even when it has a transcript", () => {
  const html = renderToStaticMarkup(createElement(FileAttachment, {
    file: { id: fixtureUuid(2), kind: "audio", name: "voice.ogg", mimeType: "audio/ogg", size: 50, caption: null, transcription: '<script>speech</script> & text' },
    state: { status: "ready", url: "blob:test", mime: "audio/ogg; codecs=opus" }, maxBytes: 20 * 1024 * 1024, load: () => {},
  }));
  expect(html).toContain('<audio');
  expect(html).toContain('class="audio-player"');
  expect(html).toContain('aria-label="voice.ogg"');
  expect(html).toContain('aria-label="Volume"');
  expect(html).toContain('aria-label="Playback position"');
  expect(html).toContain('aria-label="Playback speed"');
  expect(html).toContain('aria-label="Mute"');
  expect(html).toContain('preload="metadata"');
  expect(html).not.toMatch(/autoplay|controls=|voice-track|Audio message/i);
  expect(html).toContain('<summary>Transcription</summary>');
  expect(html).not.toMatch(/<details[^>]*open/);
  expect(html).toContain('&lt;script&gt;speech&lt;/script&gt; &amp; text');
});

it("uses the file player for audio detected after downloading a generic attachment", () => {
  const html = renderToStaticMarkup(createElement(FileAttachment, {
    chat: true, file: { id: fixtureUuid(4), kind: "file", name: "sample", mimeType: null, size: null, caption: null },
    state: { status: "ready", url: "blob:sample", mime: "audio/mpeg" }, maxBytes: 2048, load: () => {},
  }));
  expect(html).toContain('class="audio-player"');
  expect(html).toContain('download="sample"');
  expect(html).not.toMatch(/voice-track|Audio message/i);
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

it("highlights Blood fences and keeps embedded markup inert", () => {
  const text = '```blood\nnamespace demo\npub fn main() -> u8 { 0u8 } // <script>\n```';
  const html = renderToStaticMarkup(createElement(RichText, { text }));
  expect(html).toMatch(/token keyword[^>]*>namespace</);
  expect(html).toMatch(/token number[^>]*>0u8</);
  expect(html).toContain("// &lt;script&gt;");
  expect(html).not.toContain("<script>");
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
    chat: true, file: { id: fixtureUuid(2), kind: "audio", telegramVoice: true, name: "voice.ogg", mimeType: "audio/ogg", size: 50, caption: null, transcription: "Hello" },
    state: { status: "ready", url: "blob:test", mime: "audio/ogg" }, maxBytes: 2048, load: () => {},
  }));
  expect(html).toMatch(/<details[^>]*open/);
  expect(html).toContain('class="voice-track"');
  expect(html).toContain('aria-label="Audio message"');
  expect(html).toContain('type="range"');
  expect(html).not.toMatch(/autoplay/i);
});

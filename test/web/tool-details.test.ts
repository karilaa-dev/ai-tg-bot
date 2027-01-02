import { questionHistory } from "../../src/web/client/chat/minecraft-history.js";
import type { Activity } from "../../src/minecraft/types.js";
import { minecraftProgress } from "../../src/web/client/chat/minecraft-strings.js";
import { fixtureUuid } from "./uuid-fixtures.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { chainSteps, ResponseChain, ToolPayloadView, toolLabel } from "../../src/web/client/tool-details.js";
import { messageView } from "../../src/web/message-view.js";
import type { MessageRow } from "../../src/db/types.js";
import type { ToolCallDetail } from "../../src/ai/toolActivity.js";

it("localizes the first Horizon command and count on the task board without losing arguments", () => {
  expect(minecraftProgress("2 commands · state", "en")).toBe("2 commands · Checking player status");
  expect(minecraftProgress("goto -340 70 -24 --near 1", "ru")).toBe("Иду к цели · -340 70 -24 --near 1");
  expect(minecraftProgress("3 commands · click-slot 300 shift", "uk")).toBe("3 команди · Натискаю на слот · 300 shift");
  expect(minecraftProgress("21 commands · inventory", "ru")).toBe("21 команда · Проверяю инвентарь");
  expect(minecraftProgress("55 commands · click-slot 353 shift", "ru")).toBe("55 команд · Нажимаю на слот · 353 shift");
  expect(minecraftProgress("collect", "uk")).toBe("Підбираю предмети");
  expect(minecraftProgress("hold w 2", "en")).toBe("Holding key · w 2");
  expect(minecraftProgress("break-visible 2 64 -5 wheat age=7", "en"))
    .toBe("Checking block before breaking it · 2 64 -5 wheat age=7");
  expect(minecraftProgress("place-visible 2 64 -5 stone --sneak", "uk"))
    .toBe("Перевіряю місце для блока · 2 64 -5 stone --sneak");
});

it("leaves server messages, script failures and unknown progress intact", () => {
  for (const text of ["Server closed", "Line 2 · Baritone timed out", "Unknown action · 1 2 3", "constructor"])
    expect(minecraftProgress(text, "ru")).toBe(text);
});

function row(content: unknown): MessageRow {
  return { id: 1, thread_id: fixtureUuid(1), role: "assistant", kind: "text", text_plain: "Result", content_json: JSON.stringify(content),
    thinking: "Tool calls: 1\n\nOlder saved tool summary", created_at: 0, tg_message_id: null, codex_turn_id: null, pi_entry_id: null };
}
const call = { id: "test", name: "bash", status: "error", args: { format: "json", text: JSON.stringify({ script: 'printf "<test>\\n"\necho second' }), truncated: false },
  result: { format: "json", text: JSON.stringify({ stdout: "A full line\nAnother line", stderr: "Failure", exit_code: 7 }), truncated: false }, durationMs: 1250 };

it("keeps blocked movement distinct from tool errors", () => {
  const render = (name: string, status: string, details: object) => {
    const result = { format: "json", text: JSON.stringify({ details }, null, 2), truncated: false };
    const view = messageView(row({ toolActivity: { version: 1, calls: [{ ...call, name, status, result }], reasoning: [], omittedCalls: 0 } }), []);
    expect(view.toolActivity?.calls[0].status).toBe(status);
    return renderToStaticMarkup(createElement(ResponseChain, {
      activity: view.toolActivity, thinking: null, language: "en", defaultOpen: true, grouped: true,
    }));
  };
  expect(render("mc_play", "blocked", { obstacle: "Inventory changed" })).not.toContain("activity-error");
  expect(render("mc_play", "error", {})).toContain("activity-error");
  expect(render("mc_play", "error", { error: "Placement unconfirmed" })).toContain("activity-error");
  expect(render("bash", "error", {})).toContain("activity-error");
});

it("shows the question once before and after answering and preserves separate messages and attachments", () => {
  const question: Activity = { kind: "bot", task: "house", text: "Where?", id: 1, at: 10 };
  const echo: Activity = { kind: "bot", id: 2, at: 11, text: "Where should I build?",
    toolActivity: { version: 1, calls: [{ ...call, name: "mc_ask", status: "succeeded", args: null, result: null }], omittedCalls: 0, reasoning: [] } };
  const answer: Activity = { kind: "owner", id: 3, at: 12, text: "At the dock" };
  expect(questionHistory([question, echo], [{ task: "house", items: [{ title: "Where?" }] }])).toEqual([]);
  expect(questionHistory([question, echo, answer], [])).toEqual([{ ...question, toolActivity: echo.toolActivity }, answer]);
  expect(questionHistory([question, answer, echo], [])).toHaveLength(3);
  expect(questionHistory([question, { ...echo, files: [{ id: "1", name: "plan", size: 4 }] }], [])).toHaveLength(2);
});

it("validates saved metadata, skips malformed calls and hides prepare_response before creating a view", () => {
  const view = messageView(row({ toolActivity: { version: 1, calls: [call, { ...call, name: "prepare_response" }, { name: "broken" }], reasoning: [], omittedCalls: 0 } }), []);
  expect(view.toolActivity?.calls).toHaveLength(1);
  const html = renderToStaticMarkup(createElement(ResponseChain, { activity: view.toolActivity, thinking: null, language: "ru", defaultOpen: true }));
  expect(html).toContain("1 вызов инструмента");
  expect(html).toContain("<summary");
  expect(html).toContain("Выполнение команды");
  expect(html).not.toContain("Older saved");
  expect(html).not.toContain("prepare_response");
});

it("renders command and stdout as code with actual line breaks and retains precise JSON metadata", () => {
  const view = messageView(row({ toolActivity: { version: 1, calls: [call], reasoning: [], omittedCalls: 0 } }), []);
  const saved = view.toolActivity?.calls[0];
  if (!saved) throw new Error("Missing validated call");
  const args = renderToStaticMarkup(createElement(ToolPayloadView, { payload: saved.args, name: "bash", section: "args", language: "en" }));
  expect(args).toContain("Command");
  expect(args).toContain("bash code");
  expect(args).not.toContain('language-json');
  expect(args).not.toContain("<test>");
  const result = renderToStaticMarkup(createElement(ToolPayloadView, { payload: saved.result, name: "bash", section: "result", language: "ru" }));
  expect(result).toContain("Вывод ошибок");
  expect(result).toMatch(/A full line<\/span><\/div><div[^>]*><span[^>]*>Another line/);
  expect(result).not.toContain("A full line\\nAnother line");
  expect(result).toContain("exit_code");
  expect(result).toContain("Код: json");
  expect(result).toContain("Копировать код");
});

it("falls back for old or invalid records and renders malformed payload text without HTML execution", () => {
  for (const content of [{}, { toolActivity: null }, { toolActivity: { version: 999, calls: [call] } }, { toolActivity: { version: 1, calls: [null, {}] } }]) {
    const view = messageView(row(content), []);
    expect(view.toolActivity).toBeUndefined();
    const html = renderToStaticMarkup(createElement(ResponseChain, { activity: view.toolActivity, thinking: view.thinking, language: "ru", defaultOpen: true }));
    expect(html).toContain("1 вызов инструмента");
    expect(html).toContain("Older saved tool summary");
  }
  const malformed = row({}); malformed.content_json = "{broken";
  expect(() => messageView(malformed, [])).not.toThrow();
  const html = renderToStaticMarkup(createElement(ToolPayloadView, { payload: { format: "json", text: '{"broken": <script>alert(1)</script>', truncated: true }, name: "read", section: "result", language: "ru" }));
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
  expect(html).toContain("Показан сокращённый результат");
});

it("hides empty arguments for old search placeholders without discarding other inputs", () => {
  const calls = [{ query: "" }, { query: "", queries: ["rainfall"] }].map(args => ({
    ...call, name: "web_search", status: "succeeded", args: { ...call.args, text: JSON.stringify(args) },
  }));
  const view = messageView(row({ toolActivity: { version: 1, calls, reasoning: [], omittedCalls: 0 } }), []);
  const [old, detailed] = view.toolActivity!.calls;
  expect(old.args).toBeNull();
  expect(detailed.args?.text).toContain("rainfall");
  const html = renderToStaticMarkup(createElement(ToolPayloadView, { payload: old.args, name: old.name, section: "args", language: "en" }));
  expect(html).toBe("");
});

it("names tools in plain language and keeps identifiers out of the summary", () => {
  expect(toolLabel("mcp.custom_lookup", "en")).toBe("Mcp custom lookup");
  expect(toolLabel("constructor", "en")).toBe("Constructor");
  expect(toolLabel("mc_task", "en")).toBe("Update tasks");
  expect(toolLabel("mc_storage", "uk")).toBe("Перевірка запасів");
  const view = messageView(row({ toolActivity: { version: 1, calls: [{ ...call, name: "web_search", status: "running", durationMs: null }], reasoning: ["**Planning**\n\nShown in the live chain"], omittedCalls: 0 } }), []);
  const live = { state: "generating" as const, startedAt: Date.now() - 3_000, queuedTurns: 0 };
  const collapsed = renderToStaticMarkup(createElement(ResponseChain, { activity: view.toolActivity, language: "en", live }));
  expect(collapsed).toContain("Search the web");
  expect(collapsed).not.toContain("web_search");
  expect(collapsed).not.toContain("Shown in the live chain");
  const open = renderToStaticMarkup(createElement(ResponseChain, { activity: view.toolActivity, language: "en", live, defaultOpen: true }));
  expect(open).toContain("Shown in the live chain");
  // The identifier stays a data attribute for tests; the visible text uses the friendly name.
  expect(open.replace(/<[^>]+>/g, " ")).not.toContain("web_search");
});

it("orders reasoning and tool calls into one chronological chain", () => {
  const detail = call as ToolCallDetail;
  const first = { ...detail, id: "a", name: "web_search", reasoningBefore: 1 };
  const second = { ...detail, id: "b", name: "bash", reasoningBefore: 2 };
  const { steps } = chainSteps({ version: 1, calls: [first, second], reasoning: ["one", "two", "three"], omittedCalls: 0 }, null);
  expect(steps.map(step => step.kind === "tool" ? step.call.id : step.text)).toEqual(["one", "a", "two", "b", "three"]);
  // Records saved before ordering existed keep reasoning ahead of every call.
  const legacy = chainSteps({ version: 1, calls: [{ ...detail, id: "c" }], reasoning: ["early", "late"], omittedCalls: 0 }, null);
  expect(legacy.steps.map(step => step.kind === "tool" ? step.call.id : step.text)).toEqual(["early", "late", "c"]);
  const saved = messageView(row({ toolActivity: { version: 1, calls: [first], reasoning: ["one"], omittedCalls: 0 } }), []);
  expect(saved.toolActivity?.calls[0]?.reasoningBefore).toBe(1);
});

it("keeps progress visible, groups adjacent tools and folds work as soon as the answer starts", () => {
  const activity = messageView(row({ toolActivity: { version: 1, reasoning: ["First update", "Second update", "Checking time zone"],
    summaryIndices: [2], omittedCalls: 4, calls: [
      { ...call, reasoningBefore: 1 }, { ...call, reasoningBefore: 1, status: "succeeded" },
      { ...call, reasoningBefore: 3, name: "schedule_chat", status: "running" },
    ] } }), []).toolActivity;
  const live = { state: "generating" as const, startedAt: Date.now() - 3200, queuedTurns: 0 };
  const props = { activity, language: "en" as const, grouped: true, live };
  const html = renderToStaticMarkup(createElement(ResponseChain, props));
  expect(html).toMatch(/Working for .*First update.*Ran 2 commands.*Failed.*Second update.*Checking time zone.*Using task scheduler.*Additional calls omitted/s);
  expect(html).toContain("tabler-icon-calendar-clock");
  expect(html).not.toContain("printf");
  expect(renderToStaticMarkup(createElement(ResponseChain, { ...props, activity: undefined, answering: true }))).toBe("");
  for (const closed of [{ ...props, answering: true }, { ...props, live: null, durationMs: 6000 }]) {
    const folded = renderToStaticMarkup(createElement(ResponseChain, closed));
    expect(folded).toContain("Worked for");
    expect(folded).not.toContain("First update");
    expect(folded).toContain('aria-expanded="false"');
  }
});

it("renders raw numeric and JSON file output literally without number conversion", () => {
  for (const text of ["0.123456789012345678901234567890", "123.4500", '{ "large": 9007199254740993, "decimal": 123.4500 }', "\n\n123.4500  "]) {
    const view = messageView(row({ toolActivity: { version: 1, calls: [{ ...call, name: "read", result: { format: "text", text, truncated: false } }], reasoning: [], omittedCalls: 0 } }), []);
    const result = view.toolActivity?.calls[0]?.result;
    if (!result) throw new Error("Missing literal output");
    expect(result).toEqual({ format: "text", text, truncated: false });
    const html = renderToStaticMarkup(createElement(ToolPayloadView, { payload: result, name: "read", section: "result", language: "en" }));
    for (const number of text.match(/[\d.]+/g) ?? []) expect(html).toContain(number);
    if (text.startsWith("\n")) expect(html).toContain("123.4500  </span>");
    expect(html).toContain("text code");
  }
});

it("skips empty sections and nested empty parameters but retains zero and false", () => {
  const view = (text: string, format: "text" | "json" = "json") => renderToStaticMarkup(createElement(ToolPayloadView, {
    payload: { text, format, truncated: false }, name: "bash", section: "result", language: "en",
  }));
  for (const text of ["{}", "[]", "null", '""', '{"details":{"nested":[null,"   "]}}', '{"stdout":"  ","stderr":""}', '{"status":"completed"}']) {
    expect(view(text)).toBe("");
  }
  expect(view("  \n", "text")).toBe("");
  const html = view('{"stdout":"ok","stderr":" ","meta":{"n":0,"empty":[],"flag":false}}');
  expect(html).toContain("ok");
  expect(html).toContain("false");
  expect(html).toContain(">0<");
  expect(html).not.toMatch(/empty|stderr|Error output/);
  const list = view('[{"value":0,"empty":""},null,{"value":false,"empty":[]}]');
  expect(list).not.toContain("empty");
  expect(list).toContain("null");
  expect(list).toContain("false");
  const activity = messageView(row({ toolActivity: { version: 1, calls: [{ ...call, args: null, result: null }] } }), []).toolActivity;
  const chain = renderToStaticMarkup(createElement(ResponseChain, { activity, language: "en", defaultOpen: true }));
  expect(chain).toContain("Failed");
  expect(chain).not.toContain("<summary");
});

it("accepts only opaque tool image IDs and keeps the thumbnails unmounted while a call is closed", () => {
  const calls = [[fixtureUuid(12)], ["https://example.com/image.png"], ["data:image/png;base64,ab"]]
    .map(imageIds => ({ ...call, name: "view_image", args: null, result: null, imageIds }));
  const activity = messageView(row({ toolActivity: { version: 1, calls } }), []).toolActivity;
  expect(activity?.calls.map(entry => entry.imageIds)).toEqual([[fixtureUuid(12)], undefined, undefined]);
  const html = renderToStaticMarkup(createElement(ResponseChain, { activity, language: "en", defaultOpen: true }));
  expect(html).toContain("tool-picture-count");
  expect(html).not.toMatch(/<img|https:|base64/);
});

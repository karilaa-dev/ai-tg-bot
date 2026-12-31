import { asRecord, safeJson } from "../util/records.js";
import type { TurnEvent } from "../codex/turn.js";
import type { StreamShaper } from "./shaper.js";
import type { ToolActivityCollector } from "./toolActivity.js";

// One projection for standard conversations, connected clients and Toybox.
// Only assistant updates and provider summaries enter the visible chain.
export function applyStreamEvent(shaper: StreamShaper, tools: ToolActivityCollector, event: TurnEvent, aborted = false) {
  if (event.type === "reset") {
    shaper.resetAnswer();
    shaper.onReasoningEnd();
    return "reasoning";
  }
  if (event.type === "answer") {
    shaper.onTextDelta(event.delta);
    return "text";
  }
  if (event.type === "commentary") {
    shaper.onReasoningDelta(event.delta, event.summary);
    return "reasoning";
  }
  if (!("toolName" in event) || event.toolName === "prepare_response") return;
  tools.onEvent(event, aborted, event.type === "tool_execution_start" ? shaper.runSummary(true).reasoningSummaries.length : undefined);
  if (event.type === "tool_execution_start") shaper.onToolCall(event.toolName);
  if (event.type === "tool_execution_end") {
    shaper.onToolResult(event.toolName, summarizeToolOutput(event.toolName, event.result, event.isError));
  }
  return "tool";
}

function summarizeToolOutput(toolName: string, value: unknown, failed = false): string {
  const wrapper = asRecord(value);
  const record = asRecord(wrapper?.details) ?? wrapper;
  if (toolName === "exec_command" && record) {
    if (record.timed_out === true) return "timed out";
    if (typeof record.exit_code === "number") return `exit ${record.exit_code}`;
  }
  if (failed || record?.error) return "error";

  if (toolName === "create_file" && record) {
    return record.file_id === undefined ? "done" : formatCount(1, "file");
  }

  if (toolName === "generate_image" && record) {
    if (record.pending === true) return "generating";
    return record.generated_image === true ? "image saved" : "done";
  }

  if (toolName === "render_office_preview" && record) {
    if (Array.isArray(record.previously_passed_pages) && record.previously_passed_pages.length) {
      const reused = `${record.previously_passed_pages.length} already reviewed`;
      return Array.isArray(record.images) && record.images.length ? `${formatCount(record.images.length, "page")}, ${reused}` : reused;
    }
    return Array.isArray(record.images) ? formatCount(record.images.length, "page") : "done";
  }

  if (toolName === "validate_office_file" && record) {
    return record.approved === true ? "approved" : "review required";
  }

  if (toolName === "view_image" && record && Array.isArray(record.images)) {
    return formatCount(record.images.length, "image");
  }

  if (toolName === "browser_list_tabs" && record && Array.isArray(record.tabs)) {
    return formatCount(record.tabs.length, "tab");
  }

  if (toolName === "browser_list_downloads" && record && Array.isArray(record.downloads)) {
    return formatCount(record.downloads.length, "file");
  }

  if ((toolName === "browser_screenshot" || toolName === "browser_send_file") && record?.attached === true) {
    return formatCount(1, "file");
  }

  if (toolName === "browser_close_session" && record) {
    if (record.already_closed === true) return "already closed";
    if (record.closed === true && typeof record.tabs_closed === "number") {
      return formatCount(record.tabs_closed, "tab");
    }
  }

  const results = Array.isArray(record?.results) ? record.results : undefined;
  if (results) {
    return formatCount(results.length, "result");
  }

  if (toolName === "load_message" && record) {
    return formatCount(1, "result");
  }

  if (toolName === "read_file_section" && record) {
    if (Array.isArray(record.outline)) return formatCount(record.outline.length, "result");
    if (typeof record.content === "string") return formatCount(countLoadedFileSections(record.content), "result");
  }

  const text = typeof value === "string" ? value : safeJson(value);
  return text && text !== "{}" ? formatCount(1, "result") : "done";
}

function formatCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function countLoadedFileSections(content: string): number {
  return Math.max(1, content.match(/^# chunk /gm)?.length ?? 0);
}

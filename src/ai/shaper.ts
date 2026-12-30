import { isUuid } from "../utils/uuid.js";
import { withoutChatFileMarkers } from "../files/contextMarker.js";
import { asRecord, numberField, stringField } from "../util/records.js";
import { escapeHtml } from "../util/text.js";

type ReasoningThinkingItem = {
  kind: "reasoning";
  summary: boolean;
  text: string;
};

type ToolThinkingItem = {
  kind: "tool";
  name: string;
  key: string;
  label: string;
  summary?: string;
};

type ThinkingItem = ReasoningThinkingItem | ToolThinkingItem;

type ThinkingRunSummary = {
  reasoningSummaries: string[];
  summaryIndices?: number[];
  toolCallCount: number;
  toolCounts: ToolCountSummary[];
};

type ToolCountSummary = {
  label: string;
  count: number;
};

type ToolCallRecord = {
  name: string;
  summaryLabel: string;
  summary?: string;
  called: boolean;
};

export class StreamShaper {
  constructor(private readonly sanitizeThinking: (text: string) => string = text => text) {}

  private thinking: ThinkingItem[] = [];
  private text = "";
  private startsNewReasoningBlock = false;
  private toolStatus = new Map<string, { label: string; summary?: string }>();
  private toolCalls: ToolCallRecord[] = [];

  private registerTool(
    name: string,
    display: { key: string; label: string; summaryLabel?: string },
    opts: { summary?: string; called: boolean },
  ): void {
    this.toolStatus.set(display.key, { label: display.label, summary: opts.summary });
    this.toolCalls.push({ name, summaryLabel: display.summaryLabel ?? toolLabel(name), summary: opts.summary, called: opts.called });
    if (opts.called) {
      const existing = this.thinking.find((item): item is ToolThinkingItem => item.kind === "tool" && item.key === display.key);
      if (existing) {
        existing.label = display.label;
        existing.summary = undefined;
        return;
      }
    }
    this.thinking.push({ kind: "tool", name, key: display.key, label: display.label, summary: opts.summary });
  }

  onReasoningStart(): void {
    this.startsNewReasoningBlock = true;
  }

  onReasoningDelta(text: string, summary = false): void {
    const startsNewSection = /^\s*\n/.test(text);
    const delta = startsNewSection ? text.trimStart() : text;
    if (!delta) return;
    const last = this.thinking.at(-1);
    if (!this.startsNewReasoningBlock && !startsNewSection && last?.kind === "reasoning" && last.summary === summary) last.text += delta;
    else this.thinking.push({ kind: "reasoning", text: delta, summary });
    this.startsNewReasoningBlock = false;
  }

  onReasoningEnd(): void {
    this.startsNewReasoningBlock = true;
  }

  onTextDelta(text: string): void {
    this.text += text;
  }

  resetAnswer(): void {
    this.text = "";
  }

  onToolCall(name: string, input?: unknown): void {
    this.registerTool(name, toolDisplay(name, input), { called: true });
    this.resetAnswer();
  }

  onToolResult(name: string, summary: string): void {
    const call = [...this.toolCalls].reverse().find((item) => item.name === name && !item.summary);
    if (call) call.summary = summary;
    const tool = [...this.thinking].reverse().find((item) => item.kind === "tool" && item.name === name && !item.summary);
    if (tool?.kind === "tool") {
      tool.summary = summary;
      const status = this.toolStatus.get(tool.key);
      if (status) status.summary = summary;
      else this.toolStatus.set(tool.key, { label: tool.label, summary });
      return;
    }
    this.registerTool(name, toolDisplay(name), { summary, called: false });
  }

  finalAnswer(): string {
    return withoutChatFileMarkers(this.text, true);
  }

  streamingThinkingMd(): string {
    return this.thinking
      .map((item) => {
        if (item.kind === "tool") return formatToolLine(item.label, item.summary);
        return cleanReasoningMarkdown(this.sanitizeThinking(item.text), true);
      })
      .filter(Boolean)
      .join("\n\n");
  }

  toolStatusMd(): string {
    return [...this.toolStatus.values()].map(({ label, summary }) => formatToolLine(label, summary)).join("\n");
  }

  runSummary(streaming = false): ThinkingRunSummary {
    const reasoningSummaries: string[] = [], summaryIndices: number[] = [];
    for (const item of this.thinking) {
      if (item.kind !== "reasoning") continue;
      const text = cleanReasoningMarkdown(this.sanitizeThinking(item.text), streaming);
      if (!text) continue;
      if (item.summary) summaryIndices.push(reasoningSummaries.length);
      reasoningSummaries.push(text);
    }
    return {
      reasoningSummaries,
      ...(summaryIndices.length && { summaryIndices }),
      toolCallCount: this.toolCalls.filter((tool) => tool.called).length,
      toolCounts: aggregateToolCounts(this.toolCalls),
    };
  }
}

function aggregateToolCounts(tools: ToolCallRecord[]): ToolCountSummary[] {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    if (!tool.called) continue;
    counts.set(tool.summaryLabel, (counts.get(tool.summaryLabel) ?? 0) + 1);
  }
  return [...counts.entries()].map(([label, count]) => ({ label, count }));
}

function cleanReasoningMarkdown(text: string, streaming: boolean): string {
  return withoutChatFileMarkers(text, streaming)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]*<!--(?:[\s\S]*?-->|[\s\S]*$)[ \t]*/g, "\n\n")
    .replace(/<(?:!|!-)?$/, "")
    // Some providers concatenate consecutive titled reasoning sections without
    // emitting a protocol boundary or even a newline. Preserve the section
    // boundary before rendering the Markdown instead of gluing the next title
    // to the previous paragraph.
    .replace(/([.!?])(\*\*[^*\n]{1,120}\*\*(?=\n|$))/g, "$1\n\n$2")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function toolLabel(name: string): string {
  switch (name) {
    case "web_search":
      return "🔎 Searching web";
    case "web_extract":
      return "🌐 Reading page";
    case "browser_request_user_action":
      return "🌐 Handing over browser";
    case "browser_open":
    case "browser_navigate":
      return "🌐 Browsing web";
    case "browser_snapshot":
      return "📄 Reading browser";
    case "browser_click":
      return "🖱️ Using browser";
    case "browser_type":
    case "browser_press":
      return "⌨️ Using browser";
    case "browser_scroll":
      return "↕️ Using browser";
    case "browser_screenshot":
      return "📸 Capturing page";
    case "browser_list_downloads":
      return "📥 Listing browser downloads";
    case "browser_send_file":
      return "📎 Attaching browser download";
    case "browser_list_tabs":
      return "🗂️ Listing browser tabs";
    case "browser_close_tab":
      return "❎ Closing browser tab";
    case "browser_extend_session":
      return "⏱️ Extending browser session";
    case "browser_close_session":
      return "❎ Closing browser session";
    case "inspect_office_file":
      return "📖 Reading Office file";
    case "render_office_preview":
      return "🖼️ Previewing Office file";
    case "validate_office_file":
      return "📋 Validating Office file";
    case "search_thread":
      return "💬 Searching chat";
    case "load_message":
      return "📨 Loading message";
    case "search_in_file":
      return "🔎 Searching file";
    case "read_file_section":
    case "read":
      return "📖 Reading file";
    case "materialize_chat_files":
      return "📥 Restoring chat files";
    case "render_pdf_pages":
      return "📑 Rendering PDF pages";
    case "view_image":
      return "🖼️ Inspecting images";
    case "generate_image":
      return "🎨 Generating image";
    case "create_file":
      return "📎 Attaching file";
    case "exec_command":
      return "💻 Running a command";
    case "apply_patch":
      return "📝 Editing files";
    case "get_metadata":
      return "🎥 Reading video metadata";
    case "compact":
      return "📚 Compacting context";
    case "bash":
      return "💻 Running bash";
    case "memo":
      return "🧠 Using memory";
    case "transcribe_audio":
      return "🎙️ Transcribing audio";
    case "inspect_media":
      return "🎧 Analyzing audio";
    case "video_view":
      return "🎬 Viewing video";
    case "generate_audio":
      return "🎵 Generating audio";
    case "extend_audio":
      return "🎵 Rendering audio";
    case "get_audio_result":
      return "🎧 Checking audio";
    case "search_voices":
    case "list_voices":
      return "🎙️ Finding voices";
    case "get_voice":
      return "🎙️ Previewing voice";
    case "generate_speech":
      return "🎙️ Generating speech";
    case "prepare_response":
      return "📬 Preparing response";
    default:
      return `🛠️ Using ${name.replaceAll("_", " ")}`;
  }
}

function formatToolLine(label: string, summary?: string): string {
  const compact = summary?.trim();
  return compact ? `${label} (${compact})` : label;
}

function toolDisplay(name: string, input?: unknown): { key: string; label: string; summaryLabel?: string } {
  if (name === "read") {
    const path = stringField(asRecord(input), "path")?.replaceAll("\\", "/");
    const skill = path?.match(/(?:^|\/)([^/]+)\/SKILL\.md$/)?.[1];
    if (skill) {
      const label = `📚 Loading skill <code>${escapeHtml(skill)}</code>`;
      return { key: `skill:${path}`, label, summaryLabel: label };
    }
  }
  const subject = toolSubject(name, input);
  const label = subject ? `${toolLabel(name)} <code>${escapeHtml(subject)}</code>` : toolLabel(name);
  return { key: `${name}:${subject ?? ""}`, label };
}

function toolSubject(name: string, input?: unknown): string | undefined {
  const record = asRecord(input);
  switch (name) {
    case "read":
      return truncateSubject(stringField(record, "path"), 64);
    case "web_search":
    case "search_voices":
    case "search_thread":
      return truncateSubject(stringField(record, "query"), 64);
    case "web_extract":
      return urlsSubject(record);
    case "browser_open":
      return truncateSubject(stringField(record, "url"), 64);
    case "browser_navigate":
      return truncateSubject(stringField(record, "url"), 64);
    case "browser_snapshot":
    case "browser_click":
    case "browser_type":
    case "browser_press":
    case "browser_scroll":
    case "browser_screenshot":
    case "browser_list_downloads":
    case "browser_send_file":
    case "browser_close_tab":
      return truncateSubject(stringField(record, "tab_id"), 64);
    case "browser_extend_session": {
      const minutes = numberField(record, "timeout_minutes");
      return minutes === undefined ? undefined : `${minutes}m`;
    }
    case "inspect_office_file":
      return fileIdSubject(record) ?? truncateSubject(stringField(record, "path"), 64);
    case "render_office_preview":
    case "validate_office_file":
      return truncateSubject(stringField(record, "path"), 64);
    case "search_in_file":
    case "read_file_section":
      return fileIdSubject(record);
    case "materialize_chat_files": {
      const fileIds = record?.file_ids;
      if (!Array.isArray(fileIds)) return undefined;
      const valid = fileIds.filter(isUuid);
      return valid.length ? valid.map((value) => `#${value}`).join(", ") : undefined;
    }
    case "render_pdf_pages": {
      const file = fileIdSubject(record);
      const pages = Array.isArray(record?.pages)
        ? record.pages.filter((value): value is number => typeof value === "number")
        : [];
      return [file, pages.length ? `pages ${pages.join(", ")}` : undefined].filter(Boolean).join(" · ") || undefined;
    }
    case "view_image": {
      const paths = Array.isArray(record?.paths)
        ? record.paths.filter((value): value is string => typeof value === "string")
        : [];
      if (!paths.length) return undefined;
      const suffix = paths.length > 1 ? ` +${paths.length - 1}` : "";
      return truncateSubject(`${paths[0]}${suffix}`, 64);
    }
    case "generate_image":
      return generateImageSubject(record);
    case "create_file":
      return truncateSubject(stringField(record, "name") ?? stringField(record, "path"), 64);
    case "load_message": {
      const messageId = numberField(record, "message_id");
      return messageId === undefined ? undefined : `#${messageId}`;
    }
    case "bash":
      return bashSubject(record);
    default:
      return undefined;
  }
}

function generateImageSubject(record: Record<string, unknown> | undefined): string | undefined {
  const prompt = truncateSubject(stringField(record, "prompt"), 64);
  const referenceCount = Array.isArray(record?.references) ? record.references.length : 0;
  if (!prompt) return referenceCount ? `${referenceCount} reference${referenceCount === 1 ? "" : "s"}` : undefined;
  return referenceCount ? `${prompt} +${referenceCount} ref${referenceCount === 1 ? "" : "s"}` : prompt;
}

function bashSubject(record: Record<string, unknown> | undefined): string | undefined {
  const script = stringField(record, "script")?.replace(/\s+/g, " ").trim();
  if (!script) return undefined;
  const tools = ["node", "python3", "python", "curl"].filter((name) => new RegExp(`\\b${name}\\b`).test(script));
  const uniqueTools = tools.filter((name, index) => name !== "python" || !tools.includes("python3") || tools.indexOf(name) === index);
  const prefix = uniqueTools.length > 1 ? `${uniqueTools.join(" + ")}: ` : "";
  return truncateSubject(`${prefix}${script}`, 64);
}

function urlsSubject(record: Record<string, unknown> | undefined): string | undefined {
  const value = record?.urls;
  if (!Array.isArray(value)) return undefined;
  const urls = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  if (!urls.length) return undefined;
  const suffix = urls.length > 1 ? ` +${urls.length - 1}` : "";
  return truncateSubject(`${urls[0].trim()}${suffix}`, 64);
}

function fileIdSubject(record: Record<string, unknown> | undefined): string | undefined {
  const fileId = record?.file_id;
  return isUuid(fileId) ? `#${fileId}` : undefined;
}

function truncateSubject(value: string | undefined, max: number): string | undefined {
  if (!value || value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 3))}...`;
}

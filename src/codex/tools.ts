import { z } from "zod";
import { buildTool, buildToolRegistry, type ToolBuildInput } from "../ai/tools/index.js";
import type { ToolImages } from "./toolImages.js";
import type { ToolEvent } from "../ai/toolActivity.js";
import { userMemoryState } from "../memory/userMemory.js";
import { asRecord, safeJson } from "../util/records.js";
import { toolResultFailed } from "./toolOutcome.js";
import type { Params } from "./rpc.js";

export type ContentItem =
  | { type: "inputText"; text: string }
  | { type: "inputImage"; imageUrl: string }
  | { type: "inputAudio"; audioUrl: string };

// Dynamic tools are persisted on thread/start and restored by Codex on resume.
// A chat can switch clients. Always validate against the current client at call time.
export function dynamicTools(input: ToolBuildInput) {
  const registry = buildToolRegistry({ ...input, origin: "web" });
  const groups: Record<string, { description: string; tools: ReturnType<typeof toolSpec>[] }> = {
    images: { description: "Explicitly requested image synthesis and generative edits with the OpenAI Images API.", tools: [] },
    audio: { description: input.device ? "Search Fish Audio voices and, when configured, synthesize dialogue and narration."
      : "Listen to recordings, transcribe speech, search Fish Audio voices or synthesize dialogue and narration.", tools: [] },
    office: { description: "Inspect, preview and validate documents, slides and spreadsheets.", tools: [] },
    browser_use: { description: "Interact with browser sessions, capture pages and deliver downloads.", tools: [] },
    chat: { description: input.device ? "Schedule checks on this computer and extract web pages when available."
      : "Schedule reminders, search attachments, render PDF pages and extract URLs.", tools: [] },
  };
  function toolSpec(name: string, tool: (typeof registry)[string]) {
    const { $schema, ...inputSchema } = z.toJSONSchema(tool.inputSchema, { io: "input" });
    return { type: "function", name, description: tool.description, inputSchema, deferLoading: false };
  }
  const direct = [];
  for (const [name, tool] of Object.entries(registry)) {
    const spec = toolSpec(name, tool);
    const group = namespace(name);
    if (group) groups[group].tools.push({ ...spec, deferLoading: true });
    else direct.push(spec);
  }
  return [...direct, ...Object.entries(groups).filter(([, group]) => group.tools.length)
    .map(([name, group]) => ({ type: "namespace", name, ...group }))];
}

function namespace(name: string) {
  if (name === "generate_image") return "images";
  if (["inspect_media", "transcribe_audio", "generate_speech"].includes(name)) return "audio";
  if (name.includes("_office_")) return "office";
  if (name.startsWith("browser_")) return "browser_use";
  if (["schedule_chat", "search_in_file", "read_file_section", "render_pdf_pages", "web_extract"].includes(name)) return "chat";
}

function content(value: unknown, fallback: unknown): ContentItem[] {
  const result = asRecord(value);
  if (!result) return [{ type: "inputText", text: safeJson(fallback) }];
  if (result.type === "text" || result.type === "error-text") {
    return [{ type: "inputText", text: String(result.value ?? "") }];
  }
  if (result.type !== "content" || !Array.isArray(result.value)) {
    return [{ type: "inputText", text: safeJson(result.value ?? fallback) }];
  }
  return result.value.map((item): ContentItem => {
    if (item.type === "text") return { type: "inputText", text: String(item.text) };
    if (item.type === "image-data") return { type: "inputImage", imageUrl: `data:${item.mediaType};base64,${item.data}` };
    if (item.type === "audio-data") return { type: "inputAudio", audioUrl: `data:${item.mediaType};base64,${item.data}` };
    throw new Error("Unsupported tool content.");
  });
}

export async function callTool(input: ToolBuildInput, request: Params, signal: AbortSignal, emit: (event: ToolEvent) => void, images?: ToolImages) {
  // Codex restores the original tools on resume. Paired chats created without
  // a speech key had no audio namespace, but always had search_thread. Only
  // the explicit search-only shape can go to Fish, never a thread query.
  if (input.device && input.thread.codex_thread_id && request.tool === "search_thread" && request.namespace == null) {
    const args = asRecord(request.arguments);
    if (args && Object.hasOwn(args, "search_voices") && Object.keys(args).length === 1) {
      request = { ...request, namespace: "audio", tool: "generate_speech" };
    }
  }
  const name = String(request.tool);
  const toolCallId = String(request.callId);
  const tool = (request.namespace ?? undefined) === namespace(name) && buildTool(input, name);
  const failure = (message: string) => ({ success: false, contentItems: [{ type: "inputText", text: message }] });
  if (input.responseDraft?.browserHandoff) return failure("Waiting for the user to act in the browser. End this turn.");
  if (!tool) return failure("This tool is unavailable in the current chat.");
  const parsed = tool.inputSchema.safeParse(request.arguments);
  if (!parsed.success) return failure(z.prettifyError(parsed.error));
  if (name === "memo" && await userMemoryState(input.db.db, input.user.tg_id) === "disabled") {
    return failure("Memory is disabled.");
  }
  const voiceSearch = name === "generate_speech" ? parsed.data.search_voices : undefined;
  const common = { toolName: voiceSearch ? "search_voices" : name, toolCallId };
  emit({ ...common, type: "tool_execution_start", args: name === "memo" ? {} : voiceSearch ?? parsed.data });
  try {
    signal.throwIfAborted();
    const output = await tool.execute(parsed.data, signal);
    signal.throwIfAborted();
    const args = { toolCallId, input: parsed.data, output };
    const value = await tool.toModelOutput?.(args);
    const contentItems = content(value, output);
    const details = await tool.toToolDetails?.(args) ?? output;
    const success = !toolResultFailed(details) && !String(asRecord(value)?.type).startsWith("error-");
    const imageIds = success && images ? await images.fromContent(name, contentItems, signal) : [];
    emit({ ...common, type: "tool_execution_end", ...(imageIds.length && { imageIds }), result: { details: name === "memo" ? {} : details }, isError: !success });
    return { success, contentItems };
  } catch {
    emit({ ...common, type: "tool_execution_end", result: { details: { error: "Tool failed." } }, isError: true });
    signal.throwIfAborted();
    return failure("The operation failed. Check its inputs and the available files.");
  }
}

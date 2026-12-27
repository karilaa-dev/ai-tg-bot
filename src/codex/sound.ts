import { SANDBOX_WORKSPACE } from "../sandbox/paths.js";
import { asRecord, arrayField, stringField } from "../util/records.js";
import type { Params } from "./rpc.js";
import type { ThreadBridge } from "./threadBridge.js";

const connector = "connector_openai_audiogen";
const methods = ["generate_audio", "get_audio_result", "extend_audio", "list_voices", "get_voice"];
const tools = Object.fromEntries(methods.map(name => ["sound." + name, { enabled: true, approval_mode: "prompt" }]));

export function soundActivity(item: Params) {
  if (item.server !== "codex_apps") return;
  return methods.find(name => item.tool === "sound." + name);
}

// An MCP server can return its JSON receipt as a text block. Only accept
// top-level fields of a complete receipt, never IDs embedded in free text.
function taskId(result: Params) {
  const id = stringField(asRecord(result.structuredContent), "task_id");
  if (id) return id;
  for (const block of arrayField(result, "content") ?? []) {
    const entry = asRecord(block);
    if (entry?.type !== "text" || typeof entry.text !== "string") continue;
    try {
      const receipt = asRecord(JSON.parse(entry.text));
      if (receipt?.task_id) return stringField(receipt, "task_id");
    } catch { /* human-readable message */ }
  }
}

// Never let a chat look up someone else's receipt or use the account's private
// voices. Only the public catalog and this turn's render responses confer IDs.
export function soundAccess() {
  const tasks = new Set<string>();
  const voices = new Set<string>();
  function allowed(tool: unknown, args?: Params) {
    if (!args) return false;
    const keys = Object.keys(args);
    if (tool === "sound.list_voices") return args.source === "voicecaster" && keys.length === 1;
    if (tool === "sound.get_voice") return typeof args.voice_id === "string" && voices.has(args.voice_id)
      && keys.every(key => key === "voice_id" || key === "include_preview");
    if (tool === "sound.get_audio_result") return typeof args.task_id === "string" && tasks.has(args.task_id) && keys.length === 1;
    if (tool !== "sound.generate_audio" && tool !== "sound.extend_audio") return false;
    if (!stringField(asRecord(args.caption), "description") || typeof args.seconds !== "number"
      || args.seconds <= 0 || args.seconds > 180 || !Number.isInteger(args.seconds * 10)) return false;
    if (args.retry_task_id != null && !(typeof args.retry_task_id === "string" && tasks.has(args.retry_task_id))) return false;
    if (!keys.every(key => ["caption", "seconds", "sampling", "sections", "seed", "transcript", "transcript_mode",
      "retry_task_id", "source_state", "voice_id"].includes(key))) return false;
    if (tool === "sound.generate_audio") return args.source_state == null && args.voice_id == null;
    if (args.source_state == null) return typeof args.voice_id === "string" && voices.has(args.voice_id);
    // This mount is private to the chat and read-only for the App Server.
    return args.voice_id == null && typeof args.source_state === "string"
      && /^\/home\/user\/sound\/[\w.-]+\.(dat|latents)$/.test(args.source_state);
  }
  return {
    apps: { [connector]: { enabled: true, default_tools_enabled: false, tools } },
    allow(params: Params) {
      const meta = asRecord(params._meta);
      return params.serverName === "codex_apps" && params.mode === "form" && meta?.codex_approval_kind === "mcp_tool_call"
        && meta.connector_id === connector && allowed(meta.tool_name, asRecord(meta.tool_params));
    },
    completed(item: Params) {
      const method = soundActivity(item);
      const result = asRecord(item.result);
      if (!method || item.status !== "completed" || item.error || !result || result.isError
        || !allowed(item.tool, asRecord(item.arguments))) return;
      if (method === "list_voices") {
        const data = asRecord(result.structuredContent);
        if (data?.source !== "voicecaster") return;
        for (const entry of arrayField(data, "voices") ?? []) {
          const id = stringField(asRecord(entry), "voice_id");
          if (id) voices.add(id);
        }
        return;
      }
      if (method === "generate_audio" || method === "extend_audio") {
        const id = taskId(result);
        if (id) tasks.add(id);
      }
      return arrayField(result, "content")?.filter(block => asRecord(block)?.type === "resource_link");
    },
  };
}

// The application runs this separately from model commands. Signed URLs go
// only to the receiver's stdin, never to command arguments or chat activity.
export async function saveSoundFiles(bridge: ThreadBridge, files: unknown[], signal: AbortSignal) {
  try {
    const result = await bridge.commandRuntime?.execute({
      userId: bridge.user.tg_id, threadId: bridge.thread.id, signal,
      command: "/usr/bin/python3", args: ["-I", "/usr/local/libexec/save-sound.py"], env: {},
      workingDir: SANDBOX_WORKSPACE, stdin: JSON.stringify(files), timeoutMs: 120_000, maxOutputChars: 128,
    });
    if (result?.exitCode === 0) return;
  } catch {
    signal.throwIfAborted();
  }
  // The skill verifies local files and can recover missing links by receipt.
  bridge.logger.warn("Could not save all Sound files", { threadId: bridge.thread.id });
}

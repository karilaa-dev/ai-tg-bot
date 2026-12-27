import { SANDBOX_TELEGRAM_FILES } from "../sandbox/paths.js";
import { sandboxThreadFileName } from "../sandbox/telegramFileMaterializer.js";
import { asRecord } from "../util/records.js";
import type { Params } from "./rpc.js";

const metadata = "video_understanding.get_metadata";
const view = "video_understanding.video_view";
const connector = "connector_openai_video_tool";

// Only surface known activity labels. MCP arguments, references and responses
// must stay out of chat activity and the Telegram streaming preview.
export function videoActivity(item: Params) {
  if (item.server !== "codex_apps") return;
  if (item.tool === metadata) return "get_metadata";
  if (item.tool === view) return "video_view";
}

// One ChatGPT account can serve unrelated chats. Neither a path suggested by
// the model nor a reference pasted by a user is permission to read a video.
export function videoAccess(videos: Array<{ id: string; name: string }>) {
  if (!videos.length) return;
  const files = new Set(videos.map(file => SANDBOX_TELEGRAM_FILES + "/" + sandboxThreadFileName(file.id, file.name)));
  const references = new Set<string>();
  const selected = (args?: Params) => typeof args?.path === "string" && files.has(args.path) && Object.keys(args).length === 1;
  return {
    apps: {
      [connector]: {
        enabled: true, default_tools_enabled: false,
        tools: {
          [metadata]: { enabled: true, approval_mode: "prompt" },
          [view]: { enabled: true, approval_mode: "prompt" },
        },
      },
    },
    allow(params: Params) {
      const meta = asRecord(params._meta);
      if (params.serverName !== "codex_apps" || params.mode !== "form" || meta?.codex_approval_kind !== "mcp_tool_call"
        || meta.connector_id !== connector) return false;
      const args = asRecord(meta.tool_params);
      if (meta.tool_name === metadata) return selected(args);
      return meta.tool_name === view && typeof args?.source_ref === "string" && references.has(args.source_ref)
        && Object.keys(args).every(key => ["source_ref", "start", "end", "cursor", "resolution", "fps", "modalities"].includes(key));
    },
    completed(item: Params) {
      if (videoActivity(item) !== "get_metadata" || item.status !== "completed" || !selected(asRecord(item.arguments))) return;
      const ref = asRecord(asRecord(item.result)?.structuredContent)?.source_ref;
      if (typeof ref === "string" && ref.startsWith("sediment://")) references.add(ref);
    },
  };
}

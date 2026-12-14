import { createScheduleChatTool } from "./scheduleChat.js";
import { createSearchThreadTool } from "./searchThread.js";
import { createLoadMessageTool } from "./loadMessage.js";
import { createSearchInFileTool } from "./searchInFile.js";
import { createReadFileSectionTool } from "./readFileSection.js";
import { createCreateFileTool } from "./createFile.js";
import { createFinishResponseTool } from "./finishResponse.js";
import { createBashTool } from "./bash.js";
import { createWebSearchTool } from "./webSearch.js";
import { createWebExtractTool } from "./webExtract.js";
import { createBrowserTools } from "./browser.js";
import { isBrowserUseConfigured } from "../../config.js";
import { createInspectOfficeFileTool } from "./inspectOfficeFile.js";
import { createRenderOfficePreviewTool } from "./renderOfficePreview.js";
import { createValidateOfficeFileTool } from "./validateOfficeFile.js";
import { createMaterializeChatFilesTool } from "./materializeChatFiles.js";
import { createRenderPdfPagesTool } from "./renderPdfPages.js";
import { createInspectWorkspaceImagesTool } from "./inspectWorkspaceImages.js";
import type { BotToolRegistry, ToolBuildInput } from "./types.js";
import { createTranscribeAudioTool } from "./transcribeAudio.js";
import { createInspectMediaTool } from "./inspectMedia.js";
import { createVideoViewTool } from "./videoView.js";
import { createGenerateSpeechTool } from "./generateSpeech.js";
import { createMemoTool } from "./memo.js";

export type {
  BotToolRegistry,
  ToolBuildInput,
} from "./types.js";

type ToolFactory = (input: ToolBuildInput) => BotToolRegistry[string];

// Keep the declaration order stable. Check the same availability rules when a
// tool is called, using the current message scope and attachment queue.
function toolFactories(input: ToolBuildInput): Record<string, ToolFactory> {
  return {
    memo: createMemoTool,
    schedule_chat: createScheduleChatTool,
    search_thread: createSearchThreadTool,
    load_message: createLoadMessageTool,
    search_in_file: createSearchInFileTool,
    read_file_section: createReadFileSectionTool,
    materialize_chat_files: createMaterializeChatFilesTool,
    render_pdf_pages: createRenderPdfPagesTool,
    inspect_office_file: createInspectOfficeFileTool,
    render_office_preview: createRenderOfficePreviewTool,
    validate_office_file: createValidateOfficeFileTool,
    inspect_workspace_images: createInspectWorkspaceImagesTool,
    create_file: createCreateFileTool,
    finish_response: createFinishResponseTool,
    bash: createBashTool,
    transcribe_audio: createTranscribeAudioTool,
    inspect_media: createInspectMediaTool,
    video_view: createVideoViewTool,
    generate_speech: createGenerateSpeechTool,
    ...(input.config.TAVILY_API_KEY ? { web_search: createWebSearchTool, web_extract: createWebExtractTool } : {}),
  };
}

function browserTools(input: ToolBuildInput): BotToolRegistry {
  return isBrowserUseConfigured(input.config) && input.browserRuntime ? createBrowserTools(input) : {};
}

export function buildToolRegistry(input: ToolBuildInput): BotToolRegistry {
  const registry: BotToolRegistry = {};
  for (const [name, build] of Object.entries(toolFactories(input))) registry[name] = build(input);
  return { ...registry, ...browserTools(input) };
}

export function buildTool(input: ToolBuildInput, name: string) {
  if (name.startsWith("browser_")) return browserTools(input)[name];
  return toolFactories(input)[name]?.(input);
}

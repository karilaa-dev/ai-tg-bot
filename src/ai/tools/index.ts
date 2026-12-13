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
import { createPublishWebsiteTool } from "./publishWebsite.js";
import { createBrowserTools } from "./browser.js";
import { availableWebTools, isBrowserUseConfigured } from "../../config.js";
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

export function buildToolRegistry(input: ToolBuildInput): BotToolRegistry {
  const web = availableWebTools(input.config, Boolean(input.codexWebSearch));
  return {
    memo: createMemoTool(input),
    schedule_chat: createScheduleChatTool(input),
    search_thread: createSearchThreadTool(input),
    load_message: createLoadMessageTool(input),
    search_in_file: createSearchInFileTool(input),
    read_file_section: createReadFileSectionTool(input),
    materialize_chat_files: createMaterializeChatFilesTool(input),
    render_pdf_pages: createRenderPdfPagesTool(input),
    inspect_office_file: createInspectOfficeFileTool(input),
    render_office_preview: createRenderOfficePreviewTool(input),
    validate_office_file: createValidateOfficeFileTool(input),
    inspect_workspace_images: createInspectWorkspaceImagesTool(input),
    create_file: createCreateFileTool(input),
    finish_response: createFinishResponseTool(input),
    publish_website: createPublishWebsiteTool(input),
    bash: createBashTool(input),
    ...(web.search ? { web_search: createWebSearchTool(input) } : {}),
    ...(web.extract ? { web_extract: createWebExtractTool(input) } : {}),
    transcribe_audio: createTranscribeAudioTool(input),
    inspect_media: createInspectMediaTool(input),
    video_view: createVideoViewTool(input),
    generate_speech: createGenerateSpeechTool(input),
    ...(isBrowserUseConfigured(input.config) && input.browserRuntime ? {
      ...createBrowserTools(input),
    } : {}),
  };
}

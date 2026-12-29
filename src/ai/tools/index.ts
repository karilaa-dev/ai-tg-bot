import { createScheduleChatTool } from "./scheduleChat.js";
import { createSearchThreadTool } from "./searchThread.js";
import { createLoadMessageTool } from "./loadMessage.js";
import { createSearchInFileTool } from "./searchInFile.js";
import { createReadFileSectionTool } from "./readFileSection.js";
import { createCreateFileTool } from "./createFile.js";
import { createPrepareResponseTool } from "./prepareResponse.js";
import { createWebExtractTool } from "./webExtract.js";
import { createBrowserTools } from "./browser.js";
import { isBrowserUseConfigured } from "../../config.js";
import { createInspectOfficeFileTool } from "./inspectOfficeFile.js";
import { createRenderOfficePreviewTool } from "./renderOfficePreview.js";
import { createValidateOfficeFileTool } from "./validateOfficeFile.js";
import { createMaterializeChatFilesTool } from "./materializeChatFiles.js";
import { createRenderPdfPagesTool } from "./renderPdfPages.js";
import type { BotToolRegistry, ToolBuildInput } from "./types.js";
import { createTranscribeAudioTool } from "./transcribeAudio.js";
import { createInspectMediaTool } from "./inspectMedia.js";
import { createGenerateImageTool } from "./generateImage.js";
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
    ...(!input.device && { schedule_chat: createScheduleChatTool }),
    search_thread: createSearchThreadTool,
    load_message: createLoadMessageTool,
    ...(!input.device && { search_in_file: createSearchInFileTool, read_file_section: createReadFileSectionTool }),
    materialize_chat_files: createMaterializeChatFilesTool,
    ...(!input.device && {
      render_pdf_pages: createRenderPdfPagesTool,
      inspect_office_file: createInspectOfficeFileTool,
      render_office_preview: createRenderOfficePreviewTool,
      validate_office_file: createValidateOfficeFileTool,
    }),
    create_file: createCreateFileTool,
    prepare_response: createPrepareResponseTool,
    ...(!input.device && { transcribe_audio: createTranscribeAudioTool, inspect_media: createInspectMediaTool }),
    // Never register or dispatch the separately billed image tool on a
    // ChatGPT login or a retry of that login through the API.
    ...(input.imageGeneration === "api" && input.config.OPENAI_API_KEY ? { generate_image: createGenerateImageTool } : {}),
    ...((!input.device || input.config.OPENROUTER_API_KEY) && { generate_speech: createGenerateSpeechTool }),
    ...(input.config.TAVILY_API_KEY ? { web_extract: createWebExtractTool } : {}),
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
  const factories = toolFactories(input);
  return Object.hasOwn(factories, name) ? factories[name](input) : undefined;
}

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { synthesizeSpeech } from "../../audio/speech.js";
import { sandboxWorkspaceFile } from "../../sandbox/paths.js";
import { toToolError } from "./helpers.js";
import { defineBotTool, type ToolBuildInput } from "./types.js";

export function createGenerateSpeechTool(input: ToolBuildInput) {
  return defineBotTool({
    description: "Generate speech with Fish Audio S3 Pro via OpenRouter only for requested spoken audio, narration or voice messages. Voice and document queue one MP3 for delivery with prepare_response. Do not attach it twice. Workspace saves an intermediate asset without sending it.",
    inputSchema: z.object({
      text: z.string().trim().min(1).max(4000).describe("Words to speak in the requested language. Optional inline directions like [whispering] or [excited] control delivery."),
      voice: z.string().trim().min(1).max(128).optional().describe("Known Fish Audio voice ID. Omit for the default voice. Never invent IDs."),
      delivery: z.enum(["voice", "document", "workspace"]).optional().describe("Default voice for a playable message, document for an MP3 file, workspace for editing or embedding."),
    }),
    execute: async ({ text, voice, delivery = "voice" }, signal) => {
      try {
        signal?.throwIfAborted();
        if (!input.config.OPENROUTER_API_KEY) return { error: "Speech synthesis is unavailable." };
        const name = `speech-${randomUUID()}.mp3`;
        const generate = () => synthesizeSpeech(input.config, { text, voice, signal });
        const metadata = { provider: "openrouter", model: input.config.OPENROUTER_SPEECH_MODEL, media_type: "audio/mpeg", delivery };
        if (delivery === "workspace") {
          if (!input.commandRuntime?.writeWorkspaceFile) return { error: "Sandbox workspace is unavailable." };
          const bytes = await generate();
          const virtualPath = `/assets/${name}`;
          await input.commandRuntime.writeWorkspaceFile({
            userId: input.user.tg_id, threadId: input.thread.id, virtualPath, bytes, signal,
          });
          return { ...metadata, attached: false, path: input.device ? virtualPath : sandboxWorkspaceFile(virtualPath), size: bytes.length };
        }
        if (!input.outgoingFiles) return { error: "Attachment queue is unavailable." };
        const file = await input.outgoingFiles.bytes(async () => ({
          bytes: await generate(), name, mime: metadata.media_type, delivery,
        }), signal);
        return { ...metadata, attached: true, file_id: file.fileId, name: file.name, size: file.size };
      } catch (error) {
        signal?.throwIfAborted();
        return toToolError(input, "generate_speech", error);
      }
    },
  });
}

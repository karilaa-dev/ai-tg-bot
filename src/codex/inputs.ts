import { fitsNativeAudio, nativeAudio } from "../audio/native.js";
import type { FileRow, MessageRow, ThreadRow } from "../db/types.js";
import { audioFormat } from "../audio/transcription.js";
import { renderDeliveryPrompt, renderMemoryPrompt, renderThreadSessionContext } from "../ai/prompt.js";
import { englishLanguageNames } from "../locales.js";
import { createMemoTool } from "../ai/tools/memo.js";
import { userMemoryState } from "../memory/userMemory.js";
import { resolveThreadFileDescriptors } from "../sandbox/threadFiles.js";
import { SANDBOX_TELEGRAM_FILES } from "../sandbox/paths.js";
import { MAX_FILE_BYTES } from "../files/limits.js";
import type { ThreadBridge } from "./threadBridge.js";
import type { ImageGeneration } from "../ai/tools/types.js";

type UserInput =
  | { type: "text"; text: string; text_elements: [] }
  | { type: "audio"; url: string }
  | { type: "localImage" | "localAudio"; path: string };

function nativeKind(file: FileRow) {
  if (file.size > MAX_FILE_BYTES) return;
  if (file.type === "image") return "localImage";
  if (file.type !== "audio" || !fitsNativeAudio(file.size)) return;
  const format = audioFormat(file.name, file.mime_type ?? undefined);
  if (format && !["flac", "aac"].includes(format) && file.name.toLowerCase().endsWith("." + format)) return "localAudio";
}

export class MediaPreparationError extends Error {}

// Never interpret file ids in user-supplied text as permissions or local paths.
export async function userInput(bridge: ThreadBridge, message: MessageRow, signal: AbortSignal, steering = false) {
  const input: UserInput[] = [{ type: "text", text: message.text_plain, text_elements: [] }];
  const files = await bridge.repos.files.listForMessage(message.id);
  const selected = files.filter(nativeKind);
  const paths = new Map<string, string>();
  if (selected.length && bridge.commandRuntime) {
    try {
      const descriptors = await resolveThreadFileDescriptors({ repos: bridge.repos, thread: bridge.thread, maxMessageId: message.id }, signal, selected.map(file => file.id));
      const synced = await bridge.commandRuntime.materializeFiles({
        userId: bridge.user.tg_id, threadId: bridge.thread.id, files: descriptors, signal,
      });
      for (const item of synced.files) {
        if (item.status === "available" && item.path?.startsWith(SANDBOX_TELEGRAM_FILES + "/") && !item.path.includes("/../")) {
          paths.set(item.fileId, item.path);
        }
      }
    } catch {
      signal.throwIfAborted();
      // A native audio data URL does not depend on workspace staging.
    }
  }
  for (const file of files) {
    const kind = nativeKind(file);
    const path = paths.get(file.id);
    if (kind === "localImage" && !path) throw new MediaPreparationError("Cannot restore the attached media for Codex.");
    if (kind && path && (kind === "localImage" || /\.(ogg|webm|mp3|wav|m4a)$/i.test(path))) {
      input.push({ type: kind, path });
    } else if (file.type === "audio") {
      // .oga, .opus, suffixes lost to filename sanitization and converted clips
      // use the other native App Server input type, never a text transcript.
      try {
        if (file.size > MAX_FILE_BYTES) throw new Error("Too large to inline.");
        const { bytes } = await bridge.resolveFile(file, signal);
        const audio = await nativeAudio(bytes, signal, audioFormat(file.name, file.mime_type ?? undefined));
        input.push({ type: "audio", url: `data:${audio.mediaType};base64,${audio.data}` });
      } catch {
        signal.throwIfAborted();
        if (steering) throw new MediaPreparationError("Cannot include the audio correction.");
        input.push({ type: "text", text: `Audio ${file.id} could not be included. Inspect a shorter clip with inspect_media.`, text_elements: [] });
      }
    }
  }
  return { input, clientUserMessageId: String(message.id) };
}

// turn/steer replaces the entire context map. Refresh the file list through the
// accepted message, keeping application instructions separate from user data.
export async function additionalContext(
  bridge: ThreadBridge, imageGeneration: ImageGeneration, nativeVideo: boolean,
  steering?: { messageId: number; origin: ThreadRow["origin"] },
) {
  const context: Record<string, { kind: "untrusted" | "application"; value: string }> = {};
  // Codex retains developer instructions across resumes. Use the current
  // turn's capabilities for media, including after a provider change.
  context.images = { kind: "application", value: {
    native: "Use only native Codex imagegen for requested image generation and edits. If unavailable or unsuccessful, report it. Do not use the CLI or an API key.",
    api: "For requested image generation and edits use images__generate_image in Code Mode.",
    off: "Image generation and editing are unavailable on this retry. Do not use a substitute service.",
  }[imageGeneration] };
  if (nativeVideo) {
    context.video = { kind: "application", value:
      "Use only native Video Understanding to analyze uploads. If the tools are missing, explain the limitation. Otherwise restore the selected upload with materialize_chat_files, use its read-only path for metadata and the returned reference for playback. Forward frames and sound in order with image() and audio()." };
  } else if (bridge.currentTurnVideos().length) {
    context.video = { kind: "application", value: "Video analysis is unavailable. Do not extract frames or audio for analysis. Conversion and editing remain available." };
  }
  const origin = steering?.origin ?? bridge.origin;
  const user = steering ? await bridge.repos.users.get(bridge.user.tg_id) ?? bridge.user : bridge.user;
  context.client = { kind: "application", value: renderDeliveryPrompt({ origin, thread: bridge.thread, config: bridge.config }) };
  context.language = { kind: "application", value: `Reply in ${englishLanguageNames[user.lang]} by default.` };
  context.memoryPolicy = { kind: "application", value: renderMemoryPrompt(!!user.memory_enabled, bridge.config.OPTMEM_ENTRY_CHARS) };
  const metadata = steering ? await renderThreadSessionContext({
    repos: bridge.repos, thread: bridge.thread, user: bridge.user, maxMessageId: steering.messageId,
  }) : bridge.currentTurnSessionContext();
  if (metadata) context.chat = { kind: "untrusted", value: metadata };
  return context;
}

// Codex persists untrusted context in history. A changed wake would append
// another copy of the whole snapshot for every newly recorded note.
type Wake = { revision: number | null; output?: string };

export async function startupMemory(bridge: ThreadBridge, signal: AbortSignal, retry?: Wake): Promise<Wake> {
  const { user, thread } = bridge;
  if (!user.memory_enabled) return { revision: null };
  const state = await userMemoryState(bridge.db.db, user.tg_id);
  if (state === "disabled") return { revision: null };
  if (thread.codex_memory_revision === state.revision) return { revision: state.revision };
  if (retry?.revision === state.revision) return retry;
  const wake = await createMemoTool(bridge.buildInput()).execute({ args: ["wake"] }, signal);
  // Missing summaries produce actionable nap instructions on stdout even
  // with a non-zero exit status. Do not forward private diagnostics.
  return { revision: wake.exit_code === 0 && wake.stdout ? state.revision : null, output: wake.stdout };
}

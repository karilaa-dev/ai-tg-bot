import { z } from "zod";
import type { FileRow } from "../../db/types.js";
import { MAX_FILE_BYTES } from "../../files/limits.js";
import { isVideoFile } from "../../files/mediaType.js";
import { getScopedFile, normalizeBashCwd, workspacePath } from "./helpers.js";
import type { ToolBuildInput } from "./types.js";

export const mediaSource = {
  file_id: z.string().uuid().optional(),
  path: z.string().startsWith("/").max(4096).optional(),
};

export function mediaSourceSchema(input: ToolBuildInput) {
  return input.device ? { ...mediaSource, path: workspacePath(input).optional() } : mediaSource;
}

export function mediaGuidance(file: FileRow) {
  if (file.type === "other" && isVideoFile(file.name, file.mime_type)) {
    return { tool: "materialize_chat_files", hint: "Try materialize_chat_files and FFmpeg to inspect frames or extract clips. For sound, try inspect_media or transcribe_audio with the same file_id." } as const;
  }
  if (file.type !== "audio") return;
  return file.size > MAX_FILE_BYTES
    ? {
      tool: "materialize_chat_files",
      hint: "Restore with materialize_chat_files. Use FFmpeg to create audio clips up to 50 MiB and pass each workspace path to inspect_media.",
    } as const
    : { tool: "inspect_media", hint: `inspect_media({ file_id: ${JSON.stringify(file.id)} })` } as const;
}

export async function readMediaSource(
  input: ToolBuildInput,
  source: { file_id?: string; path?: string },
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const { file_id, path } = source;
  if (input.device || input.thread.device_workspace) throw new Error("Computer files cannot be sent to media tools.");
  let bytes: Buffer;
  if (file_id) {
    const file = await getScopedFile(input, file_id);
    if (!file) throw new Error("File not found in this thread.");
    if (!input.resolveFile) throw new Error("Chat file resolver is unavailable.");
    if (file.size > MAX_FILE_BYTES) throw new Error("Media file exceeds 50 MiB.");
    bytes = (await input.resolveFile(file, signal)).bytes;
  } else {
    if (!path || !input.commandRuntime) throw new Error("A workspace path and sandbox runtime are required.");
    bytes = (await input.commandRuntime.readWorkspaceFile({
      userId: input.user.tg_id, threadId: input.thread.id, virtualPath: normalizeBashCwd(path), maxBytes: MAX_FILE_BYTES, signal,
    })).bytes;
  }
  signal?.throwIfAborted();
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error("Media file is empty or exceeds 50 MiB.");
  return bytes;
}

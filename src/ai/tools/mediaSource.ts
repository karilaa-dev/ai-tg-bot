import { z } from "zod";
import type { FileRow } from "../../db/types.js";
import { MAX_FILE_BYTES } from "../../files/limits.js";
import { isVideoFile } from "../../files/mediaType.js";
import { getScopedFile, normalizeBashCwd } from "./helpers.js";
import type { ToolBuildInput } from "./types.js";

export const mediaSource = {
  file_id: z.string().uuid().optional(),
  path: z.string().startsWith("/").max(4096).optional(),
};
export const notAudio = "This file contains video. Only standalone recordings can be used as audio.";

export function mediaGuidance(file: FileRow) {
  if (file.type === "other" && isVideoFile(file.name, file.mime_type)) {
    return { tool: "materialize_chat_files", hint: "Videos are not indexed. Restore the original with materialize_chat_files." } as const;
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
  kind: "audio" | "image",
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const { file_id, path } = source;
  let bytes: Buffer;
  if (file_id) {
    const file = await getScopedFile(input, file_id);
    if (!file) throw new Error("File not found in this thread.");
    if (kind === "audio" && file.type === "other" && isVideoFile(file.name, file.mime_type)) throw new Error(notAudio);
    if (!input.resolveFile) throw new Error("Chat file resolver is unavailable.");
    if (file.size > MAX_FILE_BYTES) throw new Error("Media file exceeds 50 MiB.");
    bytes = (await input.resolveFile(file, signal)).bytes;
  } else {
    if (kind === "audio" && path && isVideoFile(path) && !/\.webm$/i.test(path)) throw new Error(notAudio);
    if (!path || !input.commandRuntime) throw new Error("A workspace path and sandbox runtime are required.");
    bytes = (await input.commandRuntime.readWorkspaceFile({
      userId: input.user.tg_id, threadId: input.thread.id, virtualPath: normalizeBashCwd(path), maxBytes: MAX_FILE_BYTES, signal,
    })).bytes;
  }
  signal?.throwIfAborted();
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error("Media file is empty or exceeds 50 MiB.");
  return bytes;
}

import { z } from "zod";
import { MAX_FILE_BYTES } from "../../files/limits.js";
import { isVideoFile } from "../../files/mediaType.js";
import { getScopedFile, normalizeBashCwd } from "./helpers.js";
import type { ToolBuildInput } from "./types.js";

export const recordingSource = {
  file_id: z.string().uuid().optional(),
  path: z.string().startsWith("/").max(4096).optional(),
};
export const videoHint = "Use video_view for video files, including their audio tracks.";

export async function readRecording(
  input: ToolBuildInput,
  source: { file_id?: string; path?: string },
  kind: "video" | "audio",
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const { file_id, path } = source;
  let bytes: Buffer;
  if (file_id) {
    const file = await getScopedFile(input, file_id);
    if (!file) throw new Error("File not found in this thread.");
    if (kind === "audio" && file.type === "other" && isVideoFile(file.name, file.mime_type)) throw new Error(videoHint);
    if (!input.resolveFile) throw new Error("Chat file resolver is unavailable.");
    if (file.size > MAX_FILE_BYTES) throw new Error("Recording exceeds 50 MiB. Provide a shorter clip.");
    bytes = (await input.resolveFile(file, signal)).bytes;
  } else {
    if (kind === "audio" && path && isVideoFile(path) && !/\.webm$/i.test(path)) throw new Error(videoHint);
    if (!path || !input.commandRuntime) throw new Error("A workspace path and sandbox runtime are required.");
    bytes = (await input.commandRuntime.readWorkspaceFile({
      userId: input.user.tg_id, threadId: input.thread.id, virtualPath: normalizeBashCwd(path), maxBytes: MAX_FILE_BYTES, signal,
    })).bytes;
  }
  signal?.throwIfAborted();
  if (!bytes.length || bytes.length > MAX_FILE_BYTES) throw new Error("Recording is empty or exceeds 50 MiB.");
  return bytes;
}

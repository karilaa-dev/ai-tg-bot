import type { AppConfig } from "../config.js";
import { MAX_FILE_BYTES } from "../files/limits.js";
import type { ChatFileSource, ChatFileSourceAdapter, FileReadPolicy } from "../files/source.js";
import { isUuid } from "../utils/uuid.js";
import type { CommandRuntime, SandboxFileReadResult } from "./types.js";

type SourceConfig = Pick<AppConfig, "SANDBOX_DEPLOYMENT_ID">;

export function sandboxFileSource(
  config: SourceConfig,
  input: Pick<SandboxFileReadResult, "sandboxId" | "size" | "contentSha256"> & {
    fileId: string;
    sourceCanonicalPath: string;
    userId: number;
    threadId: string;
    mimeType?: string | null;
  },
): ChatFileSource {
  return {
    transport: "modal",
    connectionKey: config.SANDBOX_DEPLOYMENT_ID,
    remoteKey: `${input.sandboxId}:file:${input.fileId}:sha256:${input.contentSha256}`,
    locator: {
      workspace_id: input.sandboxId,
      user_id: input.userId,
      thread_id: input.threadId,
      path: input.sourceCanonicalPath,
      size: input.size,
      sha256: input.contentSha256,
    },
    mimeType: input.mimeType ?? null,
  };
}

export class SandboxFileSourceAdapter implements ChatFileSourceAdapter {
  readonly transport = "modal";
  readonly connectionKey: string;

  constructor(config: SourceConfig, private readonly runtime: CommandRuntime) {
    this.connectionKey = config.SANDBOX_DEPLOYMENT_ID;
  }

  fetch(source: ChatFileSource, signal?: AbortSignal, maxBytes = MAX_FILE_BYTES, policy?: FileReadPolicy): Promise<Buffer> {
    const sandboxId = source.locator.workspace_id;
    const userId = source.locator.user_id;
    const threadId = source.locator.thread_id;
    const canonicalPath = source.locator.path;
    if (source.transport !== this.transport || source.connectionKey !== this.connectionKey) throw new Error("Unexpected Modal file source.");
    if (typeof sandboxId !== "string" || !sandboxId) throw new Error("Modal source has no workspace ID.");
    if (typeof canonicalPath !== "string" || !canonicalPath) throw new Error("Sandbox source has no path.");
    if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) throw new Error("Sandbox source has no valid user_id.");
    if (!isUuid(threadId)) throw new Error("Sandbox source has no valid thread_id.");
    return this.runtime.readSourceFile({
      sandboxId, policy, userId, threadId, canonicalPath, maxBytes: Math.min(maxBytes, MAX_FILE_BYTES), signal,
    });
  }
}

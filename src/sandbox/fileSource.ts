import type { AppConfig } from "../config.js";
import { MAX_FILE_BYTES } from "../files/limits.js";
import type { ChatFileSource, ChatFileSourceAdapter, FileReadPolicy } from "../files/source.js";
import { isUuid } from "../utils/uuid.js";
import type { CommandRuntime, SandboxFileReadResult } from "./types.js";

type SourceConfig = Pick<AppConfig, "SANDBOX_DEPLOYMENT_ID" | "SANDBOX_PROVIDER">;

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
    transport: config.SANDBOX_PROVIDER,
    connectionKey: config.SANDBOX_DEPLOYMENT_ID,
    remoteKey: `${input.sandboxId}:file:${input.fileId}:sha256:${input.contentSha256}`,
    locator: {
      [config.SANDBOX_PROVIDER === "modal" ? "workspace_id" : "sandbox_id"]: input.sandboxId,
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
  readonly transport: SourceConfig["SANDBOX_PROVIDER"];
  readonly connectionKey: string;

  constructor(config: SourceConfig, private readonly runtime: CommandRuntime) {
    this.transport = config.SANDBOX_PROVIDER;
    this.connectionKey = config.SANDBOX_DEPLOYMENT_ID;
  }

  fetch(source: ChatFileSource, signal?: AbortSignal, maxBytes = MAX_FILE_BYTES, policy?: FileReadPolicy): Promise<Buffer> {
    const sandboxId = this.transport === "modal" ? source.locator.workspace_id : source.locator.sandbox_id;
    const userId = source.locator.user_id;
    const threadId = source.locator.thread_id;
    const canonicalPath = source.locator.path;
    if (source.transport !== this.transport || source.connectionKey !== this.connectionKey) throw new Error("Unexpected sandbox provider.");
    if (typeof sandboxId !== "string" || !sandboxId) throw new Error("Sandbox source has no storage ID.");
    if (typeof canonicalPath !== "string" || !canonicalPath) throw new Error("Sandbox source has no path.");
    if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId <= 0) throw new Error("Sandbox source has no valid user_id.");
    if (!isUuid(threadId)) throw new Error("Sandbox source has no valid thread_id.");
    return this.runtime.readSourceFile({
      sandboxId, policy, userId, threadId, canonicalPath, maxBytes: Math.min(maxBytes, MAX_FILE_BYTES), signal,
    });
  }
}

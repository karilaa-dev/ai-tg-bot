export interface SandboxThreadFile {
  fileId: string;
  messageId: number | null;
  name: string;
  mimeType: string | null;
  expectedSize: number | null;
  expectedSha256: string | null;
  telegramRefs: Array<{
    id: number;
    telegramFileId: string;
    telegramSize: number | null;
    width?: number | null;
    height?: number | null;
    direction: "inbound" | "outbound";
    mediaKind: "document" | "photo" | "voice" | "audio";
    isPrimary: boolean;
    lastSeenAt: number;
  }>;
}

export interface SandboxCommandRequest {
  userId: number;
  threadId: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  stdin: string;
  workingDir: string;
  timeoutMs: number;
  maxOutputChars: number;
  threadFiles?: SandboxThreadFile[];
  signal?: AbortSignal;
}

export interface SandboxCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  threadFiles: SandboxThreadFileSyncResult;
  error?: string;
}

interface SandboxMaterializedFile {
  fileId: string;
  originalName: string;
  mimeType: string | null;
  path: string | null;
  status: "available" | "source_unavailable" | "restore_failed";
  errorCode?: string;
}

export interface SandboxThreadFileSyncResult {
  directory: string;
  available: number;
  files: SandboxMaterializedFile[];
}

export interface SandboxFileMaterializeRequest {
  userId: number;
  threadId: string;
  files: SandboxThreadFile[];
  signal?: AbortSignal;
}

export interface SandboxFileReadRequest {
  userId: number;
  threadId: string;
  virtualPath: string;
  maxBytes: number;
  /** Decide after hashing when a draft has a separate delivery copy. */
  preserveSource?: boolean | ((contentSha256: string) => boolean);
  threadFiles?: SandboxThreadFile[];
  signal?: AbortSignal;
}

export interface SandboxFileReadResult {
  /** Persistent Modal workspace ID, independent of the VM lifetime. */
  sandboxId: string;
  canonicalPath: string;
  sourceCanonicalPath: string | null;
  bytes: Buffer;
  size: number;
  contentSha256: string;
}

export interface SandboxFileWriteRequest {
  userId: number;
  threadId: string;
  virtualPath: string;
  bytes: Buffer;
  signal?: AbortSignal;
}

export interface SandboxSourceFileReadRequest {
  policy?: import("../files/source.js").FileReadPolicy;
  /** Persistent Modal workspace ID, independent of the VM lifetime. */
  sandboxId: string;
  userId: number;
  threadId: string;
  canonicalPath: string;
  maxBytes: number;
  signal?: AbortSignal;
}

export interface SandboxActivityLease {
  release(): void | Promise<void>;
}

export interface SandboxStagedFile {
  path: string;
  read(maxBytes: number, signal: AbortSignal): Promise<Buffer>;
  dispose(): Promise<void>;
}

// A private Toybox thread lives in its own store, outside the regular chat
// tables. Only the host supplies these bindings. A tool gets file and command
// operations in a single folder, never the machine or an alternate thread ID.
export type MinecraftFolder = {
  id: string; ready: boolean; initialized(): Promise<void>;
};
export interface MinecraftComputer {
  execute(command: string, timeoutMs: number, maxOutputChars: number): Promise<Omit<SandboxCommandResult, "threadFiles">>;
  read(path: string, maxBytes: number): Promise<Buffer>;
  write(path: string, bytes: Buffer): Promise<void>;
}
export type WithMinecraftWorkspace = <T>(scope: {
  userId: number; threadId: string; signal: AbortSignal;
  bind(deployment: string): Promise<MinecraftFolder>;
}, operation: (computer: MinecraftComputer) => Promise<T>) => Promise<T>;

export interface CommandRuntime {
  withMinecraftWorkspace?: WithMinecraftWorkspace;
  deviceTurn?(userId: number, threadId: string): Promise<{
    device: import("../web/device-types.js").DeviceWorkspace;
    commandRuntime: CommandRuntime;
  } | undefined>;
  withCodex?<T>(
    // A queued chat turn can keep waiting until its cancellation or deadline.
    scope: { userId: number; threadId: string; signal?: AbortSignal; retryStartup?: boolean },
    operation: (rpc: import("../codex/rpc.js").CodexRpc) => Promise<T>,
  ): Promise<T>;
  acquireActivityLease?(userId: number, threadId: string): SandboxActivityLease;
  materializeFiles(request: SandboxFileMaterializeRequest): Promise<SandboxThreadFileSyncResult>;
  execute(request: SandboxCommandRequest): Promise<SandboxCommandResult>;
  computerFileSize?(request: SandboxFileReadRequest): Promise<number>;
  snapshotComputerImage?(request: SandboxFileReadRequest & { snapshot: string; snapshotSha256: string }): Promise<number | undefined>;
  stageWorkspaceFile?(request: SandboxFileReadRequest): Promise<SandboxStagedFile>;
  readWorkspaceFile(request: SandboxFileReadRequest): Promise<SandboxFileReadResult>;
  writeWorkspaceFile?(request: SandboxFileWriteRequest): Promise<void>;
  readSourceFile(request: SandboxSourceFileReadRequest): Promise<Buffer>;
  dispose(): Promise<void>;
}

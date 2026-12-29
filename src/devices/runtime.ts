import { randomUUID } from "node:crypto";
import type { CodexRpc } from "../codex/rpc.js";
import { withDeviceCodex } from "../codex/device.js";
import { sha256Hex } from "../files/hash.js";
import { maxStoredFileBytes } from "../files/limits.js";
import type { RuntimeInput } from "../sandbox/files.js";
import type { CommandRuntime, SandboxFileReadRequest, SandboxFileWriteRequest, SandboxFileMaterializeRequest,
  SandboxThreadFileSyncResult, SandboxCommandRequest, SandboxSourceFileReadRequest } from "../sandbox/types.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import type { DeviceHub } from "./hub.js";
import { nativePath, workspace } from "./workspace.js";

type Scope = { userId: number; threadId: string; signal?: AbortSignal; retryStartup?: boolean };
const CHUNK = 1024 * 1024;

// Dynamic tools use slash-separated paths relative to the attested workspace.
// The native executor separately enforces the Codex sandbox for commands and patches.
function transferPath(virtual: string) {
  const name = virtual.replace(/^\//, "");
  if (/[\x00-\x1f\\:]/.test(name) || name.split("/").some(p => !p || p === ".." || p === ".")) {
    throw new Error("Invalid workspace path.");
  }
  return name;
}

export class RoutedRuntime implements CommandRuntime {
  constructor(private readonly input: RuntimeInput, private readonly modal: CommandRuntime, private readonly hub: DeviceHub) {}

  private async owned(userId: number, threadId: string) {
    const thread = await this.input.repos.threads.get(threadId);
    if (!thread || thread.user_id !== userId) throw new Error("Invalid workspace owner.");
    return thread;
  }

  async deviceWorkspace(userId: number, threadId: string) {
    return workspace(await this.owned(userId, threadId));
  }

  async withCodex<T>(scope: Scope, operation: (rpc: CodexRpc) => Promise<T>): Promise<T> {
    const thread = await this.owned(scope.userId, scope.threadId);
    const device = workspace(thread);
    if (!device) return this.modal.withCodex!(scope, operation);
    const [root] = await this.input.repos.threads.chain(thread);
    const client = this.hub.connection(scope.userId, device);
    return client.withExecutor(device, scope.signal, endpoint => withDeviceCodex({
      config: this.input.config, ...scope, familyId: root.id, ...endpoint,
      device: { ...device, windowsSandbox: client.windowsSandbox },
    }, operation));
  }

  async execute(request: SandboxCommandRequest) {
    if (await this.deviceWorkspace(request.userId, request.threadId)) {
      throw new Error("Toolbox commands are unavailable on a connected computer.");
    }
    return this.modal.execute(request);
  }

  async stageWorkspaceFile(request: SandboxFileReadRequest) {
    if (await this.deviceWorkspace(request.userId, request.threadId)) {
      throw new Error("Read-only staging is unavailable on a connected computer.");
    }
    return this.modal.stageWorkspaceFile!(request);
  }

  async readSourceFile(request: SandboxSourceFileReadRequest) {
    if (await this.deviceWorkspace(request.userId, request.threadId)) throw new Error("No Modal source for this chat.");
    return this.modal.readSourceFile(request);
  }

  async readWorkspaceFile(request: SandboxFileReadRequest) {
    const device = await this.deviceWorkspace(request.userId, request.threadId);
    if (!device) return this.modal.readWorkspaceFile(request);
    const client = this.hub.connection(request.userId, device);
    const path = transferPath(request.virtualPath);
    let offset = 0;
    const parts: Buffer[] = [];
    while (true) {
      const limit = Math.min(CHUNK, request.maxBytes - offset);
      const reply = await client.request({ action: "read", mode: device.mode, folder: device.folder, path, offset, limit }, request.signal);
      if (typeof reply.data !== "string" || reply.data.length > 4 * Math.ceil(limit / 3)) throw new Error("Invalid computer file.");
      const bytes = Buffer.from(reply.data, "base64");
      if (bytes.length > limit || bytes.toString("base64") !== reply.data) throw new Error("Invalid computer file.");
      parts.push(bytes);
      offset += bytes.length;
      if (reply.end === true) break;
      if (bytes.length !== limit || offset >= request.maxBytes) throw new Error("Computer file exceeds the size limit.");
    }
    const bytes = Buffer.concat(parts);
    return { sandboxId: device.deviceId, canonicalPath: "/" + path, sourceCanonicalPath: null,
      bytes, size: offset, contentSha256: sha256Hex(bytes) };
  }

  private async upload(device: DeviceWorkspace, request: SandboxFileWriteRequest) {
    const client = this.hub.connection(request.userId, device);
    const path = transferPath(request.virtualPath);
    const session = randomUUID();
    try {
      for (let offset = 0; ; offset += CHUNK) {
        const end = offset + CHUNK >= request.bytes.length;
        const data = request.bytes.subarray(offset, offset + CHUNK).toString("base64");
        await client.request({ action: "write", session, mode: device.mode, folder: device.folder, path, data, offset, end }, request.signal);
        if (end) return;
      }
    } catch (error) {
      client.cancel(session);
      throw error;
    }
  }

  async writeWorkspaceFile(request: SandboxFileWriteRequest) {
    const device = await this.deviceWorkspace(request.userId, request.threadId);
    if (!device) return this.modal.writeWorkspaceFile!(request);
    return this.upload(device, request);
  }

  async materializeFiles(request: SandboxFileMaterializeRequest): Promise<SandboxThreadFileSyncResult> {
    const device = await this.deviceWorkspace(request.userId, request.threadId);
    if (!device) return this.modal.materializeFiles(request);
    const paths = nativePath(device.platform);
    const relative = ".karilaa-files/" + request.threadId;
    const directory = paths.join(device.folder, relative);
    const result: SandboxThreadFileSyncResult = { directory, available: 0, files: [] };
    for (const descriptor of request.files) {
      const { fileId, name: originalName, mimeType } = descriptor;
      const meta = { fileId, originalName, mimeType };
      try {
        const file = await this.input.repos.files.get(fileId);
        if (!file || file.user_id !== request.userId || !this.input.fileResolver) throw new Error("Unknown chat file.");
        const { bytes } = await this.input.fileResolver.resolveFile(file, request.signal,
          maxStoredFileBytes(this.input.config), { excludeSandbox: true, allowSandboxStart: false, stopAfterRead: true });
        const name = fileId + "-" + Array.from(originalName.replace(/[\x00-\x1f<>:"/\\|?*]/g, "_")).slice(-50).join("").replace(/[. ]+$/, "_");
        await this.upload(device, { ...request, bytes, virtualPath: relative + "/" + name });
        result.files.push({ ...meta, status: "available", path: paths.join(directory, name) });
        result.available++;
      } catch {
        request.signal?.throwIfAborted();
        result.files.push({ ...meta, status: "restore_failed", path: null });
      }
    }
    return result;
  }

  acquireActivityLease(userId: number, threadId: string) {
    return this.modal.acquireActivityLease?.(userId, threadId) ?? { release() {} };
  }

  async dispose() { this.hub.close(); await this.modal.dispose(); }
}

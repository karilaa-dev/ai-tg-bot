import { DeviceError } from "./errors.js";
import { randomUUID } from "node:crypto";
import type { CodexRpc } from "../codex/rpc.js";
import { withDeviceCodex } from "../codex/device.js";
import { computerFilePath, computerFileSize, transferPath } from "./files.js";
import type { RuntimeInput } from "../sandbox/files.js";
import type { CommandRuntime, SandboxFileReadRequest, SandboxFileWriteRequest, SandboxFileMaterializeRequest,
  SandboxThreadFileSyncResult, SandboxCommandRequest, SandboxSourceFileReadRequest } from "../sandbox/types.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import type { DeviceHub } from "./hub.js";
import { nativePath, workspace } from "./workspace.js";

type Scope = { userId: number; threadId: string; signal?: AbortSignal; retryStartup?: boolean };
const CHUNK = 1024 * 1024;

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
    for (let attempt = 0; ; attempt++) {
      let entered = false;
      try {
        scope.signal?.throwIfAborted();
        const client = attempt === 0 ? this.hub.connection(scope.userId, device)
          : await this.hub.reconnected(scope.userId, device, scope.signal);
        return await client.withExecutor(device, scope.signal, endpoint => withDeviceCodex({
          config: this.input.config, ...scope, familyId: root.id, ...endpoint,
          device: { ...device, windowsSandbox: client.windowsSandbox },
        }, rpc => {
          // This is the first callback that can submit a model turn, start
          // a command or touch a rollout. Never replay anything past it.
          endpoint.signal.throwIfAborted();
          entered = true;
          return operation(rpc);
        }));
      } catch (error) {
        scope.signal?.throwIfAborted();
        const retry = scope.retryStartup === true && attempt === 0 && !entered && error instanceof DeviceError
          && (error.reason === "closed" || error.reason === "disconnected" || error.reason === "offline" || error.reason === "timeout");
        if (error instanceof DeviceError) {
          this.input.logger?.warn("computer session interrupted", { threadId: thread.id, platform: device.platform,
            mode: device.mode, phase: entered ? "operation" : "startup", reason: error.reason, retry });
        }
        if (!retry) throw error;
      }
    }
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

  async computerFileSize(request: SandboxFileReadRequest) {
    const device = await this.deviceWorkspace(request.userId, request.threadId);
    if (!device) throw new Error("Not a computer chat.");
    const size = await computerFileSize(this.hub.connection(request.userId, device), device, request.virtualPath, request.signal);
    if (size > request.maxBytes) throw new Error("Computer file exceeds the size limit.");
    return size;
  }

  async snapshotComputerImage(request: SandboxFileReadRequest & { snapshot: string }) {
    const device = await this.deviceWorkspace(request.userId, request.threadId);
    if (!device) return;
    const client = this.hub.connection(request.userId, device);
    if (!client.toolImageSnapshots) return;
    const { size } = await client.request({ action: "snapshot", mode: device.mode, folder: device.folder,
      path: transferPath(request.virtualPath), snapshot: request.snapshot, limit: request.maxBytes }, request.signal);
    return size;
  }

  async readWorkspaceFile(request: SandboxFileReadRequest) {
    if (await this.deviceWorkspace(request.userId, request.threadId)) {
      throw new Error("Computer files are only available on the computer. Use local commands to inspect them.");
    }
    return this.modal.readWorkspaceFile(request);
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
    const directory = device.folder;
    const result: SandboxThreadFileSyncResult = { directory, available: 0, files: [] };
    for (const descriptor of request.files) {
      const { fileId, name: originalName, mimeType } = descriptor;
      const meta = { fileId, originalName, mimeType };
      try {
        const file = await this.input.repos.files.get(fileId);
        if (!file || file.user_id !== request.userId) throw new Error("Unknown chat file.");
        const path = await computerFilePath(this.input.repos.files, file, device);
        await computerFileSize(this.hub.connection(request.userId, device), device, path, request.signal);
        result.files.push({ ...meta, status: "available", path: paths.join(directory, path) });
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

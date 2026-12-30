import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import type { AppConfig } from "../config.js";
import type { ComputerImageReads } from "../devices/imageReads.js";
import { DeviceError } from "../devices/errors.js";
import { sha256Hex } from "../files/hash.js";
import { asRecord } from "../util/records.js";
import type { DeviceWorkspace } from "../web/device-types.js";
import { CodexRpc, type Params, type StdioProcess } from "./rpc.js";

type DeviceSession = {
  config: AppConfig;
  userId: number;
  threadId: string;
  familyId?: string;
  device: DeviceWorkspace;
  signal?: AbortSignal;
  execServerUrl: string;
  authBearerToken: string;
  imageReads?: ComputerImageReads;
  turnStarted?: (notifyOffline: () => void) => void;
};

// One App Server and one remote environment per operation. An environment ID
// is local to this process. Pairing and authorization happen at the relay.
const environmentId = "computer";

function serverConfig(device: DeviceWorkspace) {
  if (device.platform === "windows" && device.mode === "auto"
    && device.windowsSandbox !== "mxc" && device.windowsSandbox !== "elevated") {
    throw new Error("Set up the Windows sandbox on the connected computer before using Auto.");
  }
  // The legacy workspace-write policy grants broad filesystem reads. Let
  // exec-server resolve its OS defaults and the selected workspace natively.
  return `cli_auth_credentials_store = "ephemeral"
mcp_oauth_credentials_store = "disabled"
approval_policy = "never"
${device.mode === "auto" ? 'default_permissions = "computer"' : 'sandbox_mode = "read-only"'}
web_search = "live"
check_for_update_on_startup = false
project_root_markers = []
project_doc_max_bytes = 0

[analytics]
enabled = false
[skills]
include_instructions = false
[agents]
enabled = false
[features]
apps = false
plugins = false
remote_plugin = false
recommended_plugins = false
skill_mcp_dependency_install = false
multi_environment_mcp = false
executor_capability_discovery = false
executor_capability_discovery_v2 = false
in_app_local_automation = false
hooks = false
memories = false
goals = false
multi_agent_v2 = false
${device.mode === "auto" ? `[permissions.computer.filesystem]
":minimal" = "read"
":workspace_roots" = "write"
[permissions.computer.network]
enabled = false` : ""}
${device.platform === "windows" && device.mode === "auto" ? `[windows]\nsandbox = "${device.windowsSandbox}"` : ""}
`;
}

/** Bind the target at the RPC boundary, including after a cold resume and
 * secondary turns (e.g. file reuse). Never use a PC path as the server cwd. */
export class DeviceCodexRpc extends CodexRpc {
  constructor(process: StdioProcess, readonly device: DeviceWorkspace, private readonly turnStarted?: DeviceSession["turnStarted"],
    readonly imageReads?: ComputerImageReads) { super(process); }

  override async request(method: string, params: Params = {}, signal?: AbortSignal, timeoutMs?: number) {
    if (/^(?:fs|command|process)\//.test(method)) {
      throw new Error("Local Codex operations are disabled for computer chats.");
    }
    const setup = method === "thread/start" || method === "thread/resume" || method === "thread/fork";
    const full = this.device.mode === "full";
    const environments = [{ environmentId, cwd: this.device.folder, runtimeWorkspaceRoots: [this.device.folder] }];
    if (setup || method === "turn/start") {
      params = { ...params, approvalPolicy: "never" };
      delete params.cwd;
      delete params.permissions;
      delete params.runtimeWorkspaceRoots;
      delete params.sandbox;
      delete params.sandboxPolicy;
      if (!full) params.permissions = "computer";
      else if (setup) params.sandbox = "danger-full-access";
      else params.sandboxPolicy = { type: "dangerFullAccess" };
      if (method === "thread/start" || method === "turn/start") params.environments = environments;
    }
    const result = await super.request(method, params, signal, timeoutMs);
    if (method === "turn/start" && asRecord(result.turn)?.id) {
      this.turnStarted?.(() => {
        // This can arrive between commands. Inform the running model without
        // fabricating a user message, restarting the turn or replacing its context.
        // The turn may already be finishing. The relay also reports offline on RPCs.
        void super.request("thread/inject_items", { threadId: params.threadId, items: [{
          type: "message", role: "developer", content: [{ type: "input_text", text:
            "The paired computer disconnected during this turn. You no longer have access to it for the rest of this turn. "
            + "A restart may cause this, but the disconnect does not confirm what completed. Never replay an unconfirmed command. "
            + "Continue any work that needs no computer access. Tell the user what is known and what needs verification after reconnecting." }],
        }] }, signal, 3_000).catch(() => {});
      });
    }
    if (setup && (result.approvalPolicy !== "never" || (full ? asRecord(result.sandbox)?.type !== "dangerFullAccess"
      : asRecord(result.activePermissionProfile)?.id !== "computer"))) {
      throw new Error("Codex could not apply the selected computer permissions.");
    }
    return result;
  }
}

export async function withDeviceCodex<T>(session: DeviceSession, operation: (rpc: CodexRpc) => Promise<T>): Promise<T> {
  const { config, signal, device, execServerUrl, authBearerToken } = session;
  signal?.throwIfAborted();
  const settings = serverConfig(device);
  const family = sha256Hex(JSON.stringify([config.SANDBOX_DEPLOYMENT_ID, session.userId, device.deviceId, session.familyId ?? session.threadId]));
  const root = path.resolve(config.FILE_STORAGE_PATH, ".device-codex", family);
  const sessions = path.join(root, "sessions");
  await fs.mkdir(sessions, { recursive: true, mode: 0o700 });
  // Share only the fork family's native rollouts. Config, auth, generated
  // images, logs, and local indexes are private to this invocation.
  // Codex sends paths under CODEX_HOME to the remote sandbox. Keep that
  // directory anonymous and put only SQLite indexes on the rollout volume
  // so concurrent resumes don't compete for the system's /tmp quota.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bot-device-codex-"));
  let index: string | undefined;
  try {
    index = await fs.mkdtemp(path.join(root, "index-"));
    await fs.symlink(sessions, path.join(home, "sessions"), "junction");
    await fs.writeFile(path.join(home, "config.toml"), settings, { mode: 0o600 });
    await fs.writeFile(path.join(home, "environments.toml"), 'include_local = false\ndefault = "none"\n', { mode: 0o600 });
    signal?.throwIfAborted();
    const cli = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
    const child = spawn(process.execPath, [cli, "app-server", "--strict-config", "--stdio"], {
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, CODEX_SQLITE_HOME: index, PATH: process.env.PATH },
    });
    const exit = new Promise<number>(resolve => {
      child.once("error", () => resolve(-1));
      child.once("close", code => resolve(code ?? -1));
    });
    const rpc = new DeviceCodexRpc({
      stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
      wait: () => exit, kill: async () => { child.kill("SIGKILL"); },
    }, device, session.turnStarted, session.imageReads);
    const stop = () => { void rpc.close().catch(() => undefined); };
    signal?.addEventListener("abort", stop, { once: true });
    try {
      await rpc.initialize(signal);
      const local = await rpc.request("environment/status", { environmentId: "local" }, signal);
      if (local.status !== "unknown") throw new Error("Local Codex execution must be disabled for computer chats.");
      // Exercise the authenticated bridge before sending credentials or input.
      try {
        await rpc.request("environment/add", { environmentId, execServerUrl, authBearerToken, connectTimeoutMs: 15_000 }, signal, 20_000);
        await rpc.request("environment/info", { environmentId }, signal, 15_000);
      } catch (error) {
        signal?.throwIfAborted();
        throw new DeviceError(error instanceof Error && error.name === "TimeoutError" ? "timeout" : "startup");
      }
      return await operation(rpc);
    } finally {
      signal?.removeEventListener("abort", stop);
      await rpc.close();
    }
  } finally {
    await Promise.all([
      fs.rm(home, { recursive: true, force: true }),
      index && fs.rm(index, { recursive: true, force: true }),
    ]);
  }
}

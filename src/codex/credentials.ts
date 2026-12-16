import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import { raceWithAbort } from "../files/cancel.js";
import { sha256Hex } from "../files/hash.js";
import { CodexRpc, RpcError } from "./rpc.js";

const auth = z.looseObject({
  tokens: z.looseObject({
    account_id: z.string().min(1),
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    id_token: z.string().min(1),
  }),
});
// Only recognize the CLI's explicit API-key-only format. Never use its key
// or infer API-only mode from a partial or damaged ChatGPT credential.
const apiKeyLogin = z.strictObject({ auth_mode: z.literal("apikey"), OPENAI_API_KEY: z.string().trim().min(1) });
export type CodexCredential = z.infer<typeof auth>;
export type DeviceCode = { userCode: string; verificationUri: string; expiresInSeconds?: number };
export type DeviceLogin = (input: { notify(code: DeviceCode): void; signal: AbortSignal }) => Promise<CodexCredential>;

export type Login =
  | { type: "chatgptAuthTokens"; accessToken: string; chatgptAccountId: string }
  | { type: "apiKey"; apiKey: string };

// Only the initial credential lookup can identify an API-only installation.
// Missing files during token refresh must still count as OAuth failures.
export class NoChatGPTLogin extends Error {}

async function read(file: string) {
  return auth.parse(JSON.parse(await fs.readFile(file, "utf8")));
}

function missing(error: unknown) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }

async function write(file: string, value: CodexCredential, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await fs.mkdir(path.dirname(file), { mode: 0o700, recursive: true });
  const tmp = file + "." + randomUUID();
  try {
    await fs.writeFile(tmp, JSON.stringify(auth.parse(value)) + "\n", { flag: "wx", mode: 0o600, signal });
    signal?.throwIfAborted();
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

// The host only runs the official account methods. Never load a developer's
// config, MCP servers, plugins or project from the bot's working directory.
async function accountServer(
  signal: AbortSignal,
  action: (rpc: CodexRpc) => Promise<void>,
  previous?: CodexCredential,
) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "bot-codex-login-"));
  const file = path.join(home, "auth.json");
  try {
    if (previous) await write(file, previous, signal);
    await fs.writeFile(path.join(home, "config.toml"), 'cli_auth_credentials_store="file"\n[analytics]\nenabled=false\n');
    const cli = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
    signal.throwIfAborted();
    const child = spawn(process.execPath, [
      cli, "app-server", "--strict-config", "--stdio",
      "--disable", "plugins", "--disable", "remote_plugin", "--disable", "apps",
    ], {
      cwd: home, env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH },
    });
    const exit = new Promise<number>(resolve => {
      child.once("error", () => resolve(-1));
      child.once("close", code => resolve(code ?? -1));
    });
    const rpc = new CodexRpc({
      stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
      stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
      stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
      wait: () => exit,
      kill: async () => { child.kill("SIGKILL"); },
    });
    try {
      await rpc.initialize(signal);
      await action(rpc);
      signal.throwIfAborted();
      return await read(file);
    } finally {
      await rpc.close();
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

export const deviceLogin: DeviceLogin = async ({ notify, signal }) => accountServer(signal, async rpc => {
  let finish!: (completed: { id: unknown; success: boolean }) => void;
  const completion = new Promise<{ id: unknown; success: boolean }>(resolve => { finish = resolve; });
  rpc.onNotification = (method, params) => {
    if (method === "account/login/completed") finish({ id: params.loginId, success: params.success === true });
  };
  const code = await rpc.request("account/login/start", { type: "chatgptDeviceCode" }, signal);
  if (code.type !== "chatgptDeviceCode" || typeof code.userCode !== "string" || typeof code.verificationUrl !== "string") {
    throw new Error("Unexpected Codex login response.");
  }
  try {
    notify({ userCode: code.userCode, verificationUri: code.verificationUrl });
    const result = await raceWithAbort(completion, AbortSignal.any([signal, rpc.signal]));
    if (!result.success || result.id !== code.loginId) throw new Error("Codex device login failed.");
  } catch (error) {
    await rpc.request("account/login/cancel", { loginId: code.loginId }, undefined, 2_000).catch(() => undefined);
    throw error;
  }
});

function expiring(token: string) {
  // Only used for proactive refresh. The service authenticates the token.
  try {
    const { exp } = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
    return typeof exp === "number" && exp * 1000 < Date.now() + 60_000;
  } catch { return false; }
}

export class CodexCredentials {
  private readonly managed: string;
  private readonly cli: string;
  private tail = Promise.resolve();
  private observed?: { tokenHash: string; rejected: boolean };

  constructor(config: Pick<AppConfig, "CODEX_AUTH_DIR" | "CODEX_AUTH_FILE">) {
    this.managed = path.resolve(config.CODEX_AUTH_DIR, "auth.json");
    const cli = config.CODEX_AUTH_FILE ?? "~/.codex/auth.json";
    this.cli = cli.startsWith("~/") ? path.join(os.homedir(), cli.slice(2)) : path.resolve(cli);
  }

  private async current() {
    if (this.managed !== this.cli) {
      try { return { file: this.managed, value: await read(this.managed) }; }
      catch (error) { if (!missing(error)) throw error; }
    }
    const data: unknown = JSON.parse(await fs.readFile(this.cli, "utf8"));
    if (apiKeyLogin.safeParse(data).success) return;
    return { file: this.cli, value: auth.parse(data) };
  }

  private serial<T>(action: () => Promise<T>) {
    const task = this.tail.then(action);
    this.tail = task.then(() => undefined, () => undefined);
    return task;
  }

  async status(): Promise<"available" | "missing" | "invalid"> {
    try {
      const current = await this.current();
      if (!current) return "missing";
      const { value } = current;
      return this.observed?.rejected && this.observed.tokenHash === sha256Hex(value.tokens.access_token) ? "invalid" : "available";
    } catch (error) { return missing(error) ? "missing" : "invalid"; }
  }

  private observe(accessToken: string) {
    const tokenHash = sha256Hex(accessToken);
    if (this.observed?.tokenHash !== tokenHash) this.observed = { tokenHash, rejected: false };
  }

  // Only a result for this token can change its warning. A successful API
  // retry or a late rejection after a new login says nothing about that login.
  recordAuth(accessToken: string, accepted: boolean) {
    if (this.observed?.tokenHash === sha256Hex(accessToken)) this.observed.rejected = !accepted;
  }

  saveLogin(value: CodexCredential, signal?: AbortSignal) {
    return this.serial(async () => {
      await write(this.managed, value, signal);
      this.observed = undefined;
    });
  }

  async oauth(signal: AbortSignal, previous?: Extract<Login, { type: "chatgptAuthTokens" }>) {
    return raceWithAbort(this.serial(async () => {
      signal.throwIfAborted();
      const current = await this.current().catch(error => {
        if (!missing(error)) throw error;
      });
      if (!current) {
        if (previous) throw new Error("Codex credentials changed during refresh.");
        throw new NoChatGPTLogin("No ChatGPT login configured.");
      }
      let { tokens } = current.value;
      if (previous && tokens.account_id !== previous.chatgptAccountId) throw new Error("Codex account changed.");
      this.observe(tokens.access_token);
      if (expiring(tokens.access_token) || previous?.accessToken === tokens.access_token) {
        // Once refresh starts it may rotate the refresh token. Finish and save
        // it even if the turn was cancelled during the request.
        const timeout = AbortSignal.timeout(30_000);
        const refreshed = await accountServer(timeout, async rpc => {
          await rpc.request("account/read", { refreshToken: true }, timeout);
        }, current.value).catch(error => {
          if (error instanceof RpcError && error.method === "account/read") this.recordAuth(tokens.access_token, false);
          throw error;
        });
        if (refreshed.tokens.account_id !== tokens.account_id || refreshed.tokens.access_token === tokens.access_token) {
          this.recordAuth(tokens.access_token, false);
          throw new Error("Codex refresh failed.");
        }
        const latest = await this.current();
        if (latest?.file !== current.file || latest.value.tokens.refresh_token !== tokens.refresh_token) {
          throw new Error("Codex credentials changed during refresh.");
        }
        await write(current.file, refreshed);
        tokens = refreshed.tokens;
        this.observe(tokens.access_token);
      }
      return { type: "chatgptAuthTokens" as const, accessToken: tokens.access_token, chatgptAccountId: tokens.account_id };
    }), signal);
  }
}

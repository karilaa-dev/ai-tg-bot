import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexCredentials, type CodexCredential, type DeviceLogin } from "../../src/codex/credentials.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { accessToken } from "../helpers/localCodex.js";
type ProviderAuthInteraction = Parameters<DeviceLogin>[0];
import { CodexLoginManager } from "../../src/web/codex-login.js";
import { deferred } from "../helpers/async.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Codex device login", () => {
  it("atomically creates the bot's native login without writing the external CLI file", async () => {
    const authFile = await temporaryAuthFile();
    const cli = path.join(path.dirname(authFile), "cli.json");
    const store = new CodexCredentials({ CODEX_AUTH_DIR: path.dirname(authFile), CODEX_AUTH_FILE: cli });
    expect(await store.status()).toBe("missing");
    const manager = new CodexLoginManager({
      credentialStatus: () => store.status(), saveCredential: (value, signal) => store.saveLogin(value, signal),
      login: async ({ notify }) => {
        notify({ userCode: "ABCD-EFGH", verificationUri: "https://auth.openai.com/codex/device" });
        return credential();
      },
    });
    cleanups.push(() => manager.stop());
    await manager.start();
    await vi.waitFor(async () => expect((await manager.status()).login.status).toBe("success"));
    expect(JSON.parse(await fs.readFile(authFile, "utf8"))).toEqual(credential());
    expect((await fs.stat(authFile)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(path.dirname(authFile))).toEqual(["auth.json"]);
    expect(await store.oauth(new AbortController().signal)).toEqual({
      type: "chatgptAuthTokens", accessToken, chatgptAccountId: "account-new",
    });
    expect(JSON.stringify(await manager.status())).not.toMatch(/private-|account-new|access_token/);
  });

  it("shares one pending login and preserves previous credentials on cancellation and late completion", async () => {
    const authFile = await temporaryAuthFile();
    const store = new CodexCredentials({ CODEX_AUTH_DIR: path.dirname(authFile), CODEX_AUTH_FILE: authFile });
    await store.saveLogin(credential("old"));
    const previous = await fs.readFile(authFile, "utf8");
    const oauth = deferred<CodexCredential>();
    const login = vi.fn(async (interaction: ProviderAuthInteraction) => {
      interaction.notify({ userCode: "ABCD-EFGH", verificationUri: "https://auth.openai.com/codex/device", expiresInSeconds: 900 });
      return oauth.promise;
    });
    const manager = new CodexLoginManager({ credentialStatus: () => store.status(), saveCredential: (value, signal) => store.saveLogin(value, signal), login });
    cleanups.push(() => manager.stop());
    await Promise.all([manager.start(), manager.start(), manager.start()]);
    await vi.waitFor(async () => expect((await manager.status()).login).toMatchObject({ status: "pending", userCode: "ABCD-EFGH" }));
    expect(login).toHaveBeenCalledOnce();
    expect(await fs.readFile(authFile, "utf8")).toBe(previous);
    expect((await manager.cancel()).login).toEqual({ status: "cancelled" });
    oauth.resolve(credential());
    await Promise.resolve();
    expect(await fs.readFile(authFile, "utf8")).toBe(previous);
    expect((await manager.status()).login).toEqual({ status: "cancelled" });
  });

  it("waits for device cleanup after UI cancellation", async () => {
    const cleanup = deferred<CodexCredential>();
    const manager = new CodexLoginManager({ credentialStatus: async () => "missing", saveCredential: vi.fn(), login: () => cleanup.promise });
    await manager.start();
    await manager.cancel();
    const stopped = vi.fn();
    const stopping = manager.stop().then(stopped);
    await new Promise(resolve => setImmediate(resolve));
    expect(stopped).not.toHaveBeenCalled();
    cleanup.reject(new Error("cancelled"));
    await stopping;
    expect(stopped).toHaveBeenCalledOnce();
  });

  it("expires a stalled code and startup request without exposing provider errors", async () => {
    vi.useFakeTimers();
    const save = vi.fn();
    const login = vi.fn(async (interaction: ProviderAuthInteraction) => {
      interaction.notify({ userCode: "ABCD-EFGH", verificationUri: "https://auth.openai.com/codex/device", expiresInSeconds: 5 });
      return new Promise<CodexCredential>((_, reject) => interaction.signal.addEventListener("abort", () => reject(interaction.signal.reason)));
    });
    const manager = new CodexLoginManager({ credentialStatus: async () => "missing", saveCredential: save, login });
    cleanups.push(() => manager.stop());
    await manager.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await manager.status()).login).toEqual({ status: "expired", error: expect.any(String) });
    expect(save).not.toHaveBeenCalled();
    login.mockImplementation(async ({ signal }) => new Promise<CodexCredential>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
    await manager.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await manager.status()).login.status).toBe("expired");
    login.mockRejectedValue(new Error("access_token=private-access refresh_token=private-refresh"));
    await manager.start();
    await vi.runAllTimersAsync();
    expect((await manager.status()).login.status).toBe("error");
    expect(JSON.stringify(await manager.status())).not.toContain("private-");
  });

  it("reports persistence failure safely and permits a fresh login afterward", async () => {
    let saved = false;
    const save = vi.fn(async () => { saved = true; }).mockRejectedValueOnce(new Error("EACCES /private/path private-refresh"));
    const manager = new CodexLoginManager({ credentialStatus: async () => saved ? "available" : "missing", saveCredential: save, login: async () => credential() });
    cleanups.push(() => manager.stop());
    await manager.start();
    await vi.waitFor(async () => expect((await manager.status()).login.status).toBe("error"));
    expect(JSON.stringify(await manager.status())).not.toMatch(/private-|EACCES/);
    await manager.start();
    await vi.waitFor(async () => expect((await manager.status()).login.status).toBe("success"));
  });

  it("waits for a credential commit on cancellation and prevents new logins after shutdown", async () => {
    const commit = deferred<void>();
    const save = vi.fn(() => commit.promise);
    const manager = new CodexLoginManager({ credentialStatus: async () => "available", saveCredential: save, login: async () => credential() });
    await manager.start();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    const cancelled = manager.cancel();
    commit.resolve();
    expect((await cancelled).login.status).toBe("success");
    await manager.stop();
    await expect(manager.start()).rejects.toThrow("stopping");
  });

  it("ignores late device codes while credentials are being committed", async () => {
    const commit = deferred<void>();
    let provider!: ProviderAuthInteraction;
    const save = vi.fn(() => commit.promise);
    const manager = new CodexLoginManager({
      credentialStatus: async () => "available", saveCredential: save,
      login: async interaction => { provider = interaction; return credential(); },
    });
    await manager.start();
    await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
    provider.notify({ userCode: "LATE-CODE", verificationUri: "https://auth.openai.com/codex/device" });
    const duringCommit = await manager.status();
    const stopping = manager.stop();
    commit.resolve();
    await stopping;
    expect(duringCommit.login).toEqual({ status: "starting" });
    expect((await manager.status()).login.status).toBe("success");
  });

  it("bounds shutdown while a credential commit is waiting for an old refresh", async () => {
    vi.useFakeTimers();
    let commitSignal: AbortSignal | undefined;
    const manager = new CodexLoginManager({
      credentialStatus: async () => "available",
      saveCredential: async (_credential, signal) => { commitSignal = signal; return new Promise<void>(() => {}); },
      login: async () => credential(),
    });
    await manager.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(commitSignal?.aborted).toBe(false);
    const stopping = manager.stop();
    await vi.advanceTimersByTimeAsync(30_000);
    await stopping;
    expect(commitSignal?.aborted).toBe(true);
    expect((await manager.status()).login.status).toBe("error");
  });

  it("rejects unexpected verification links without saving credentials", async () => {
    const save = vi.fn();
    const manager = new CodexLoginManager({
      credentialStatus: async () => "missing", saveCredential: save,
      login: async (interaction) => {
        interaction.notify({ userCode: "ABCD-EFGH", verificationUri: "https://example.com/phishing" });
        return credential();
      },
    });
    cleanups.push(() => manager.stop());
    await manager.start();
    await vi.waitFor(async () => expect((await manager.status()).login.status).toBe("error"));
    expect(save).not.toHaveBeenCalled();
    expect(JSON.stringify(await manager.status())).not.toContain("example.com");
  });
});

async function temporaryAuthFile(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "codex-login-test-"));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  return path.join(directory, "nested", "auth.json");
}

function credential(account = "new"): CodexCredential {
  return {
    auth_mode: "chatgpt",
    tokens: { id_token: accessToken, access_token: accessToken, refresh_token: "private-refresh", account_id: `account-${account}` },
  };
}

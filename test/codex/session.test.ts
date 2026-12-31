import { expect, it, vi } from "vitest";
import type { CodexCredentials, Login } from "../../src/codex/credentials.js";
import type { CodexRpc } from "../../src/codex/rpc.js";
import { loginCodex } from "../../src/codex/session.js";

it("shares an in-flight token refresh and retries after a transient failure", async () => {
  const signal = new AbortController().signal;
  const login = { type: "chatgptAuthTokens", accessToken: "first", chatgptAccountId: "account" } as const;
  const rpc = { request: async () => login } as unknown as CodexRpc;
  const pending = Promise.withResolvers<Login>();
  const oauth = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ ...login, accessToken: "next" });
  const state = await loginCodex(rpc, { oauth, recordAuth: vi.fn() } as unknown as CodexCredentials, login, signal);
  const refresh = () => rpc.onRequest!("account/chatgptAuthTokens/refresh", {}, signal);
  const both = Promise.allSettled([refresh(), refresh()]);
  expect(oauth).toHaveBeenCalledTimes(1);
  pending.reject(new Error("timeout"));
  expect((await both).map(r => r.status)).toEqual(["rejected", "rejected"]);
  expect(state.refreshFailed()).toBe(true);
  await expect(refresh()).resolves.toMatchObject({ accessToken: "next" });
  expect(oauth).toHaveBeenCalledTimes(2);
  expect(state.refreshFailed()).toBe(false);
});

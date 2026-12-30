import { afterEach, expect, it, vi } from "vitest";
import { bindChatRequests, chatApi, invalidateChatRequests } from "../../src/web/client/chat/api.js";

afterEach(() => { invalidateChatRequests(); vi.unstubAllGlobals(); });

it("encrypts the first attachment before history loads and keeps question answers alongside the completed ticket", async () => {
  bindChatRequests(42);
  const session = crypto.randomUUID();
  const keys = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
  const key = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64");
  const answer = { text: "Red, dark, Blue", questionId: 10, questionAnswers: ["Red, dark", "Blue"] };
  const secret = "private file contents";
  const file = new File([secret], "test.txt", { type: "text/plain" });
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(url.split("/").at(-1)!);
    expect(new Headers(init.headers).get("X-Chat-User")).toBe("42");
    expect(init.body).not.toBeInstanceOf(FormData);
    if (!init.body) return Response.json({ computer: true });
    if (init.body instanceof Blob) {
      expect(init.body.size).toBe(file.size + 28);
      expect(await init.body.text()).not.toContain(secret);
      expect(new Headers(init.headers).get("X-File-Session")).toBe(session);
      return new Response(null, { status: 204 });
    }
    const data = JSON.parse(String(init.body));
    if (url.endsWith("/messages")) {
      expect(data).toEqual({ ...answer, requestId: expect.any(String), deviceUploads: [session] });
      return Response.json({ messageId: 11, turnId: 12, queued: false });
    }
    expect(data).toEqual({ name: file.name, type: file.type, size: file.size });
    return Response.json({ session, key });
  });
  const result = await chatApi.send(crypto.randomUUID(), { ...answer, requestId: crypto.randomUUID(), files: [file] });
  expect(result.messageId).toBe(11);
  expect(calls).toEqual(["device-files", "device-files", "device-files", "messages"]);
});

it("keeps disconnected answers retryable and dismisses only explicitly closed cards", async () => {
  bindChatRequests(42);
  const send = () => chatApi.send("paired", { questionId: 1, text: "A3", requestId: crypto.randomUUID(), files: [] });
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ error: "Computer offline." }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ error: "This question is closed." }, { status: 409, headers: { "X-Chat-Action-Closed": "1" } })));
  await expect(send()).rejects.toMatchObject({ message: "Computer offline.", status: 409, actionClosed: false });
  await expect(send()).rejects.toMatchObject({ status: 409, actionClosed: true });
});

it("never falls back to multipart when the destination is unknown or a computer is offline", async () => {
  bindChatRequests(42);
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ computer: true }))
    .mockResolvedValueOnce(Response.json({ error: "Computer offline." }, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const input = { text: "Go", requestId: crypto.randomUUID(), files: [new File(["private"], "file")] };
  await expect(chatApi.send("unknown", input)).rejects.toThrow("destination");
  await expect(chatApi.send("offline", input)).rejects.toThrow("offline");
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const [, init] of fetch.mock.calls) expect(init.body).not.toBeInstanceOf(FormData);
});

it("resumes only confirmed files when retrying a failed computer send", async () => {
  bindChatRequests(42);
  const thread = crypto.randomUUID(), requestId = crypto.randomUUID();
  const first = crypto.randomUUID(), failed = crypto.randomUUID(), replacement = crypto.randomUUID();
  const keys = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
  const key = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64");
  const uploads: string[] = [];
  const messages: string[][] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (!init.body) return Response.json({ computer: true });
    if (init.body instanceof Blob) {
      uploads.push(new Headers(init.headers).get("X-File-Session")!);
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/messages")) {
      messages.push(body.deviceUploads);
      if (messages.length === 1) return Response.json({ error: "Disk full" }, { status: 409 });
      return Response.json({ messageId: 11, turnId: 12, queued: false });
    }
    if (body.resume === first) return Response.json({ session: first, ready: true });
    if (body.resume === failed) return Response.json({ session: replacement, key });
    return Response.json({ session: body.name === "a" ? first : failed, key });
  });
  const input = { requestId, text: "Both", files: [new File(["a"], "a"), new File(["b"], "b")] };
  await expect(chatApi.send(thread, input)).rejects.toThrow("Disk full");
  expect((await chatApi.send(thread, input)).messageId).toBe(11);
  expect(uploads).toEqual([first, failed, replacement]);
  expect(messages).toEqual([[first, failed], [first, replacement]]);
});

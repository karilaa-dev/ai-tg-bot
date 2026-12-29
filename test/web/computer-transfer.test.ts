import { afterEach, expect, it, vi } from "vitest";
import { bindChatRequests, chatApi, invalidateChatRequests } from "../../src/web/client/chat/api.js";

afterEach(() => { invalidateChatRequests(); vi.unstubAllGlobals(); });

it("encrypts the first attachment before history loads and sends only the completed ticket with the message", async () => {
  bindChatRequests(42);
  const session = crypto.randomUUID();
  const keys = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
  const key = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64");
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
      expect(data).toEqual({ text: "", requestId: expect.any(String), deviceUploads: [session] });
      return Response.json({ messageId: 11, turnId: 12, queued: false });
    }
    expect(data).toEqual({ name: file.name, type: file.type, size: file.size });
    return Response.json({ session, key });
  });
  const result = await chatApi.send(crypto.randomUUID(), { text: "", requestId: crypto.randomUUID(), files: [file] });
  expect(result.messageId).toBe(11);
  expect(calls).toEqual(["device-files", "device-files", "device-files", "messages"]);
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

import { fixtureUuid } from "./uuid-fixtures.js";
import { afterEach, expect, it, vi } from "vitest";
import type { Api } from "grammy";
import { AttachmentLoader, type LoadedAttachment } from "../../src/web/client/attachments.js";
import { downloadTelegramFile } from "../../src/files/telegram.js";
import { loadTestConfig } from "../../src/config.js";
import { FileTooLargeError } from "../../src/files/limits.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("loads one attachment per session, deduplicates refreshes, and cancels work on navigation", async () => {
  const pending: Array<(response: Response) => void> = [];
  const signals: AbortSignal[] = [];
  const fetch = vi.fn((_url: string, options: RequestInit) => new Promise<Response>((resolve, reject) => {
    pending.push(resolve);
    const signal = options.signal!;
    signals.push(signal);
    signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  vi.stubGlobal("fetch", fetch);
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  let states = new Map<string, LoadedAttachment>();
  const loader = new AttachmentLoader(fixtureUuid(1), next => { states = next; });
  const file = (id: string) => ({ id, name: `${id}.txt`, size: 5, mimeType: "text/plain", caption: null });
  for (let id = 1; id <= 5; id++) loader.load(file(fixtureUuid(id)), "auto");
  loader.load(file(fixtureUuid(1)), "auto");
  expect(fetch).toHaveBeenCalledTimes(1);
  pending[0]!(new Response("hello", { headers: { "Content-Type": "text/plain" } }));
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(states.get(fixtureUuid(1))).toMatchObject({ status: "ready", text: "hello", url: "blob:fixture" });
  expect(create).toHaveBeenCalledOnce();
  loader.dispose();
  expect(signals.every(signal => signal.aborted)).toBe(true);
  expect(revoke).toHaveBeenCalledWith("blob:fixture");
  await Promise.resolve();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("keeps a UTF-8 character split at the preview limit out of the text and preserves the full download", async () => {
  const prefix = "a".repeat(64 * 1024 - 1);
  const body = prefix + "Журнал";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "Content-Type": "text/plain; charset=utf-8" } })));
  const blob = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fixture");
  let states = new Map<string, LoadedAttachment>();
  const loader = new AttachmentLoader(fixtureUuid(9), next => { states = next; });
  const file = { id: fixtureUuid(10), name: "output.txt", size: Buffer.byteLength(body), mimeType: "text/plain", caption: null };
  loader.load(file, "auto");
  await vi.waitFor(() => expect(states.get(file.id)?.status).toBe("ready"));
  expect(states.get(file.id)).toMatchObject({ text: prefix, textTruncated: true });
  expect(await (blob.mock.calls[0]![0] as Blob).text()).toBe(body);
  loader.dispose();
});

it("shows file errors and retries only when requested", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "File unavailable" }), { status: 502 })));
  let states = new Map<string, LoadedAttachment>();
  const loader = new AttachmentLoader(fixtureUuid(9), next => { states = next; });
  const file = { id: fixtureUuid(3), name: "a.txt", size: 5, mimeType: "text/plain", caption: null };
  loader.load(file, "auto");
  await vi.waitFor(() => expect(states.get(fixtureUuid(3))?.status).toBe("error"));
  loader.load(file, "auto");
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.mocked(fetch).mockResolvedValue(new Response("hello"));
  loader.load(file, "download", true);
  await vi.waitFor(() => expect(states.get(fixtureUuid(3))?.status).toBe("ready"));
  expect(vi.mocked(fetch).mock.calls.at(-1)?.[0]).toBe(`/api/threads/${fixtureUuid(9)}/files/${fixtureUuid(3)}?mode=download`);
  loader.dispose();
});

it("stops Telegram reads when actual bytes exceed the automatic download limit", async () => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(3));
    controller.enqueue(new Uint8Array(3));
  }, cancel });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  const api = { getFile: vi.fn().mockResolvedValue({ file_path: "files/a.txt" }) } as unknown as Api;
  await expect(downloadTelegramFile({ api, config: loadTestConfig(), fileId: "test", maxBytes: 5 })).rejects.toBeInstanceOf(FileTooLargeError);
  expect(cancel).toHaveBeenCalledOnce();
});

it("accepts the exact byte boundary and rejects oversized Telegram metadata before fetching", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("hello")));
  const getFile = vi.fn().mockResolvedValue({ file_path: "files/a.txt", file_size: 5 });
  const api = { getFile } as unknown as Api;
  expect((await downloadTelegramFile({ api, config: loadTestConfig(), fileId: "test", maxBytes: 5 })).bytes.toString()).toBe("hello");
  getFile.mockResolvedValue({ file_path: "files/a.txt", file_size: 6 });
  await expect(downloadTelegramFile({ api, config: loadTestConfig(), fileId: "test", maxBytes: 5 })).rejects.toBeInstanceOf(FileTooLargeError);
  expect(fetch).toHaveBeenCalledOnce();
});


it("waits for explicit sandbox approval without retrying during refresh", async () => {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => Response.json({ code: "sandbox_consent_required" }, { status: 409 })));
  let states = new Map<string, LoadedAttachment>();
  const loader = new AttachmentLoader(fixtureUuid(9), next => { states = next; });
  const file = { id: fixtureUuid(3), name: "a.png", size: 5, mimeType: "image/png", caption: null };
  loader.load(file, "auto");
  await vi.waitFor(() => expect(states.get(fixtureUuid(3))).toEqual({ status: "error", needsSandbox: true }));
  loader.load(file, "auto");
  expect(fetch).toHaveBeenCalledTimes(1);
  vi.mocked(fetch).mockResolvedValue(new Response("hello"));
  loader.load(file, "download", true, true);
  await vi.waitFor(() => expect(states.get(fixtureUuid(3))?.status).toBe("ready"));
  expect(vi.mocked(fetch).mock.calls.at(-1)?.[0]).toBe(`/api/threads/${fixtureUuid(9)}/files/${fixtureUuid(3)}?mode=download&sandbox=start`);
  const request = vi.mocked(fetch).mock.calls.at(-1)?.[1];
  expect(request?.method).toBe("POST");
  const headers = new Headers(request?.headers);
  expect(headers.get("X-Conversation-Sandbox-Consent")).toBe("start");
  expect(headers.get("X-Admin-Request")).toBe("1");
  expect(request?.credentials).toBe("same-origin");
  expect(request?.cache).toBe("no-store");
  loader.dispose();
});

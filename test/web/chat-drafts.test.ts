import { fixtureUuid } from "./uuid-fixtures.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindChatRequests, chatFetch, invalidateChatRequests } from "../../src/web/client/chat/api.js";
import { DraftStore, editDraft, emptyDraft, type Draft, type PendingSend } from "../../src/web/client/chat/drafts.js";
import { LiveDraft } from "../../src/web/client/chat/live-draft.js";
import { acceptFiles, fileProblemText } from "../../src/web/client/chat/composer.js";
import { CoalescedRead } from "../../src/web/client/request-state.js";
import { deferred } from "../helpers/async.js";

beforeEach(() => {
  const entries = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    get length() { return entries.size; },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
});
afterEach(() => { invalidateChatRequests(); vi.unstubAllGlobals(); });

const message: Draft = { text: "Alice's private message", files: [new File(["private"], "private.txt")], requestId: "same-request" };
const sending: Extract<PendingSend, { status: "sending" }> = { ...message, requestId: "same-request", status: "sending" };
const failedMessage: Extract<PendingSend, { status: "failed" }> = { ...message, requestId: "same-request", status: "failed", error: new Error("Send failed") };

it("scopes persisted drafts by verified user and removes legacy and other-user drafts", () => {
  sessionStorage.setItem("chat-draft:new", "unscoped legacy text");
  sessionStorage.setItem("unrelated", "keep");
  const alice = new DraftStore(1);
  expect(alice.read("new")).toEqual(emptyDraft);
  alice.write("new", message);
  alice.write(fixtureUuid(2), message);
  expect(sessionStorage.getItem("chat-draft:1:new")).toBe(message.text);
  const bob = new DraftStore(2);
  expect(bob.read("new")).toEqual(emptyDraft);
  expect(bob.read(fixtureUuid(2))).toEqual(emptyDraft);
  expect(sessionStorage.getItem("chat-draft:1:new")).toBeNull();
  expect(sessionStorage.getItem("unrelated")).toBe("keep");
});

it("retains text across reloads only for the same account", () => {
  new DraftStore(1).write(fixtureUuid(2), message);
  expect(new DraftStore(1).read(fixtureUuid(2))).toEqual({ ...emptyDraft, text: message.text });
});

it("keeps retry identity for unchanged sends and separate choices until the answer changes", () => {
  const reply = { text: "Red, dark, Blue", questionId: 28, questionAnswers: ["Red, dark", "Blue"], requestId: "retry_my_question", files: [] };
  const rejected = acceptFiles([], message.files, 1);
  expect(editDraft(reply, { files: rejected.files })).toBe(reply);
  const text = " " + reply.text + "\n";
  expect(editDraft(reply, { text })).toEqual({ ...reply, text });
  const attached = editDraft(reply, { files: message.files });
  expect(attached).toEqual({ ...reply, files: message.files, requestId: null });
  expect(editDraft(attached, { files: [] })).toEqual({ ...reply, requestId: null });
  const edited = editDraft(reply, { text: "Blue" });
  expect(edited).toEqual({ text: "Blue", files: [], requestId: null, questionId: 28 });
  expect(editDraft(edited, { text: "" }).questionId).toBeUndefined();
});

it("preserves question identity and separate choices for a retry after reload", () => {
  const id = fixtureUuid(22);
  const reply = { text: "Red, dark, Blue", questionId: 28, questionAnswers: ["Red, dark", "Blue"], requestId: "retry_my_question", files: [] };
  new DraftStore(1).beginSend(id, { ...reply, status: "sending" });
  expect(new DraftStore(1).pending(id)).toEqual([{ ...reply, status: "failed", error: null }]);
  new DraftStore(1).write(id, reply);
  expect(new DraftStore(1).read(id)).toEqual(reply);
});

it("recovers an interrupted text send for manual retry and forgets it on acknowledgement", () => {
  const threadId = fixtureUuid(2);
  const draft = { text: "Unsure whether this was received", files: [], requestId: "retry_this_message" };
  const alice = new DraftStore(1);
  alice.beginSend(threadId, { ...draft, status: "sending" });
  alice.beginSend(threadId, sending);
  alice.beginSend(threadId, { ...draft, requestId: "oversized_message", text: "x".repeat(32_001), status: "sending" });

  const storageKey = "chat-draft:1:pending:" + threadId;
  const saved: unknown[] = JSON.parse(sessionStorage.getItem(storageKey)!);
  expect(saved).toEqual([{ text: draft.text, requestId: draft.requestId }]);
  sessionStorage.setItem(storageKey, JSON.stringify([null, ...saved, { requestId: false }]));

  const reloaded = new DraftStore(1);
  expect(reloaded.pending(threadId)).toEqual([{ ...draft, status: "failed", error: null }]);
  expect(reloaded.pending(threadId)).toBe(reloaded.pending(threadId));
  expect(reloaded.removeFailedSend(threadId, draft.requestId)).toBe(true);
  reloaded.write(threadId, draft);
  const editing = new DraftStore(1);
  expect(editing.read(threadId)).toEqual(draft);
  expect(editing.beginSend(threadId, { ...draft, status: "sending" })).toBe(true);
  editing.write(threadId, emptyDraft);
  editing.confirmSend(threadId, draft.requestId, 285);
  expect(new DraftStore(1).pending(threadId)).toEqual([]);
  expect(new DraftStore(1).read(threadId)).toEqual(emptyDraft);

  editing.queueStart(fixtureUuid(3), draft);
  expect(new DraftStore(2).pending(fixtureUuid(3))).toEqual([]);
  expect(new DraftStore(1).pending(fixtureUuid(3))).toEqual([]);
});

it("revokes files, retry ids, queued starts and late writes on sign-out, even for the same account", async () => {
  const alice = new DraftStore(1);
  alice.write("new", message);
  alice.queueStart(fixtureUuid(3), message);
  alice.beginSend(fixtureUuid(2), sending);
  alice.failSend(fixtureUuid(2), sending.requestId, failedMessage.error);
  const completion = deferred<void>();
  const lateFailure = completion.promise.then(() => {
    alice.beginSend(fixtureUuid(2), sending);
    alice.failSend(fixtureUuid(2), sending.requestId, failedMessage.error);
    alice.write("new", message);
    alice.queueStart(fixtureUuid(4), message);
  });
  alice.close();
  const nextLogin = new DraftStore(1);
  completion.resolve();
  await lateFailure;
  expect(alice.active).toBe(false);
  expect(alice.read("new")).toEqual(emptyDraft);
  expect(alice.takeStart(fixtureUuid(3))).toBeUndefined();
  expect(alice.takeStart(fixtureUuid(4))).toBeUndefined();
  expect(alice.pending(fixtureUuid(2))).toEqual([]);
  expect(nextLogin.pending(fixtureUuid(2))).toEqual([]);
  expect(nextLogin.read(fixtureUuid(2))).toEqual(emptyDraft);
  expect(nextLogin.read("new")).toEqual(emptyDraft);
  expect(sessionStorage.length).toBe(0);
});

it("keeps failed sends separate from newer drafts, scoped to their thread and session", () => {
  const alice = new DraftStore(1);
  const newer = { ...emptyDraft, text: "newer draft" };
  alice.write(fixtureUuid(2), newer);
  alice.beginSend(fixtureUuid(2), sending);
  alice.failSend(fixtureUuid(2), sending.requestId, failedMessage.error);
  expect(alice.pending(fixtureUuid(2))).toEqual([failedMessage]);
  expect(alice.pending(fixtureUuid(3))).toEqual([]);
  expect(new DraftStore(2).pending(fixtureUuid(2))).toEqual([]);
  expect(alice.read(fixtureUuid(2))).toEqual(newer);
  alice.queueStart(fixtureUuid(3), message);
  expect(alice.takeStart(fixtureUuid(3))).toEqual(message);
  expect(alice.takeStart(fixtureUuid(3))).toBeUndefined();
});

it("notifies the current subscriber when an in-flight send finishes after navigation", () => {
  const drafts = new DraftStore(1);
  const previousView = vi.fn();
  const unsubscribe = drafts.subscribe(previousView);
  drafts.beginSend(fixtureUuid(2), sending);
  unsubscribe();
  const currentView = vi.fn();
  drafts.subscribe(currentView);
  drafts.beginSend(fixtureUuid(2), sending);
  drafts.failSend(fixtureUuid(2), sending.requestId, failedMessage.error);
  expect(previousView).toHaveBeenCalledTimes(1);
  expect(currentView).toHaveBeenCalledTimes(1);
  expect(drafts.pending(fixtureUuid(2))).toEqual([failedMessage]);
  drafts.close();
  drafts.beginSend(fixtureUuid(2), sending);
  drafts.failSend(fixtureUuid(2), sending.requestId, failedMessage.error);
  expect(currentView).toHaveBeenCalledTimes(2);
  expect(drafts.pending(fixtureUuid(2))).toEqual([]);
});

it("releases original uploads after confirmation without reopening the chat", () => {
  const drafts = new DraftStore(1);
  drafts.beginSend(fixtureUuid(2), sending);
  drafts.beginSend(fixtureUuid(3), sending);
  drafts.failSend(fixtureUuid(3), sending.requestId, failedMessage.error);
  drafts.write(fixtureUuid(2), { ...emptyDraft, text: "A newer draft" });
  drafts.confirmSend(fixtureUuid(2), "same-request", 285);
  expect(drafts.pending(fixtureUuid(2))).toEqual([{
    requestId: "same-request", status: "sent", messageId: 285, sentAt: expect.any(Number),
    text: "Alice's private message", fileNames: ["private.txt"],
  }]);
  expect(drafts.pending(fixtureUuid(3))).toEqual([failedMessage]);
  expect(drafts.read(fixtureUuid(2))).toEqual({ ...emptyDraft, text: "A newer draft" });
  drafts.close();
  drafts.confirmSend(fixtureUuid(2), "same-request", 285);
  expect(drafts.pending(fixtureUuid(2))).toEqual([]);
});

it("accepts only one active send per request id and keeps confirmation until history includes it", () => {
  const drafts = new DraftStore(1);
  const threadId = fixtureUuid(2);
  expect(drafts.beginSend(threadId, sending)).toBe(true);
  expect(drafts.beginSend(threadId, sending)).toBe(false);
  expect(drafts.removeFailedSend(threadId, sending.requestId)).toBe(false);
  drafts.failSend(threadId, sending.requestId, failedMessage.error);
  expect(drafts.beginSend(threadId, sending)).toBe(true);
  drafts.confirmSend(threadId, sending.requestId, 285);
  expect(drafts.beginSend(threadId, sending)).toBe(false);
  drafts.failSend(threadId, sending.requestId, failedMessage.error);
  drafts.reconcileSends(threadId, new Set([200]));
  expect(drafts.pending(threadId)).toMatchObject([{ status: "sent", messageId: 285 }]);
  drafts.reconcileSends(threadId, new Set([285]));
  expect(drafts.pending(threadId)).toEqual([]);
});

it("coalesces refreshes while ignoring duplicate older-page requests", () => {
  const read = new CoalescedRead();
  expect(read.start()).toBe(true);
  expect(read.start(false)).toBe(false);
  expect(read.takeRefresh()).toBe(false);
  expect(read.start()).toBe(false);
  expect(read.start()).toBe(false);
  expect(read.takeRefresh()).toBe(true);
  expect(read.finish()).toBe(false);
  expect(read.start()).toBe(true);
  expect(read.start()).toBe(false);
  expect(read.finish()).toBe(true);
  expect(read.start()).toBe(true);
});

it("keeps in-memory drafts revocable when browser storage is unavailable", () => {
  vi.stubGlobal("sessionStorage", { get length() { throw new Error("Storage disabled"); }, getItem() { throw new Error("Storage disabled"); }, setItem() { throw new Error("Storage disabled"); } });
  const drafts = new DraftStore(1);
  drafts.write(fixtureUuid(2), message);
  expect(drafts.read(fixtureUuid(2))).toEqual(message);
  drafts.close();
  expect(drafts.read(fixtureUuid(2))).toEqual(emptyDraft);
});

it("ignores expired responses from requests belonging to a revoked session", async () => {
  const response = deferred<Response>();
  const dispatchEvent = vi.fn();
  vi.stubGlobal("window", { dispatchEvent });
  vi.stubGlobal("fetch", () => response.promise);
  const request = chatFetch(`/api/chat/threads/${fixtureUuid(2)}/messages`);
  invalidateChatRequests();
  response.resolve(new Response(null, { status: 401 }));
  await expect(request).rejects.toMatchObject({ status: 401 });
  expect(dispatchEvent).not.toHaveBeenCalled();
  await expect(chatFetch("/api/chat/threads")).rejects.toMatchObject({ status: 401 });
  expect(dispatchEvent).toHaveBeenCalledOnce();
});

it("binds private requests to the verified account without using that assertion as authentication", async () => {
  let received: Headers | undefined;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    received = new Headers(init.headers);
    expect(init.credentials).toBe("same-origin");
    return new Response(null, { status: 200 });
  });
  bindChatRequests(1001);
  await chatFetch("/api/chat/threads", { method: "POST" });
  expect(received?.get("X-Chat-User")).toBe("1001");
  expect(received?.get("X-Chat-Request")).toBe("1");
});

it("renders optional live response drafts through the text renderer without executing markup or OpenUI", () => {
  for (const draft of [undefined, null, { text: "", thinking: "" }]) {
    expect(renderToStaticMarkup(createElement(LiveDraft, { draft }))).toBe("");
  }
  const html = renderToStaticMarkup(createElement(LiveDraft, { draft: { text: '<script>alert("private")</script>\n\n**Working**', thinking: "Thinking about the answer" } }));
  expect(html).toContain("Assistant response in progress");
  expect(html).toContain("<strong>Working</strong>");
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("chat-openui");
});

it("shows a live chain line while a reply starts, before any text or tool output", () => {
  const live = { state: "generating" as const, startedAt: Date.now() - 14_000, queuedTurns: 0 };
  const html = renderToStaticMarkup(createElement(LiveDraft, { draft: null, live }));
  expect(html).toContain("Thinking");
  expect(html).toContain("14s");
  const queued = renderToStaticMarkup(createElement(LiveDraft, { draft: null, live: { state: "queued", startedAt: Date.now(), queuedTurns: 3 } }));
  expect(queued).toContain("Waiting to start");
  expect(queued).toContain("2 ahead");
  expect(queued).not.toContain("chain-time");
});

it("keeps valid attachments when another exceeds the size or count limit", () => {
  const file = (name: string, size: number) => new File([new Uint8Array(size)], name);
  const ten = Array.from({ length: 10 }, (_, i) => file(i + ".zip", 10));
  expect(acceptFiles([], ten, 10)).toEqual({ files: ten, problem: null });
  expect(acceptFiles(ten, [file("extra", 1)], 10).problem).toEqual({ kind: "too-many" });

  const overflow = acceptFiles(ten.slice(1), [file("large.zip", 11), file("fits", 1)], 10);
  expect(overflow.problem).toMatchObject({ kind: "too-large", names: ["large.zip"] });
  expect(overflow.files.at(-1)?.name).toBe("fits");

  const total = acceptFiles([file("first", 9)], [file("big.zip", 2), file("small", 1)], 10, 10);
  expect(total.files.map(item => item.name)).toEqual(["first", "small"]);
  expect(total.problem).toEqual({ kind: "total-too-large", names: ["big.zip"], maxBytes: 10 });
  expect(fileProblemText(total.problem!, "ru")).toContain("big.zip");
});

it("restores a computer destination with its text but requires fresh capabilities and Full access", () => {
  const store = new DraftStore(1);
  const id = fixtureUuid(4);
  const draft = { ...emptyDraft, text: "Use this computer" };
  store.write("new", draft);
  store.write("new", draft, {
    device: { id, name: "Office", platform: "windows", defaultFolder: "private", online: true,
      verified: true, autoEnabled: true, fullEnabled: true, connectionId: "previous" },
    target: { mode: "full", deviceId: id, folder: "C:\Work", confirmation: "sensitive" }, expiresAt: Date.now() + 10000,
  });
  expect(sessionStorage.getItem("chat-draft:1:new")).toBeNull();
  expect(sessionStorage.getItem("chat-draft:1:computer:new")).not.toMatch(/sensitive|previous|private|expiresAt/);
  const reloaded = new DraftStore(1);
  expect(reloaded.read("new")).toEqual(draft);
  expect(reloaded.restoredComputer?.device.online).toBe(false);
  expect(reloaded.restoredComputer?.target).toEqual({ mode: "full", deviceId: id, folder: "C:\Work" });
  reloaded.write("new", draft);
  expect(new DraftStore(1).restoredComputer).toBeUndefined();
});

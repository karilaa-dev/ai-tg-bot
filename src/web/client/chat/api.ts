import { previewComputerFile, uploadComputerFile } from "./device-files.js";
import { AttachmentCache, type AttachmentSource } from "../attachments.js";
import type { ToyHistory, ToyThread, ChatHistory, ChatPasskeyPrompt, ChatPasskeys, ChatSchedule, ChatScheduleInput, ChatSchedulePatch, ChatSendResult, ChatSession, ChatSettings, ChatSettingsPatch, ChatThread } from "../../chat-types.js";
import type { ClientDevice, DeviceIcon, DeviceTarget } from "../../device-types.js";
import type { WebMemories, WebMessage, WebPage } from "../../types.js";
import { localizeServerError, type UiLanguage } from "../i18n.js";
import type { Reply } from "./drafts.js";
import type { PasskeyApi } from "../passkeys.js";

export const CHAT_SESSION_EXPIRED_EVENT = "chat-session-expired";
type RequestSession =
  | { kind: "unbound" }
  | { kind: "bound"; userId: number; attachments: AttachmentSource; history: Map<string, { etag: string; body: ChatHistory }> };

let requestSession: RequestSession = { kind: "unbound" };
const maxHistoryCopies = 16;
// Only the original File object in this login can suggest resuming an upload.
// A failed send keeps its files in memory, never in browser storage.
const previousUploads = new WeakMap<File, { session: RequestSession; threadId: string; requestId: string; ticket: string }>();
export function bindChatRequests(userId: number) {
  invalidateChatRequests();
  const attachments: AttachmentSource = {
    cache: new AttachmentCache(),
    url: (threadId, id, image) => image ? `/api/chat/threads/${threadId}/tool-images/${id}/${image}` : `/api/chat/threads/${threadId}/files/${id}`,
    fetch: async (url, init) => {
      if (requestSession.kind !== "bound" || requestSession.attachments !== attachments) {
        return Promise.reject(new DOMException("Session ended", "AbortError"));
      }
      const session = requestSession;
      const response = await chatFetch(url, init);
      if (!response.ok || init.method === "HEAD" || !response.headers.has("X-Karilaa-Computer")) return response;
      return previewComputerFile(response, options => {
        if (session !== requestSession) throw new DOMException("Session ended", "AbortError");
        return chatFetch(url, { ...options, signal: init.signal });
      });
    },
  };
  requestSession = { kind: "bound", userId, attachments, history: new Map() };
}
export function invalidateChatRequests() {
  const previous = requestSession;
  requestSession = { kind: "unbound" };
  if (previous.kind === "bound") {
    previous.history.clear();
    previous.attachments.cache?.dispose();
  }
}
export function chatUserId() {
  return requestSession.kind === "bound" ? requestSession.userId : undefined;
}
export function getChatAttachmentSource(): AttachmentSource {
  if (requestSession.kind !== "bound") throw new Error("File access requires a verified chat session.");
  return requestSession.attachments;
}

export type ChatMessage = WebMessage;

export class ChatApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const fallbackMessage = (status: number) => status === 429 ? "Too many requests. Wait a moment and try again."
  : status === 413 ? "These files are too large to send."
  : status >= 500 ? "The bot could not complete this request. Try again."
  : "The request could not be completed. Try again.";

function errorText(body: unknown): string | null {
  if (typeof body !== "object" || body === null || !("error" in body)) return null;
  return typeof body.error === "string" && body.error ? body.error : null;
}

/** Every chat request is same-origin; writes carry the CSRF marker the server requires. */
export async function chatFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const session = requestSession;
  const headers = new Headers(init.headers);
  // A request made for a specific account keeps naming it, even if the page has since rebound.
  if (session.kind === "bound" && !headers.has("X-Chat-User")) headers.set("X-Chat-User", String(session.userId));
  if (init.method && !["GET", "HEAD"].includes(init.method.toUpperCase())) headers.set("X-Chat-Request", "1");
  const response = await fetch(url, { ...init, headers, credentials: "same-origin", cache: init.cache ?? "no-store" });
  if (response.status === 401) {
    if (url !== "/api/chat/session" && session === requestSession && !init.signal?.aborted) window.dispatchEvent(new Event(CHAT_SESSION_EXPIRED_EVENT));
    throw new ChatApiError("Your session ended. Sign in again to continue.", 401);
  }
  return response;
}

async function chatJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await chatFetch(url, init);
  const raw = await response.text();
  let body: unknown = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { /* Proxies can return HTML error pages. */ }
  if (!response.ok) throw new ChatApiError(errorText(body) ?? fallbackMessage(response.status), response.status);
  return body as T;
}

/** Reuse the parsed copy when the server confirms with 304 that the history is unchanged. */
async function historyJson(url: string, signal: AbortSignal): Promise<ChatHistory> {
  const session = requestSession;
  const historyCopies = session.kind === "bound" ? session.history : null;
  const copy = historyCopies?.get(url);
  const response = await chatFetch(url, { signal, headers: copy ? { "If-None-Match": copy.etag } : undefined });
  if (response.status === 304 && copy) return copy.body;
  const raw = await response.text();
  let body: unknown = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { /* Proxies can return HTML error pages. */ }
  if (!response.ok) throw new ChatApiError(errorText(body) ?? fallbackMessage(response.status), response.status);
  const etag = response.headers.get("ETag");
  if (etag && historyCopies && session === requestSession) {
    historyCopies.delete(url);
    historyCopies.set(url, { etag, body: body as ChatHistory });
    if (historyCopies.size > maxHistoryCopies) historyCopies.delete(historyCopies.keys().next().value!);
  }
  return body as ChatHistory;
}

const json = (method: string, body?: unknown): RequestInit => body === undefined
  ? { method }
  : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };

export interface ChatReadResult { readMessageId: number | null; unread: boolean }

export type HistoryCursor = { before: number } | { after: number } | null;

export const listToyThreads = (offset: number, signal: AbortSignal) =>
  chatJson<WebPage<ToyThread>>(`/api/chat/toybox/threads?offset=${offset}`, { signal });

const kashkaThreads = "/api/chat/toybox/kashka/threads";
export const kashkaApi = {
  speech: async (id: string, revision: number, signal: AbortSignal) => {
    const response = await chatFetch(`${kashkaThreads}/${id}/speech`, { ...json("POST", { revision }), signal });
    if (!response.ok) throw new ChatApiError("Kashka audio is unavailable.", response.status);
    return response.arrayBuffer();
  },
  history: (id: string, signal: AbortSignal) => chatJson<ToyHistory>(`${kashkaThreads}/${id}`, { signal }),
  send: (input: { threadId?: string; revision: number; text: string; requestId: string }, signal: AbortSignal) =>
    chatJson<ToyHistory>(kashkaThreads, { ...json("POST", input), signal }),
};

export const chatApi = {
  approveDesktop: (challenge: string) => chatJson<{ code: string }>("/api/chat/desktop/approve", json("POST", { challenge })),
  session: (signal?: AbortSignal) => chatJson<ChatSession>("/api/chat/session", { signal }),
  logout: (userId: number) => chatJson<unknown>("/api/chat/session", { method: "DELETE", headers: { "X-Chat-User": String(userId) } }),
  /** 200 with the Telegram profile photo, or 204 when the account has none. */
  avatar: (signal: AbortSignal) => chatFetch("/api/chat/avatar", { signal, cache: "default" }),
  /** `query` searches titles and visible messages across every thread, keeping the same pagination. */
  threads: (offset: number, signal?: AbortSignal, query = "") => {
    const params = new URLSearchParams({ offset: String(offset) });
    if (query.trim()) params.set("q", query.trim().slice(0, MAX_SEARCH_LENGTH));
    return chatJson<WebPage<ChatThread>>(`/api/chat/threads?${params}`, { signal });
  },
  createThread: (title?: string, device?: DeviceTarget) => chatJson<ChatThread>("/api/chat/threads", json("POST", { title: title || undefined, device })),
  clientDownloads: (signal: AbortSignal) => chatJson<{ downloads: string[] }>("/api/chat/client-downloads", { signal }),
  devices: (signal: AbortSignal) => chatJson<{ devices: ClientDevice[] }>("/api/chat/devices", { signal }),
  pairDevice: (signal: AbortSignal) => chatJson<{ code: string; expiresAt: number }>("/api/chat/devices/pair",
    { ...json("POST", { protocol: 2 }), signal }),
  pairCallback: (id: string, payload: string, signal: AbortSignal) => chatJson<{ ok: true }>("/api/chat/devices/callback",
    { ...json("POST", { id, payload }), signal }),
  deviceVersions: (signal: AbortSignal) => chatJson<{ client?: string; codex?: string }>("/api/chat/device-versions", { signal }),
  updateDevice: (id: string, component: "client" | "codex", connectionId: string) =>
    chatJson<{ requested: true }>(`/api/chat/devices/${encodeURIComponent(id)}/update`, json("POST", { component, connectionId })),
  renameDevice: (id: string, name: string, icon: DeviceIcon | null) => chatJson<{ ok: true }>(`/api/chat/devices/${encodeURIComponent(id)}/rename`, json("POST", { name, icon })),
  revokeDevice: (id: string) => chatJson<{ ok: true }>(`/api/chat/devices/${encodeURIComponent(id)}/revoke`, json("POST", {})),
  fullAccess: (id: string, signal: AbortSignal, acknowledged: boolean) =>
    chatJson<{ confirmation: string; expiresAt: number }>(`/api/chat/devices/${encodeURIComponent(id)}/full-access`,
      { ...json("POST", acknowledged ? { acknowledged: true } : {}), signal }),
  transcribe: (audio: Blob, signal: AbortSignal) => chatJson<{ text: string }>("/api/chat/transcribe", { method: "POST", body: audio, signal }),
  history: (threadId: string, cursor: HistoryCursor, signal: AbortSignal) => {
    const query = cursor === null ? "" : "before" in cursor ? `?before=${cursor.before}` : `?after=${cursor.after}`;
    return historyJson(`/api/chat/threads/${threadId}/messages${query}`, signal);
  },
  send: async (threadId: string, input: Reply & { text: string; requestId: string; files: File[] }) => {
    const url = `/api/chat/threads/${threadId}/messages`;
    if (!input.files.length) return chatJson<ChatSendResult>(url, json("POST", { text: input.text, requestId: input.requestId, browserMessageId: input.browserMessageId, questionId: input.questionId, questionAnswers: input.questionAnswers }));
    // The first draft can be sent before history loads. Positively identify
    // the destination before constructing multipart data, even on a retry.
    const session = requestSession;
    const transfer = `/api/chat/threads/${threadId}/device-files`;
    const known = session.kind === "bound" ? session.history.get(url)?.body.thread : undefined;
    const computer = known ? Boolean(known.device) : (await chatJson<{ computer: boolean }>(transfer)).computer;
    const checkSession = () => {
      if (session !== requestSession) throw new DOMException("Session ended", "AbortError");
    };
    checkSession();
    if (computer === true) {
      const deviceUploads: string[] = [];
      for (const file of input.files) {
        checkSession();
        const previous = previousUploads.get(file);
        const resume = previous?.session === session && previous.threadId === threadId && previous.requestId === input.requestId
          && !deviceUploads.includes(previous.ticket) ? previous.ticket : undefined;
        const ticket = await chatJson<{ key: string; session: string; ready?: false } | { session: string; ready: true }>(transfer,
          json("POST", { name: file.name, size: file.size, type: file.type, resume }));
        checkSession();
        if (!ticket.ready) await uploadComputerFile(file, ticket, options => {
          checkSession();
          return chatFetch(transfer, options);
        });
        previousUploads.set(file, { session, threadId, requestId: input.requestId, ticket: ticket.session });
        deviceUploads.push(ticket.session);
      }
      checkSession();
      return chatJson<ChatSendResult>(url, json("POST", { text: input.text, requestId: input.requestId, deviceUploads }));
    }
    if (computer !== false) throw new Error("Cannot verify the file destination.");
    const form = new FormData();
    form.set("text", input.text);
    form.set("requestId", input.requestId);
    for (const file of input.files) form.append("files", file, file.name);
    return chatJson<ChatSendResult>(url, { method: "POST", body: form });
  },
  stop: (threadId: string) => chatJson<unknown>(`/api/chat/threads/${threadId}/stop`, json("POST", {})),
  fork: (threadId: string, messageId?: number) => chatJson<ChatThread>(`/api/chat/threads/${threadId}/fork`, json("POST", messageId === undefined ? {} : { messageId })),
  compact: (threadId: string) => chatJson<{ messageId: number }>(`/api/chat/threads/${threadId}/compact`, json("POST", {})),
  /** The server keeps the cursor monotonic, so a late or repeated acknowledgement never marks newer messages read. */
  markRead: (threadId: string, messageId: number, signal?: AbortSignal) =>
    chatJson<ChatReadResult>(`/api/chat/threads/${threadId}/read`, { ...json("POST", { messageId }), signal }),
  settings: (signal?: AbortSignal) => chatJson<ChatSettings>("/api/chat/settings", { signal }),
  updateSettings: (patch: ChatSettingsPatch) => chatJson<ChatSettings>("/api/chat/settings", json("PATCH", patch)),
  memories: (offset: number, signal: AbortSignal) => chatJson<WebMemories>(`/api/chat/memories?offset=${offset}`, { signal }),
  deleteMemory: async (memoryId: number) => { await chatJson<{ deleted: true }>(`/api/chat/memories/${memoryId}`, json("DELETE")); },
  fileUrl: (threadId: string, fileId: string) => `/api/chat/threads/${threadId}/files/${fileId}`,
  schedules: (signal?: AbortSignal) => chatJson<{ items: ChatSchedule[] }>("/api/chat/schedules", { signal }),
  createSchedule: (input: ChatScheduleInput) => chatJson<ChatSchedule>("/api/chat/schedules", json("POST", input)),
  updateSchedule: (scheduleId: string, patch: ChatSchedulePatch) => chatJson<ChatSchedule>(`/api/chat/schedules/${encodeURIComponent(scheduleId)}`, json("PATCH", patch)),
  deleteSchedule: async (scheduleId: string) => { await chatJson<{ deleted: true }>(`/api/chat/schedules/${encodeURIComponent(scheduleId)}`, json("DELETE")); },
};

export type { ChatSchedulePatch } from "../../chat-types.js";

export const MAX_SEARCH_LENGTH = 200;

/** Server and status messages in the interface language; network failures read as the caller's fallback. */
/**
 * Passkey calls for `userId` only. They name that account rather than whichever one the page is bound
 * to when they run, so a claim or ceremony begun before an account switch cannot reach the next account.
 */
export function chatPasskeyApi(userId: number): PasskeyApi {
  const as = (init: RequestInit = {}): RequestInit => ({ ...init, headers: { ...init.headers as Record<string, string> | undefined, "X-Chat-User": String(userId) } });
  const item = (id: string) => `/api/chat/passkeys/${encodeURIComponent(id)}`;
  return {
    list: signal => chatJson<ChatPasskeys>("/api/chat/passkeys", as({ signal })),
    options: () => chatJson<Record<string, unknown>>("/api/chat/passkeys/options", as(json("POST", {}))),
    save: credential => chatJson<ChatPasskeys>("/api/chat/passkeys", as(json("POST", { credential }))),
    rename: (id, name) => chatJson<ChatPasskeys>(item(id), as(json("PATCH", { name }))),
    remove: id => chatJson<ChatPasskeys>(item(id), as(json("DELETE"))),
    claimOffer: () => chatJson<ChatPasskeyPrompt>("/api/chat/passkey-prompt", as(json("POST"))),
  };
}

export function describeError(error: unknown, fallback: string, language: UiLanguage): string {
  return error instanceof ChatApiError ? localizeServerError(error.message, language, error.status) : fallback;
}
export const isAbort = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

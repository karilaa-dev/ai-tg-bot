import { z } from "zod";
import type { ComputerChoice } from "./devices.js";
import { ChatSendSchema, type ChatSendInput } from "../../chat-types.js";

/** `requestId` is kept while the content is unchanged so a retried send cannot post twice. */
export type Reply = Pick<ChatSendInput, "questionId" | "questionAnswers" | "browserMessageId">;
export interface Draft extends Reply { text: string; files: File[]; requestId: string | null }
export type DraftKey = string;
export type PendingSend = Reply & { requestId: string; text: string } & (
  | { status: "sending"; files: File[] }
  | { status: "sent"; messageId: number; fileNames: string[]; sentAt: number }
  | { status: "failed"; files: File[]; error: unknown }
);

export const emptyDraft: Draft = { text: "", files: [], requestId: null };
const noPendingSends: readonly PendingSend[] = [];
const storagePrefix = "chat-draft:";
const TextSend = ChatSendSchema.refine(input => input.text.length > 0);
const PendingText = z.array(z.unknown());
// Persist the destination and text as one value. No grant, live capability,
// connection ID or default folder belongs in a restored draft.
const ComputerDraft = z.object({
  text: z.string(), deviceId: z.uuid(), name: z.string(), platform: z.enum(["linux", "windows", "macos"]),
  mode: z.enum(["auto", "full"]), folder: z.string().optional(),
});

export function clearStoredDrafts(keepPrefix?: string) {
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(storagePrefix) && (keepPrefix === undefined || !key.startsWith(keepPrefix))) sessionStorage.removeItem(key);
    }
  } catch { /* Storage can be disabled. */ }
}

export function newRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // randomUUID needs a secure context; LAN deployments may serve plain HTTP.
  return [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export const isEmptyDraft = (draft: Draft) => !draft.text.trim() && !draft.files.length;

/** The server trims text before sending. Only a different answer invalidates the structured choices. */
export function editDraft(draft: Draft, change: { text: string } | { files: File[] }): Draft {
  if ("files" in change) {
    const { files } = change;
    if (files.length === draft.files.length && files.every((file, i) => file === draft.files[i])) return draft;
    return { ...draft, files, requestId: null };
  }
  const { text } = change;
  if (text.trim() === draft.text.trim()) return { ...draft, text };
  return { text, files: draft.files, requestId: null, questionId: text.trim() ? draft.questionId : undefined };
}

/** Each verified login owns a revocable store, including callbacks still in flight. */
export class DraftStore {
  readonly id = newRequestId();
  private drafts = new Map<DraftKey, Draft>();
  private starts = new Map<string, Draft>();
  private sends = new Map<DraftKey, readonly PendingSend[]>();
  private listeners = new Set<() => void>();
  private closed = false;
  private prefix: string;
  readonly restoredComputer?: ComputerChoice;

  constructor(readonly userId: number) {
    this.prefix = `${storagePrefix}${userId}:`;
    clearStoredDrafts(this.prefix);
    try {
      const saved = ComputerDraft.safeParse(JSON.parse(sessionStorage.getItem(this.prefix + "computer:new") ?? "null"));
      if (saved.success) {
        const { text, deviceId, name, platform, mode, folder } = saved.data;
        this.drafts.set("new", { ...emptyDraft, text });
        this.restoredComputer = {
          device: { id: deviceId, name, platform, defaultFolder: "", online: false, autoEnabled: false, fullEnabled: false },
          target: { deviceId, mode, folder },
        };
      }
    } catch { /* No usable draft in this tab. */ }
  }

  get active() { return !this.closed; }

  read(key: DraftKey): Draft {
    if (this.closed) return emptyDraft;
    const saved = this.drafts.get(key);
    if (saved) return saved;
    let text = "";
    try {
      text = sessionStorage.getItem(this.prefix + key) ?? "";
      const retry = TextSend.safeParse(JSON.parse(sessionStorage.getItem(this.prefix + "retry:" + key) ?? "null"));
      if (retry.success && retry.data.text === text) return { ...emptyDraft, ...retry.data };
    } catch { /* Storage can be disabled or contain invalid data. */ }
    return { ...emptyDraft, text };
  }

  write(key: DraftKey, draft: Draft, computer?: ComputerChoice) {
    if (this.closed) return;
    if (isEmptyDraft(draft)) this.drafts.delete(key); else this.drafts.set(key, draft);
    try {
      if (key === "new") {
        const storageKey = this.prefix + "computer:new";
        if (computer && draft.text) {
          sessionStorage.removeItem(this.prefix + key);
          sessionStorage.removeItem(this.prefix + "retry:" + key);
          const { deviceId, mode, folder } = computer.target;
          const { name, platform } = computer.device;
          sessionStorage.setItem(storageKey, JSON.stringify({ text: draft.text, deviceId, name, platform, mode, folder }));
          return;
        }
        sessionStorage.removeItem(storageKey);
      }
      if (draft.text) sessionStorage.setItem(this.prefix + key, draft.text); else sessionStorage.removeItem(this.prefix + key);
      const retryKey = this.prefix + "retry:" + key;
      if (draft.text && draft.requestId && !draft.files.length) {
        sessionStorage.setItem(retryKey, JSON.stringify(TextSend.parse(draft)));
      } else sessionStorage.removeItem(retryKey);
    } catch { /* Keep the draft in memory only. */ }
  }

  pending(key: DraftKey): readonly PendingSend[] {
    if (this.closed) return noPendingSends;
    const loaded = this.sends.get(key);
    if (loaded) return loaded;
    let restored = noPendingSends;
    try {
      const entries = PendingText.safeParse(JSON.parse(sessionStorage.getItem(this.prefix + "pending:" + key) ?? "[]"));
      if (entries.success && entries.data.length) {
        restored = entries.data.flatMap(item => {
          const parsed = TextSend.safeParse(item);
          return parsed.success ? [{ ...parsed.data, status: "failed", files: [], error: null }] : [];
        });
      }
    } catch { /* Storage can be disabled or contain invalid data. */ }
    this.sends.set(key, restored);
    return restored;
  }

  private updatePending(key: DraftKey, update: (current: readonly PendingSend[]) => readonly PendingSend[]) {
    if (this.closed) return;
    const current = this.pending(key);
    const next = update(current);
    if (next === current) return;
    this.sends.set(key, next.length ? next : noPendingSends);
    try {
      const storageKey = this.prefix + "pending:" + key;
      const textSends = next.flatMap(item => {
        if (item.status === "sent" || item.files.length) return [];
        const parsed = TextSend.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      });
      if (textSends.length) sessionStorage.setItem(storageKey, JSON.stringify(textSends));
      else sessionStorage.removeItem(storageKey);
    } catch { /* Keep unresolved sends in memory while this page is open. */ }
    for (const listener of this.listeners) listener();
  }

  /** Store a text-only FIFO using the same account and tab isolation as pending chat sends. */
  writeTextQueue(key: DraftKey, items: readonly { requestId: string; text: string }[]) {
    this.updatePending(key, () => items.map(({ requestId, text }) => ({ requestId, text, status: "sending", files: [] })));
  }

  beginSend(key: DraftKey, item: Extract<PendingSend, { status: "sending" }>): boolean {
    if (this.closed) return false;
    const same = (entry: PendingSend) => entry.requestId === item.requestId
      || (item.browserMessageId !== undefined && entry.browserMessageId === item.browserMessageId)
      || (item.questionId !== undefined && entry.questionId === item.questionId);
    if (this.pending(key).some(entry => same(entry) && entry.status !== "failed")) return false;
    this.updatePending(key, list => [...list.filter(entry => !same(entry)), item]);
    return true;
  }

  failSend(key: DraftKey, requestId: string, error: unknown) {
    this.updatePending(key, list => list.map(entry => entry.requestId === requestId && entry.status === "sending"
      ? { ...entry, status: "failed", error } : entry));
  }

  removeFailedSend(key: DraftKey, requestId: string): boolean {
    if (!this.pending(key).some(entry => entry.requestId === requestId && entry.status === "failed")) return false;
    this.updatePending(key, list => list.filter(entry => entry.requestId !== requestId));
    return true;
  }

  reconcileSends(key: DraftKey, messageIds: ReadonlySet<number>) {
    const received = (entry: PendingSend) => entry.status === "sent" && messageIds.has(entry.messageId);
    this.updatePending(key, list => list.some(received) ? list.filter(entry => !received(entry)) : list);
  }

  confirmSend(key: DraftKey, requestId: string, messageId: number) {
    this.updatePending(key, list => list.map(entry => entry.requestId === requestId && entry.status !== "sent"
      ? { requestId, questionId: entry.questionId, browserMessageId: entry.browserMessageId, text: entry.text, status: "sent", messageId, fileNames: entry.files.map(file => file.name), sentAt: Date.now() } : entry));
  }

  subscribe = (listener: () => void): (() => void) => {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  queueStart(threadId: string, draft: Draft) {
    if (this.closed) return;
    if (!draft.files.length && draft.text.trim()) {
      const requestId = draft.requestId ?? newRequestId();
      this.updatePending(threadId, list => [...list, { requestId, text: draft.text.trim(), files: [], status: "failed", error: null }]);
      draft = { ...draft, requestId };
    }
    this.starts.set(threadId, draft);
  }
  takeStart(threadId: string): Draft | undefined {
    const draft = this.starts.get(threadId);
    this.starts.delete(threadId);
    return draft;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.drafts.clear();
    this.starts.clear();
    this.sends.clear();
    for (const listener of this.listeners) listener();
    this.listeners.clear();
    clearStoredDrafts();
  }
}

import { z } from "zod";
import { deviceErrors } from "../../devices/errors.js";
import type { WebAttachment } from "../types.js";
import { apiFetch } from "./api.js";

export type LoadedAttachment =
  | { status: "loading" }
  | { status: "ready"; url: string; mime: string; text?: string; textTruncated?: boolean; verify?: () => Promise<boolean>; save?: (name: string) => void }
  | { status: "error"; error?: string; needsSandbox?: false }
  | { status: "error"; needsSandbox: true; error?: never };
type AttachmentMode = "auto" | "download";
export type AttachmentAction = "open" | "save" | "sandbox";
type RequestPolicy = "auto" | "download" | "sandbox";
type AttachmentRequest =
  | { phase: "idle" | "queued"; policy: RequestPolicy }
  | { phase: "fetching"; policy: RequestPolicy; upgrade: Exclude<RequestPolicy, "auto"> | null };

type Listener = (state: LoadedAttachment) => void;

/** A shared cache belongs to one verified session, never to a global file ID. */
export interface AttachmentSource {
  url: (threadId: string, fileId: string, toolImage?: "thumbnail" | "full") => string;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  cache?: AttachmentCache;
}
export const adminAttachmentSource: AttachmentSource = {
  url: (threadId, id, image) => image ? `/api/threads/${threadId}/tool-images/${id}/${image}` : `/api/threads/${threadId}/files/${id}`,
  fetch: apiFetch,
};
const FileError = z.object({ error: z.string().optional(), code: z.string().optional() });
interface CacheEntry {
  key: string;
  url: string;
  source: AttachmentSource;
  state?: LoadedAttachment;
  request: AttachmentRequest;
  bytes: number;
  retiredUrls: string[];
  listeners: Set<Listener>;
  controller: AbortController;
  touched: number;
  check?: ReturnType<typeof setInterval>;
}

/** One queue per session. Idle blobs have a byte budget; mounted views pin their URLs until released. */
export class AttachmentCache {
  private entries = new Map<string, CacheEntry>();
  private queue: (() => Promise<void>)[] = [];
  private active = 0;
  private closed = false;
  private clock = 0;
  private readonly maxBytes: number;
  private readonly maxConcurrent: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;

  constructor({ maxBytes = 32 * 1024 * 1024, maxConcurrent = 1, maxRetries = 2, retryDelayMs = 500 }: {
    maxBytes?: number; maxConcurrent?: number; maxRetries?: number; retryDelayMs?: number;
  } = {}) {
    this.maxBytes = maxBytes;
    this.maxConcurrent = maxConcurrent;
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
  }

  subscribe(source: AttachmentSource, threadId: string, fileId: string, listener: Listener, toolImage?: "thumbnail" | "full"): { load: (policy: RequestPolicy, retry: boolean) => void; release: () => void } {
    const url = source.url(threadId, fileId, toolImage);
    const key = JSON.stringify([threadId, fileId, url]);
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { key, url, source, request: { phase: "idle", policy: "auto" }, bytes: 0, retiredUrls: [], listeners: new Set(), controller: new AbortController(), touched: ++this.clock };
      if (!this.closed) this.entries.set(key, entry);
    }
    const item = entry;
    item.listeners.add(listener);
    item.touched = ++this.clock;
    if (item.state && !this.closed) listener(item.state);
    return {
      load: (policy, retry) => {
        const request = item.request;
        if (this.closed || item.controller.signal.aborted || policy === "auto" && request.policy !== "auto") return;
        if (request.phase !== "idle") {
          if (policy !== "auto" && (request.policy === "auto" || policy === "sandbox" && request.policy === "download")) {
            request.policy = policy;
            if (request.phase === "fetching") request.upgrade = policy;
          }
          return;
        }
        if (!retry && item.state) return;
        this.enqueue(item, policy);
      },
      release: () => {
        item.listeners.delete(listener);
        item.touched = ++this.clock;
        if (!item.listeners.size) {
          for (const url of item.retiredUrls) URL.revokeObjectURL(url);
          item.retiredUrls = [];
          if (item.state?.status !== "ready" || item.state.verify) this.remove(item);
        }
        this.evict();
      },
    };
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    for (const entry of this.entries.values()) {
      this.remove(entry);
      for (const listener of entry.listeners) listener({ status: "error" });
      entry.listeners.clear();
    }
  }

  private remove(entry: CacheEntry) {
    clearInterval(entry.check);
    entry.controller.abort();
    if (entry.state?.status === "ready") URL.revokeObjectURL(entry.state.url);
    for (const url of entry.retiredUrls) URL.revokeObjectURL(url);
    entry.retiredUrls = [];
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
  }

  private evict() {
    const idle = [...this.entries.values()].filter(entry => !entry.listeners.size).sort((a, b) => a.touched - b.touched);
    let bytes = idle.reduce((total, entry) => total + entry.bytes, 0);
    for (const entry of idle) {
      if (bytes <= this.maxBytes) break;
      bytes -= entry.bytes;
      this.remove(entry);
    }
  }

  private set(entry: CacheEntry, state: LoadedAttachment) {
    if (this.closed || entry.controller.signal.aborted) return;
    clearInterval(entry.check);
    if (entry.state?.status === "ready") {
      if (entry.state.verify) URL.revokeObjectURL(entry.state.url);
      else entry.retiredUrls.push(entry.state.url);
    }
    if (state.status === "ready" && state.verify) {
      entry.check = setInterval(() => {
        if (typeof document === "undefined" || !document.hidden) void state.verify?.();
      }, 30_000);
    }
    entry.state = state;
    for (const listener of entry.listeners) listener(state);
  }

  // Never carry computer blobs between views. While a view remains open,
  // recheck the file periodically and before opening its preview.
  private async verify(entry: CacheEntry, url: string) {
    const signal = entry.controller.signal;
    const current = () => !signal.aborted && entry.state?.status === "ready" && entry.state.url === url;
    if (!current()) return false;
    let error = "Could not load this file.";
    try {
      const response = await entry.source.fetch(entry.url, { method: "HEAD", cache: "no-store", signal });
      if (response.ok && response.headers.has("X-Karilaa-Computer")) return current();
      if (response.status === 409) error = deviceErrors.fileOffline.en;
      if (response.status === 404) error = deviceErrors.fileMissing.en;
    } catch { /* A failed check must never expose an earlier cached preview. */ }
    if (current()) this.set(entry, { status: "error", error });
    return false;
  }

  private enqueue(entry: CacheEntry, policy: RequestPolicy) {
    entry.request = { phase: "queued", policy };
    this.set(entry, { status: "loading" });
    this.queue.push(async () => {
      const request: Extract<AttachmentRequest, { phase: "fetching" }> = { phase: "fetching", policy: entry.request.policy, upgrade: null };
      entry.request = request;
      const result = await this.fetch(entry, request.policy);
      if (!result) return;
      if (this.closed || entry.controller.signal.aborted) {
        if (result.status === "ready") URL.revokeObjectURL(result.url);
        return;
      }
      entry.request = { phase: "idle", policy: request.policy };
      // A pending explicit request may recover an automatic failure; ready bytes already satisfy every view.
      if (result.status === "error" && request.upgrade) this.enqueue(entry, request.upgrade);
      else this.set(entry, result);
    });
    this.pump();
  }

  private async fetch(entry: CacheEntry, policy: RequestPolicy): Promise<LoadedAttachment | undefined> {
    const allowSandbox = policy === "sandbox";
    const signal = entry.controller.signal;
    if (signal.aborted) return;
    try {
      for (let attempt = 0; ; attempt++) {
        const response = await entry.source.fetch(`${entry.url}?mode=${policy === "auto" ? "auto" : "download"}${allowSandbox ? "&sandbox=start" : ""}`, {
          signal, cache: allowSandbox ? "no-store" : "default",
          ...(allowSandbox ? { method: "POST", headers: { "X-Conversation-Sandbox-Consent": "start" } } : {}),
        });
        if (signal.aborted) return;
        if (!response.ok) {
          if (!allowSandbox && entry.request.phase === "fetching" && !entry.request.upgrade && (response.status === 429 || response.status === 503) && attempt < this.maxRetries) {
            const retryAfter = response.headers.get("Retry-After");
            const seconds = retryAfter === null ? NaN : Number(retryAfter);
            const requestedDelay = Number.isFinite(seconds) ? seconds * 1000 : retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
            const delay = Number.isFinite(requestedDelay) ? Math.max(0, requestedDelay) : this.retryDelayMs * 2 ** attempt;
            // A long server backoff belongs to an explicit retry, not a timer that keeps a view alive indefinitely.
            if (delay <= 30_000) {
              await response.body?.cancel();
              await this.wait(delay, signal);
              if (signal.aborted) return;
              continue;
            }
          }
          const parsed = FileError.safeParse(await response.json().catch(() => null));
          const body = parsed.success ? parsed.data : null;
          return response.status === 409 && body?.code === "sandbox_consent_required"
            ? { status: "error", needsSandbox: true }
            : { status: "error", error: body?.error ?? "Could not load this file." };
        }
        const blob = await response.blob();
        const mime = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
        const textTruncated = mime === "text/plain" && blob.size > 64 * 1024;
        // A byte limit can split a UTF-8 character. Leave the partial character out of the preview.
        const text = mime === "text/plain" ? new TextDecoder().decode(await blob.slice(0, 64 * 1024).arrayBuffer(), { stream: textTruncated }) : undefined;
        if (signal.aborted) return;
        entry.bytes = blob.size;
        const url = URL.createObjectURL(blob);
        const verify = response.headers.has("X-Karilaa-Computer") ? () => this.verify(entry, url) : undefined;
        return { status: "ready", url, mime, text, verify, ...(textTruncated && { textTruncated }) };
      }
    } catch (error) {
      if (!signal.aborted) return { status: "error", error: error instanceof Error ? error.message : "Could not load this file." };
    }
  }

  private wait(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
      const timer = setTimeout(finish, ms);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    });
  }

  private pump() {
    while (!this.closed && this.active < this.maxConcurrent && this.queue.length) {
      const job = this.queue.shift();
      if (!job) break;
      this.active++;
      void job().finally(() => { this.active--; this.pump(); });
    }
  }
}

/** A view subscribes to shared bytes; closing it releases its pins without discarding the session cache. */
export class AttachmentLoader {
  private states = new Map<string, LoadedAttachment>();
  private subscriptions = new Map<string, ReturnType<AttachmentCache["subscribe"]>>();
  private pendingSaves = new Map<string, string>();
  readonly cache: AttachmentCache;
  private closed = false;
  constructor(private threadId: string, private changed: (states: Map<string, LoadedAttachment>) => void, private source: AttachmentSource = adminAttachmentSource) {
    this.cache = source.cache ?? new AttachmentCache();
  }

  observe(file: Pick<WebAttachment, "id">) {
    if (this.closed) return;
    const previous = this.subscriptions.get(file.id);
    if (previous) return previous;
    const subscription = this.cache.subscribe(this.source, this.threadId, file.id, state => {
      if (this.closed) return;
      // Only an explicit fresh download can satisfy Save on a mutable PC file.
      this.states.set(file.id, state.status === "ready" && state.verify
        ? { ...state, save: name => this.save({ id: file.id, name }) } : state);
      if (state.status === "ready") {
        const name = this.pendingSaves.get(file.id);
        this.pendingSaves.delete(file.id);
        if (name !== undefined) saveFile(state.url, name);
      } else if (state.status === "error" && !state.needsSandbox) {
        this.pendingSaves.delete(file.id);
      }
      this.changed(new Map(this.states));
    });
    this.subscriptions.set(file.id, subscription);
    return subscription;
  }

  load(file: WebAttachment, mode: AttachmentMode, retry = false, allowSandbox = false) {
    this.observe(file)?.load(allowSandbox ? "sandbox" : mode, retry);
  }

  /** A gallery slide can unmount while its file is loading or awaiting sandbox consent. */
  save(file: Pick<WebAttachment, "id" | "name">) {
    const subscription = this.observe(file);
    if (!subscription) return;
    const state = this.states.get(file.id);
    if (state?.status === "ready" && !state.verify) return saveFile(state.url, file.name);
    this.pendingSaves.set(file.id, file.name);
    subscription.load("download", true);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    for (const subscription of this.subscriptions.values()) subscription.release();
    this.subscriptions.clear();
    this.pendingSaves.clear();
    this.states.clear();
    if (!this.source.cache) this.cache.dispose();
  }
}

export function downloadFromComputer(save?: (name: string) => void) {
  if (!save) return;
  return (event: { preventDefault(): void; currentTarget: HTMLAnchorElement }) => {
    event.preventDefault();
    save(event.currentTarget.download);
  };
}

function saveFile(url: string, name: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}

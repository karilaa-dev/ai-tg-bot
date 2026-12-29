import path from "node:path";
import { z } from "zod";
import { nativePath } from "../../devices/workspace.js";
import type { Repos } from "../../db/repos/index.js";
import type { FileRow } from "../../db/types.js";
import { threadChainScope } from "../../memory/retrieval.js";
import { arrayField, asRecord, numberField, rawStringField as stringField, stringArrayField } from "../../util/records.js";
import { type ToolBuildInput } from "./types.js";

export function toToolError(
  input: ToolBuildInput,
  name: string,
  err: unknown,
  logFields: Record<string, unknown> = {},
): { error: string } {
  input.logger?.warn(`tool ${name} failed`, { ...logFields, err: String(err) });
  return { error: String(err) };
}

export async function getScopedFile(input: ToolBuildInput, fileId: string): Promise<FileRow | undefined> {
  const scope = await (input.currentScope?.() ?? threadChainScope(input.repos, input.thread, input.maxMessageId));
  const isCurrentTurnAttachment = input.outgoingFiles?.ready.some((attachment) => attachment.fileId === fileId) ?? false;
  if (!scope.fileIds.includes(fileId) && !isCurrentTurnAttachment) return undefined;
  return input.repos.files.get(fileId, scope.messageScopes);
}

// Device file transfers always use virtual slash-separated paths underneath
// the selected folder, even for Full access. Accept a native path from a tool
// result too (e.g. a file just restored by materialize_chat_files).
export function workspacePath(input: ToolBuildInput) {
  const device = input.device;
  if (!device) return z.string().regex(/^\//, "path must be an absolute workspace path");
  const paths = nativePath(device.platform);
  return z.string().min(1).max(4096).describe("Use /filename relative to the selected folder, or an absolute path inside it.").transform((value, ctx) => {
    const relative = paths.isAbsolute(value) ? paths.relative(device.folder, value) : undefined;
    const within = relative && !paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + paths.sep);
    const virtual = within ? "/" + relative.split(paths.sep).join("/") : value;
    if (virtual.startsWith("/") && !/[\\:\x00-\x1f]/u.test(virtual) && !value.split(/[\\/]/u).includes("..")
      && virtual.slice(1).split("/").every(part => part && part !== "." && part !== "..")) return virtual;
    ctx.addIssue({ code: "custom", message: "Use /filename inside the selected folder." });
    return z.NEVER;
  });
}

export function normalizeBashCwd(value: string): string {
  const normalized = path.posix.normalize(value);
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}

export function webExtractModelHint(input: unknown, output: Record<string, unknown>): string | undefined {
  const urls = stringArrayField(asRecord(input), "urls");
  const rawUrls = urls.filter(isRawDataUrl);
  if (!rawUrls.length) return undefined;
  const results = arrayField(output, "results") ?? [];
  const failedResults = arrayField(output, "failed_results") ?? arrayField(output, "failedResults") ?? [];
  const hasReadableContent = results.some((item) => {
    const content = stringField(asRecord(item), "content");
    return content !== undefined && content.trim().length > 0;
  });
  const hasRawFailure = failedResults.some((item) => isRawDataUrl(stringField(asRecord(item), "url") ?? ""));
  if (!hasReadableContent || hasRawFailure || output.error) {
    return `Use bash with curl -fsSL for this URL: ${rawUrls[0]}`;
  }
  return undefined;
}

function isRawDataUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  const params = Array.from(url.searchParams.keys());
  if (host.startsWith("api.") || host.includes(".api.")) return true;
  if (path.includes("/api/") || /^\/v\d+(\/|$)/.test(path)) return true;
  if (/\.(json|csv|tsv|xml|toml|yaml|yml|ndjson|txt)$/i.test(path)) return true;
  if (url.search.length > 0 && params.length >= 2) return true;
  return false;
}

export async function enrichThreadHits(
  repos: Repos,
  fileIds: string[],
  hits: Array<{ kind: "message" | "chunk"; ref_id: number; snippet: string; score: number }>,
): Promise<unknown[]> {
  const messageIds = hits.filter(hit => hit.kind === "message").map(hit => hit.ref_id);
  const chunkIds = hits.filter(hit => hit.kind === "chunk").map(hit => hit.ref_id);
  const [messages, chunks] = await Promise.all([
    repos.messages.searchMetadata(messageIds),
    repos.files.chunkMetadata(chunkIds, fileIds),
  ]);
  const messagesById = new Map(messages.map(message => [message.id, message]));
  const chunksById = new Map(chunks.map(chunk => [chunk.id, chunk]));
  return hits.map(hit => {
    if (hit.kind === "message") {
      const message = messagesById.get(hit.ref_id);
      if (!message) return undefined;
      return {
        kind: "message",
        message_id: message.id,
        role: message.role,
        date_iso: new Date(message.created_at).toISOString(),
        snippet: hit.snippet,
        score: hit.score,
      };
    }
    const chunk = chunksById.get(hit.ref_id);
    if (!chunk) return undefined;
    return {
      kind: "chunk",
      file_id: chunk.file_id,
      chunk_id: chunk.id,
      chunk_index: chunk.idx,
      heading_path: chunk.heading_path,
      snippet: hit.snippet,
      score: hit.score,
    };
  }).filter(item => item !== undefined);
}

export function normalizeTavilyExtractResponse(value: unknown, maxCharsPerUrl: number): {
  results: Array<Record<string, unknown>>;
  failed_results: Array<Record<string, unknown>>;
  response_time?: number;
  request_id?: string;
} {
  const record = asRecord(value);
  const rawResults = arrayField(record, "results") ?? [];
  const rawFailed = arrayField(record, "failedResults") ?? arrayField(record, "failed_results") ?? [];
  return {
    results: rawResults.map((item) => normalizeTavilyExtractResult(item, maxCharsPerUrl)).filter(Boolean) as Array<Record<string, unknown>>,
    failed_results: rawFailed.map(normalizeTavilyExtractFailedResult).filter(Boolean) as Array<Record<string, unknown>>,
    response_time: numberField(record, "responseTime") ?? numberField(record, "response_time"),
    request_id: stringField(record, "requestId") ?? stringField(record, "request_id"),
  };
}

function normalizeTavilyExtractResult(value: unknown, maxCharsPerUrl: number): Record<string, unknown> | undefined {
  const record = asRecord(value);
  const url = stringField(record, "url");
  if (!url) return undefined;
  const rawContent = stringField(record, "rawContent") ?? stringField(record, "raw_content") ?? "";
  const result: Record<string, unknown> = {
    url,
    content: rawContent.slice(0, maxCharsPerUrl),
    truncated: rawContent.length > maxCharsPerUrl,
    chars: rawContent.length,
  };
  const images = stringArrayField(record, "images");
  if (images.length) result.images = images;
  const favicon = stringField(record, "favicon");
  if (favicon) result.favicon = favicon;
  return result;
}

function normalizeTavilyExtractFailedResult(value: unknown): Record<string, unknown> | undefined {
  const record = asRecord(value);
  const url = stringField(record, "url");
  if (!url) return undefined;
  return {
    url,
    error: stringField(record, "error") ?? "extraction failed",
  };
}

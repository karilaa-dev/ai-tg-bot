import type { TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateTokens, type ContextEditEntryDraft, type InlineExtension, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { OFFICE_REVIEW_BATCH_PAGES, type OfficeValidation } from "../office/validation.js";
import { limitToolOutput, PROTECTED_TOOLS } from "./toolOutput.js";
import { toolResultFailed } from "./toolOutcome.js";
import { arrayField, asRecord, numberField, stringField } from "../util/records.js";

const KEEP_RECENT_RESULTS = 6;
const MAX_DEFERRED_TOKENS = 24_000;
const LARGE_RESULT_CHARS = 6000;
const PRUNED_PREFIX = "[Earlier tool result shortened.";
const PREVIEW_TOOL = "render_office_preview";

type OfficeReviews = Pick<OfficeValidation, "pagesPassed">;

type ToolContextChange = {
  tool: string;
  newResults: number;
  earlierResults: number;
  beforeEstimatedTokens: number;
  afterEstimatedTokens: number;
  omittedImages: number;
};

export function createContextPruningExtension(
  office: OfficeReviews, compactionThreshold: () => number, report?: (changes: ToolContextChange[]) => void,
): InlineExtension {
  return {
    name: "context-pruning",
    factory: (pi) => {
      pi.on("turn_end", (event) => {
        if (event.outcome !== "completed") return;
        const tokens = event.message.role === "assistant" ? event.message.usage.totalTokens : 0;
        const edits = pruneOldToolResults(event.context.contextEntries, {
          currentIds: event.toolResultEntryIds, remainingTokens: compactionThreshold() - tokens, office, report,
        });
        return edits.length ? { entries: [...event.entries, ...edits] } : undefined;
      });
    },
  };
}

function previewPages(message: ToolResultMessage, images: number) {
  if (message.toolName !== PREVIEW_TOOL || !images) return;
  const details = asRecord(message.details);
  const hash = stringField(details, "source_sha256");
  const pages = arrayField(details, "images")?.map(image => numberField(asRecord(image), "page"));
  if (!hash || pages?.length !== images || !pages.every((n): n is number => n !== undefined && n > 0)) return;
  return { hash, pages, path: stringField(details, "path") };
}

// Edit only model context. Raw tool messages, metadata, usage and branch history stay intact.
export function pruneOldToolResults(entries: ProjectedSessionEntry[], options: {
  currentIds?: readonly string[];
  remainingTokens?: number;
  office?: OfficeReviews;
  report?: (changes: ToolContextChange[]) => void;
} = {}): ContextEditEntryDraft[] {
  const results = entries.flatMap((entry) => entry.messages.flatMap((message) =>
    message.role === "toolResult" ? [{ entryId: entry.sourceEntry.id, message }] : []));
  const fresh = new Set(options.currentIds);
  const freshResults = results.filter(result => fresh.has(result.entryId));
  const changes = limitToolOutput(freshResults);
  const current = freshResults.map(({ entryId, message }) => ({ ...message, content: changes.get(entryId) ?? message.content }));
  const finished = !fresh.size || current.some(message => message.toolName === "finish_response" && asRecord(message.details)?.completed === true);
  const pressure = current.reduce((n, message) => n + estimateTokens(message), 0) > (options.remainingTokens ?? Infinity);
  const candidates = results.flatMap(({ entryId, message }, index) => {
    // One response can both submit a review and request more pages. Always
    // show every new result at least once, even in a large parallel batch.
    const old = index < results.length - KEEP_RECENT_RESULTS;
    if (fresh.has(entryId) || (!old && message.toolName !== PREVIEW_TOOL)) return [];
    if (PROTECTED_TOOLS.has(message.toolName) || message.isError || toolResultFailed(message.details)) return [];
    if (message.nestedCalls && (!message.nestedCalls.complete || message.nestedCalls.calls.some((call) => call.status !== "ok"))) return [];
    const failedSources = asRecord(message.details)?.failed_results;
    if (Array.isArray(failedSources) && failedSources.length) return [];
    const text = message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n");
    if (text.startsWith(PRUNED_PREFIX)) return [];
    const images = message.content.filter((part) => part.type === "image").length;
    if (!images && text.length <= LARGE_RESULT_CHARS) return [];
    const preview = previewPages(message, images);
    const reviewed = preview && options.office?.pagesPassed(preview.hash, preview.pages);
    return [{ entryId, message, text, images, old, preview, reviewed }];
  });

  // One rolling edit per tool cycle invalidates everything after it. Batch
  // large results and reviewed previews, sweeping both at the same boundary.
  const general = candidates.filter(result => !result.preview && result.old);
  const reviewedPages = candidates.reduce((n, result) => n + (result.reviewed ? result.images : 0), 0);
  // If the model skips a review, bound outstanding previews independently
  // of calls per page. Keep at least the latest review batch in view.
  let pending = candidates.reduce((n, result) => n + (result.preview && !result.reviewed ? result.images : 0), 0);
  const overflow = pending >= OFFICE_REVIEW_BATCH_PAGES * 2;
  const sweep = finished || pressure || overflow || reviewedPages >= OFFICE_REVIEW_BATCH_PAGES
    || general.length >= KEEP_RECENT_RESULTS
    || general.reduce((n, result) => n + estimateTokens(result.message), 0) >= MAX_DEFERRED_TOKENS;
  if (sweep) for (const { entryId, message, text, images, old, preview, reviewed } of candidates) {
    if (!reviewed && !old) continue;
    if (preview && !reviewed && !finished && !pressure) {
      if (!overflow || pending - images < OFFICE_REVIEW_BATCH_PAGES) continue;
      pending -= images;
    }
    const content: TextContent[] = preview ? [{
      type: "text",
      text: `${PRUNED_PREFIX} Preview images omitted. Render again if needed.]\n`
        + JSON.stringify({ path: preview.path, source_sha256: preview.hash, pages: preview.pages }),
    }] : summarizeResult(message, text, images);
    changes.set(entryId, content);
  }

  if (options.report && changes.size) {
    // Report Pi estimates for the edited results, independently of provider
    // usage for the whole request. No arguments, filenames or content.
    const totals = new Map<string, ToolContextChange>();
    for (const { entryId, message } of results) {
      const content = changes.get(entryId);
      if (!content) continue;
      const tool = message.toolName;
      const total = totals.get(tool) ?? { tool, newResults: 0, earlierResults: 0,
        beforeEstimatedTokens: 0, afterEstimatedTokens: 0, omittedImages: 0 };
      if (fresh.has(entryId)) total.newResults++;
      else total.earlierResults++;
      total.beforeEstimatedTokens += estimateTokens(message);
      total.afterEstimatedTokens += estimateTokens({ ...message, content });
      total.omittedImages += message.content.filter(part => part.type === "image").length - content.filter(part => part.type === "image").length;
      totals.set(tool, total);
    }
    options.report([...totals.values()]);
  }
  return Array.from(changes, ([targetId, content]) => ({ type: "context_edit", targetId, replacement: { content } }));
}

function summarizeResult(message: ToolResultMessage, text: string, images: number): TextContent[] {
  const references = resultReferences(message.details, text);
  const excerpt = text.length > LARGE_RESULT_CHARS
    ? `${text.slice(0, 2000)}\n[Middle omitted]\n${text.slice(-1000)}`
    : text;
  return [{
    type: "text",
    text: [
      `${PRUNED_PREFIX} Original preserved in session history.]`,
      `Tool: ${message.toolName}. ${images ? `${images} earlier inspection image(s) omitted. ` : ""}Use the original source or tool to inspect again when needed.`,
      excerpt,
      references.length ? `Retained source and artifact references:\n${references.join("\n")}` : "",
    ].filter(Boolean).join("\n\n"),
  }];
}

function resultReferences(details: unknown, text: string): string[] {
  const references = new Set<string>();
  let remaining = 2000;
  const add = (value: string) => {
    if (references.size >= 64 || value.length > remaining || references.has(value)) return;
    remaining -= value.length + 1;
    references.add(value);
  };
  const visit = (value: unknown, depth: number) => {
    if (depth > 8 || references.size >= 64 || !value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      if (/^(?:.*(?:path|url)|file_?id|fileIds|virtualPath)$/iu.test(key)) {
        if (typeof item === "string" || typeof item === "number") add(`${key}: ${item}`);
        if (Array.isArray(item)) for (const ref of item) if (typeof ref === "number" || typeof ref === "string") add(`${key}: ${ref}`);
      }
      visit(item, depth + 1);
    }
  };
  visit(details, 0);
  for (const match of text.matchAll(/https?:\/\/[^\s"'<>]+|(?:\/[\w.@%+~-]+)+\.[a-z\d]{1,8}\b/giu)) add(match[0]);
  return [...references];
}

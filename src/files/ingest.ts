import { isUtf8 } from "node:buffer";
import type { AppConfig } from "../config.js";
import type { FilesRepo } from "../db/repos/files.js";
import type { FileChunkRow, FileRow } from "../db/types.js";
import type { Logger } from "../logger.js";
import { isAbortError, throwIfAborted } from "./cancel.js";
import { CsvError } from "csv-parse/sync";
import { chunkCsv, chunkMarkdown, CsvIndexLimitError, parseIndexedCsv, type CsvRecord } from "./chunker.js";
import { MAX_FILE_BYTES, MAX_INDEXED_TEXT_BYTES } from "./limits.js";
import { chatFileMarker } from "./contextMarker.js";
import { sha256Hex } from "./hash.js";
import { audioFormat } from "../audio/transcription.js";
import { detectImageMediaType, isVideoFile } from "./mediaType.js";

const APPROX_CHARS_PER_TOKEN = 4;
const FILE_SUMMARY_MAX_CHARS = 180;
const OUTLINE_PREVIEW_HEADINGS = 5;

export type AcceptedFileType = FileRow["type"];
export type FileIngestProgress =
  | { stage: "extracting" }
  | { stage: "indexing"; completed: number; total: number };

type FileIngestStageReporter = (progress: FileIngestProgress) => void | Promise<void>;

export function classifyFile(name: string, mime = "", bytes?: Uint8Array): AcceptedFileType {
  mime = mime.split(";", 1)[0]!.trim().toLowerCase();
  if (/\.doc$/i.test(name)) return "other";
  if (/\.pdf$/i.test(name) || mime === "application/pdf") return "pdf";
  if (/\.docx$/i.test(name) || mime.includes("wordprocessingml.document")) return "docx";
  if (/\.(jpe?g|png|webp)$/i.test(name) || /^image\/(jpeg|png|webp)$/.test(mime)) return "image";
  if (isVideoFile(name, mime, bytes)) return "other";
  if (audioFormat(name, mime)) return "audio";
  const textType = /\.csv$/i.test(name) || mime === "text/csv" ? "csv"
    : /\.txt$/i.test(name) || /^text\//.test(mime) ? "txt" : undefined;
  if (textType && (!bytes || isTextBytes(bytes))) return textType;
  return "other";
}

function isTextBytes(bytes: Uint8Array): boolean {
  return isUtf8(bytes) && !bytes.some(byte => byte < 9 || byte === 11 || (byte > 13 && byte < 32) || byte === 127);
}

interface FileIngestInput {
  config: AppConfig;
  repo: FilesRepo;
  userId: number;
  threadId: FileRow["thread_id"];
  messageId?: number | null;
  requireMessage?: boolean;
  contentSha256?: string | null;
  bytes: Buffer | Uint8Array;
  name: string;
  mime?: string;
  imageSummary?: string | null;
  logger?: Logger;
  signal?: AbortSignal;
  onStage?: FileIngestStageReporter;
}

export interface FileIngestResult {
  fileId: FileRow["id"];
  card: string;
  inline: boolean;
  type: AcceptedFileType;
}

interface FileRefreshInput {
  config: AppConfig;
  repo: FilesRepo;
  file: FileRow;
  bytes: Buffer | Uint8Array;
  mime?: string | null;
  logger?: Logger;
  signal?: AbortSignal;
  onStage?: FileIngestStageReporter;
}

export async function ingestFileBytes(input: FileIngestInput): Promise<FileIngestResult> {
  const type = classifyFile(input.name, input.mime, input.bytes);
  const { text, reason: sourceOnlyReason } = extractedText(type, input.bytes);
  const startedAt = Date.now();
  input.logger?.info("file ingest starting", {
    name: input.name,
    type,
    bytes: input.bytes.byteLength,
    userId: input.userId,
    threadId: input.threadId,
  });
  if (type === "image" && input.bytes.byteLength <= MAX_FILE_BYTES) {
    throwIfAborted(input.signal);
    const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    const file = await input.repo.insertFile({
      userId: input.userId,
      threadId: input.threadId,
      messageId: input.messageId ?? null,
      requireMessage: input.requireMessage,
      contentSha256: input.contentSha256 ?? sha256Hex(bytes),
      mimeType: detectImageMediaType(bytes) ?? input.mime ?? null,
      type,
      name: input.name,
      size: bytes.length,
      summary: input.imageSummary ?? null,
      isInline: true,
    });
    input.logger?.info("image ingest complete", {
      fileId: file.id,
      name: input.name,
      bytes: bytes.length,
      ms: Date.now() - startedAt,
    });
    return { fileId: file.id, card: cardForFile(file, [], input.name), inline: true, type };
  }
  if (type === "pdf" || type === "docx" || type === "audio" || type === "other" || !text) {
    throwIfAborted(input.signal);
    const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    const file = await input.repo.insertFile({
      userId: input.userId,
      threadId: input.threadId,
      messageId: input.messageId ?? null,
      requireMessage: input.requireMessage,
      contentSha256: input.contentSha256 ?? sha256Hex(bytes),
      mimeType: input.mime ?? null,
      extractionStatus: "source_only",
      type,
      name: input.name,
      size: bytes.length,
      summary: sourceFileSummary(type, sourceOnlyReason),
      isInline: false,
    });
    input.logger?.info("file source registered", {
      fileId: file.id,
      name: input.name,
      type,
      bytes: bytes.length,
      ms: Date.now() - startedAt,
    });
    return { fileId: file.id, card: cardForFile(file, [], input.name), inline: false, type };
  }
  let registration: { phase: "unregistered" | "complete" } | { phase: "indexing"; fileId: string } = { phase: "unregistered" };
  const finish = (file: FileRow, card: string, inline: boolean, logDetail: Record<string, unknown>): FileIngestResult => {
    registration = { phase: "complete" };
    input.logger?.info("file ingest complete", {
      fileId: file.id,
      name: input.name,
      type,
      inline,
      ...logDetail,
      ms: Date.now() - startedAt,
    });
    return { fileId: file.id, card, inline, type };
  };
  try {
    throwIfAborted(input.signal);
    const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    const contentSha256 = input.contentSha256 ?? sha256Hex(bytes);
    throwIfAborted(input.signal);

    await reportStage(input.onStage, { stage: "extracting" }, input.signal);
    const content = text.content;
    throwIfAborted(input.signal);
    const inline = content.length <= input.config.FILE_INLINE_TOKENS * APPROX_CHARS_PER_TOKEN;
    const chunks = inline ? [] : text.records ? chunkCsv(text.records) : chunkMarkdown(content);
    input.logger?.debug("file content extracted", {
      name: input.name,
      type,
      chars: content.length,
      inline,
      chunks: chunks.length,
    });
    await reportStage(input.onStage, {
      stage: "indexing",
      completed: inline ? 1 : 0,
      total: inline ? 1 : Math.max(1, chunks.length),
    }, input.signal);
    const file = await input.repo.insertFile({
      ...baseFileFields(input, bytes, contentSha256, type),
      contentMd: inline ? content : null,
      summary: firstLine(content),
      isInline: inline,
    });
    registration = { phase: "indexing", fileId: file.id };
    input.logger?.debug("file row inserted", { fileId: file.id, name: input.name, inline });
    if (!inline) {
      const outline = await indexDocumentChunks(input, file, chunks);
      throwIfAborted(input.signal);
      await input.repo.setOutline(file.id, outline);
      const card = cardForFile(
        { ...file, outline_json: JSON.stringify(outline) },
        chunks.map((chunk) => ({ idx: chunk.idx, heading_path: chunk.headingPath })),
        input.name,
      );
      return finish(file, card, false, { chunks: chunks.length });
    }
    return finish(file, cardForFile(file, [], input.name), true, { chars: content.length });
  } catch (err) {
    if (registration.phase !== "complete") {
      const fileId = registration.phase === "indexing" ? registration.fileId : null;
      if (isAbortError(err) || input.signal?.aborted) {
        input.logger?.info("file ingest cancelled", { name: input.name, type, fileId });
      } else {
        input.logger?.warn("file ingest failed; cleaning up", {
          name: input.name,
          type,
          fileId,
          err: String(err),
        });
      }
      if (fileId !== null) await input.repo.deleteFileIfUnattached(fileId);
    }
    throw err;
  }
}

export async function refreshExtractedFileBytes(input: FileRefreshInput): Promise<FileRow> {
  const type = classifyFile(input.file.name, input.mime ?? input.file.mime_type ?? "", input.bytes);
  if (type !== input.file.type) {
    throw new Error(`File #${input.file.id} cannot be re-extracted as ${type}.`);
  }
  const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
  const contentSha256 = sha256Hex(bytes);
  const { text, reason: sourceOnlyReason } = extractedText(type, bytes);
  if (type === "image" && input.bytes.byteLength <= MAX_FILE_BYTES) {
    return input.repo.updateExtraction(input.file.id, {
      contentSha256,
      mimeType: input.mime ?? input.file.mime_type,
      size: bytes.length,
      contentMd: null,
      summary: input.file.summary,
      outline: null,
      isInline: true,
      status: "ready",
    });
  }

  if (type === "pdf" || type === "docx" || type === "audio" || type === "other" || !text) {
    // Also remove old searchable text when a refresh crosses the indexing limits.
    await input.repo.replaceDocumentExtraction(input.file.id, {
      contentSha256, mimeType: input.mime ?? input.file.mime_type, size: bytes.length,
      contentMd: null, summary: sourceFileSummary(type, sourceOnlyReason), isInline: false, chunks: [],
    });
    return input.repo.updateExtraction(input.file.id, {
      contentSha256,
      mimeType: input.mime ?? input.file.mime_type,
      size: bytes.length,
      contentMd: null,
      summary: sourceFileSummary(type, sourceOnlyReason),
      outline: null,
      isInline: false,
      status: "source_only",
    });
  }

  const content = text.content;
  throwIfAborted(input.signal);
  const inline = content.length <= input.config.FILE_INLINE_TOKENS * APPROX_CHARS_PER_TOKEN;
  const chunks = inline ? [] : text.records ? chunkCsv(text.records) : chunkMarkdown(content);
  for (let index = 0; index < chunks.length; index += 1) {
    await reportStage(input.onStage, {
      stage: "indexing",
      completed: index + 1,
      total: chunks.length,
    }, input.signal);
  }
  throwIfAborted(input.signal);
  const refreshed = await input.repo.replaceDocumentExtraction(input.file.id, {
    contentSha256,
    mimeType: input.mime ?? input.file.mime_type,
    size: bytes.length,
    contentMd: inline ? content : null,
    summary: firstLine(content),
    isInline: inline,
    chunks: chunks.map((chunk) => ({
      idx: chunk.idx,
      headingPath: chunk.headingPath,
      content: chunk.content,
    })),
  });
  input.logger?.info("chat file extracted content refreshed", {
    fileId: refreshed.id,
    bytes: bytes.length,
    inline,
    chunks: chunks.length,
  });
  return refreshed;
}

function baseFileFields(
  input: FileIngestInput,
  bytes: Buffer,
  contentSha256: string,
  type: AcceptedFileType,
) {
  return {
    userId: input.userId,
    threadId: input.threadId,
    messageId: input.messageId ?? null,
    requireMessage: input.requireMessage,
    contentSha256,
    mimeType: input.mime ?? null,
    type,
    name: input.name,
    size: bytes.length,
  };
}

async function indexDocumentChunks(
  input: FileIngestInput,
  file: FileRow,
  chunks: Array<{ idx: number; headingPath: string | null; content: string }>,
): Promise<Array<{ chunk_index: number; heading_path: string | null }>> {
  const outline: Array<{ chunk_index: number; heading_path: string | null }> = [];
  const totalIndexingSteps = Math.max(1, chunks.length);
  let completedIndexingSteps = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index]!;
    throwIfAborted(input.signal);
    const inserted = await input.repo.insertChunk({ fileId: file.id, idx: chunk.idx, headingPath: chunk.headingPath, content: chunk.content });
    outline.push({ chunk_index: inserted.idx, heading_path: inserted.heading_path });
    completedIndexingSteps += 1;
    await reportStage(input.onStage, {
      stage: "indexing",
      completed: completedIndexingSteps,
      total: totalIndexingSteps,
    }, input.signal);
  }
  return outline;
}

export function cardForFile(
  file: FileRow,
  chunks: Pick<FileChunkRow, "idx" | "heading_path">[] = [],
  displayName = file.name,
): string {
  const marker = chatFileMarker(file.id);
  // A cached image can carry a previous uploader's description or generation prompt.
  if (file.type === "image") return `${marker} [image #${file.id}: ${displayName}]`;
  if (file.type === "audio") return `${marker} Audio file #${file.id}: ${displayName}. Use transcribe_audio with file_id: "${file.id}".`;
  if (file.type === "other") {
    return `${marker} File #${file.id}: ${displayName} (${file.size} bytes, original file). Use materialize_chat_files to access the original bytes in the sandbox.`;
  }
  if (file.extraction_status === "source_only") {
    return `${marker} File #${file.id}: ${displayName} (${file.type}, sandbox source). Use materialize_chat_files, then ${file.type === "pdf" ? "PDF Inspector or render_pdf_pages" : file.type === "docx" ? "docx-cli" : "inspect the original file in the sandbox"}.`;
  }
  if (file.is_inline) {
    return [
      `${marker} File #${file.id}: ${displayName} (${file.type}, inline).`,
      `<attachment id="${file.id}" name="${displayName}">`,
      file.content_md ?? "",
      "</attachment>",
    ].join("\n");
  }
  const outline = decodeOutline(file.outline_json) ?? chunks.map((chunk) => ({
    chunk_index: chunk.idx,
    heading_path: chunk.heading_path,
  }));
  return [
    `${marker} File #${file.id}: ${displayName} (${file.type}, ${chunks.length} chunks). ${file.summary ?? ""}`.trim(),
    outlinePreview(outline),
    "Use search_in_file or read_file_section.",
  ].filter(Boolean).join(" ");
}

type SourceOnlyReason = "limits" | "malformed";
type IndexedText = { content: string; records?: CsvRecord[] } | { sourceOnly: SourceOnlyReason };

// Parser content errors. Option and argument errors are programming errors and still throw.
const malformedCsvCodes = new Set<string>([
  "CSV_QUOTE_NOT_CLOSED", "CSV_INVALID_CLOSING_QUOTE", "INVALID_OPENING_QUOTE",
  "CSV_NON_TRIMABLE_CHAR_AFTER_CLOSING_QUOTE", "CSV_RECORD_INCONSISTENT_FIELDS_LENGTH",
  "CSV_RECORD_INCONSISTENT_COLUMNS",
]);

/** Whether csv-parse rejected the file's contents, as opposed to failing for another reason. */
export function isMalformedCsvError(error: unknown): boolean {
  return error instanceof CsvError && malformedCsvCodes.has(error.code);
}

/** Text to index, or why the original is kept without indexing. Indexing is optional; acceptance never depends on it. */
function indexedText(type: "csv" | "txt", bytes: Uint8Array): IndexedText {
  if (bytes.byteLength > MAX_INDEXED_TEXT_BYTES) return { sourceOnly: "limits" };
  const raw = Buffer.from(bytes).toString("utf8").replace(/^\uFEFF/, "");
  if (type === "txt") return { content: raw };
  try {
    const records = parseIndexedCsv(raw);
    return { content: `columns: ${records[0]?.record.join(", ") ?? ""} · ${Math.max(0, records.length - 1)} rows\n\n${raw}`, records };
  } catch (error) {
    if (error instanceof CsvIndexLimitError || (error instanceof CsvError && error.code === "CSV_MAX_RECORD_SIZE")) return { sourceOnly: "limits" };
    if (isMalformedCsvError(error)) return { sourceOnly: "malformed" };
    throw error;
  }
}

function extractedText(type: AcceptedFileType, bytes: Uint8Array): { text: { content: string; records?: CsvRecord[] } | null; reason: SourceOnlyReason } {
  if (type !== "csv" && type !== "txt") return { text: null, reason: "limits" };
  const extracted = indexedText(type, bytes);
  return "sourceOnly" in extracted ? { text: null, reason: extracted.sourceOnly } : { text: extracted, reason: "limits" };
}

export function sourceFileSummary(type: AcceptedFileType, reason: SourceOnlyReason = "limits"): string {
  if (type === "csv" && reason === "malformed") return "CSV could not be parsed (for example, an unclosed quote); the original is kept unchanged for inspection or repair in the sandbox.";
  if (type === "txt" || type === "csv") return "File exceeds automatic indexing limits; inspect the original in the sandbox.";
  if (type === "other") return "Original file available through materialize_chat_files in the sandbox.";
  if (type === "image") return "Use materialize_chat_files, then resize the original in the workspace for vision or reference_paths.";
  if (type === "audio") return "Use transcribe_audio for speech or inspect_media for sound.";
  return type === "pdf"
    ? "Original PDF available for PDF Inspector or model vision in the sandbox."
    : "Original DOCX available for docx-cli in the sandbox.";
}

async function reportStage(
  onStage: FileIngestStageReporter | undefined,
  progress: FileIngestProgress,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  await onStage?.(progress);
  throwIfAborted(signal);
}

function firstLine(text: string): string {
  return text.split("\n").find((line) => line.trim())?.trim().slice(0, FILE_SUMMARY_MAX_CHARS) ?? "";
}

function outlinePreview(outline: Array<{ chunk_index: number; heading_path: string | null }>): string {
  const headings = outline
    .map((entry) => entry.heading_path || `chunk ${entry.chunk_index}`)
    .filter((value, index, all) => all.indexOf(value) === index)
    .slice(0, OUTLINE_PREVIEW_HEADINGS);
  return headings.length ? `Outline: ${headings.join(" | ")}.` : "";
}

export function decodeOutline(raw: string | null): Array<{ chunk_index: number; heading_path: string | null }> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return null;
    return value
      .map((entry) => {
        if (!entry || typeof entry !== "object") return null;
        const record = entry as { chunk_index?: unknown; heading_path?: unknown };
        if (typeof record.chunk_index !== "number") return null;
        return {
          chunk_index: record.chunk_index,
          heading_path: typeof record.heading_path === "string" ? record.heading_path : null,
        };
      })
      .filter((entry): entry is { chunk_index: number; heading_path: string | null } => Boolean(entry));
  } catch {
    return null;
  }
}

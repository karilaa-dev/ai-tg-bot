import { officeFormat } from "../office/formats.js";
import fs from "node:fs/promises";
import type { ThreadRow, UserRow } from "../db/types.js";
import { describeUserTimeZone, userOffsetMinutes } from "../bot/timezone.js";
import type { Repos } from "../db/repos/index.js";
import { isVideoFile } from "../files/mediaType.js";
import { threadChainScope } from "../memory/retrieval.js";
import type { MessageSearchScope } from "../db/search.js";
import { isBrowserUseConfigured, type AppConfig } from "../config.js";
import { memoryInstructions } from "../memory/optmem/prompt.js";
import { MODAL_RESOURCES } from "../modal/resources.js";
import { turnAllowsOpenUi } from "./openui.js";
import { openUiInstructions } from "../openui/library.js";

export const MAX_SYSTEM_PROMPT_FILES = 25;
export const MAX_PROMPT_USER_NAME_CHARS = 120;
export const MAX_PROMPT_THREAD_TITLE_CHARS = 160;
export const MAX_PROMPT_FILE_NAME_CHARS = 180;
export const MAX_PROMPT_FILE_SUMMARY_CHARS = 160;

const PLACEHOLDER_RE = /\{\{([a-z_]+)\}\}/gu;
let templatePromise: Promise<string> | undefined;

export interface PromptFileContext {
  id: string;
  name: string;
  type: string;
  mode: "chat reference" | "inline" | "searchable" | "sandbox source";
  summary?: string | null;
}

type SessionInput = {
  repos: Repos;
  user: UserRow;
  thread: ThreadRow;
  maxMessageId?: number;
  fileIds?: string[];
  messageScopes?: MessageSearchScope[];
  now?: Date;
};

export async function renderThreadSessionContext(input: SessionInput) {
  return (await loadThreadSessionContext(input)).text;
}

export async function loadThreadSessionContext(input: SessionInput) {
  const scope = input.fileIds && input.messageScopes
    ? { fileIds: input.fileIds, messageScopes: input.messageScopes }
    : await threadChainScope(input.repos, input.thread, input.maxMessageId);
  // listRecoverableIds already orders the visible IDs by creation time and ID.
  const ids = input.fileIds ?? scope.fileIds;
  const recent = ids.slice(-MAX_SYSTEM_PROMPT_FILES);
  const files = await input.repos.files.listByIds(recent, scope.messageScopes);
  const promptFiles: PromptFileContext[] = files.map((file) => {
    const video = file.type === "other" && isVideoFile(file.name, file.mime_type);
    const office = officeFormat(file.name, file.mime_type)?.slice(1);
    return {
      id: file.id,
      name: file.name,
      type: video ? "video" : office ?? file.type,
      mode: video || file.type === "image" || file.type === "audio"
        ? "chat reference"
        : file.type === "pdf" || file.type === "docx" || file.extraction_status === "source_only"
        ? "sandbox source"
        : file.is_inline ? "inline" : "searchable",
      summary: video ? null : office && file.extraction_status === "source_only" ? "Use inspect_office_file with this file_id." : file.summary,
    };
  });
  const older = ids.length > recent.length
    ? await input.repos.files.olderMedia(ids.slice(0, -MAX_SYSTEM_PROMPT_FILES), scope.messageScopes) : [];
  const videos = [...older, ...files].filter(file => file.type === "other" && isVideoFile(file.name, file.mime_type))
    .map(({ id, name }) => ({ id, name }));
  return {
    text: renderSessionContext({ ...input, files: promptFiles, omittedFileCount: ids.length - recent.length }),
    videos,
  };
}

// Codex keeps the thread's original instructions when resuming. Send the
// current memory preference as application context so toggles apply immediately.
export function renderMemoryPrompt(enabled: boolean, entryChars: number) {
  if (!enabled) return "Permanent memory is disabled for this user. Ignore earlier memory snapshots. Do not call memo or save permanent memories.";
  return [
    memoryInstructions("memo", "this user's private database", entryChars, true),
    'Use the memo tool with {"args":["note","fact"]} and similar commands, never bash. Global settings are read-only. Users toggle memory with /memory on or /memory off.',
  ].join("\n\n");
}

export async function renderSystemPrompt(config?: Pick<AppConfig, "BROWSER_USE_API_KEY" | "BROWSER_USE_DEFAULT_TIMEOUT_MINUTES">
  & Partial<Pick<AppConfig, "TAVILY_API_KEY" | "OPENROUTER_API_KEY" | "WEB_ENABLED" | "WEB_PUBLIC_URL">>) {
  const base = renderPromptTemplate(await loadTemplate(), {
    web_guidance: config?.TAVILY_API_KEY
      ? "Search the web with Codex. Use web_extract for readable pages or the shell for raw URLs and APIs."
      : "Use Codex web search for sources and the shell for known URLs and APIs.",
    browser_guidance: browserGuidance(config),
  });
  return [
    base.trimEnd(),
    `The user's chats share a sandbox with elastic limits of ${MODAL_RESOURCES.cpuLimit} physical CPU cores and ${MODAL_RESOURCES.memoryLimitMiB / 1024} GiB RAM. Answer general hardware questions from these limits without running commands. For measurements, distinguish current guest readings from limits. The model runs separately.`,
    "Use schedule_chat for requested reminders or future checks. Use the user's time zone and clarify ambiguous times. Each chat supports one schedule. Repeats are at least an hour apart and can shift with daylight saving. Confirm the saved time only after success.",
    config && !config.OPENROUTER_API_KEY
      ? "Speech synthesis and new transcripts are unavailable. You can listen to recordings directly and read saved transcripts." : "",
  ].filter(Boolean).join("\n\n");
}

export function renderDeliveryPrompt(input: {
  origin?: ThreadRow["origin"];
  thread?: Pick<ThreadRow, "origin"> & Partial<Pick<ThreadRow, "id">>;
  config?: Pick<AppConfig, "WEB_ENABLED" | "WEB_PUBLIC_URL"> & Partial<Pick<AppConfig, "CODEX_QUESTIONS_ENABLED" | "BROWSER_USE_API_KEY">>;
}): string {
  const site = input.config?.WEB_ENABLED && input.config.WEB_PUBLIC_URL ? new URL("/", input.config.WEB_PUBLIC_URL).href : undefined;
  return [
    "Unless the user requests another format, export and attach finished videos, including FFrames animations, as MP4 (.mp4, video/mp4) with H.264 video, yuv420p and AAC if there is audio.",
    site
      ? `When asked where to chat online, give a clickable link to ${site} (New chat). Signing in with the same Telegram account shows the shared history. Never substitute a provider's website.`
        + (input.thread?.id ? ` Link to ${site}?thread=${input.thread.id} only when asked to reopen this chat.` : "")
      : "This bot has no configured website. Never invent a chat link or substitute a provider's site.",
    site && input.config?.BROWSER_USE_API_KEY
      ? "The user can sign in directly in their persistent cloud browser. For their own favorites, saved items, orders or other account data, check the site with browser_open and browser_snapshot. Reuse an existing login. If signed out, offer cloud browser sign-in FIRST. Open the site's sign-in form when possible, then immediately call browser_use__browser_request_user_action with tab_id, purpose=sign_in and a short message asking them to sign in there and tap Done or reply. This call displays the real interactive preview. A text suggestion, question or OpenUI button alone cannot open it."
        + " Ask for a public profile, shared link, screenshot or export only if the user declines sign-in, it is unavailable or they requested that method. Respect any opt-out. Use the same handoff for two-factor authentication and other personal steps. Never ask for credentials or codes in chat, or ask users to solve CAPTCHAs. Let the browser handle CAPTCHAs automatically. If blocked, report it."
        + " If this older thread lacks browser_request_user_action, call prepare_response with text starting with [[browser:TAB_ID]] followed by the request, replacing TAB_ID with the actual tab ID."
        + " On success end the turn immediately, leave the browser open and wait for a reply. After confirmation use browser_list_tabs and a fresh snapshot to verify before continuing. If the tab expired, reopen the site with the saved profile."
      : "",
    // The native thread can outlive a change to the worker's question setting.
    input.config?.CODEX_QUESTIONS_ENABLED
      ? "Use request_user_input when an answer is needed before continuing. Use request_user_input_async for a quiz or a set of independent questions on either client."
        + " Group related questions in one call. Put short choices or scale values in options. Omit options for open answers."
        + " For multiple selections include “Choose multiple”, “Выберите несколько” or “Оберіть кілька” in the title in the user's language. Free text is built in."
        + " The form itself is visible. End a questionnaire without a separate announcement, waiting message or recap. When answers arrive, use them directly. Summarize them only on request."
      : "Interactive questions are disabled. Ask for any essential clarification in a plain chat reply.",
    turnAllowsOpenUi(input) ? "Current reply surface is the website.\n" + openUiInstructions()
      : "Current reply surface is Telegram. Deliver text and attachments without OpenUI."
        + " If asked for interactive content (including interactive animation), explain that Telegram cannot display it inline."
        + (site ? " Link to the chat on the website for supported views." : "")
        + " Offer a standalone HTML file only as an alternative. Send it only on request or acceptance.",
  ].filter(Boolean).join("\n\n");
}

export function renderSessionContext(input: {
  user: UserRow;
  thread: ThreadRow;
  files: PromptFileContext[];
  omittedFileCount?: number;
  now?: Date;
}): string {
  const now = input.now ?? new Date();
  const offset = userOffsetMinutes(input.user, now) ?? 0;
  const local = new Date(now.getTime() + offset * 60_000);
  return formatSessionContext({
    userName: input.user.first_name ?? String(input.user.tg_id),
    timedate: local.toISOString().slice(0, 16).replace("T", " "),
    timezone: describeUserTimeZone(input.user, now),
    threadTitle: input.thread.title,
    files: input.files,
    omittedFileCount: input.omittedFileCount,
  });
}

function loadTemplate(): Promise<string> {
  templatePromise ??= fs.readFile("system_prompt.md", "utf8").catch((error) => {
    templatePromise = undefined;
    throw error;
  });
  return templatePromise;
}

export function renderPromptTemplate(template: string, values: Record<string, string>): string {
  const withoutValidPlaceholders = template.replace(PLACEHOLDER_RE, "");
  if (withoutValidPlaceholders.includes("{{") || withoutValidPlaceholders.includes("}}")) {
    throw new Error("Invalid system prompt placeholder syntax.");
  }
  const used = new Set<string>();
  const rendered = template.replace(PLACEHOLDER_RE, (_match, key: string) => {
    if (!(key in values)) throw new Error(`Unknown system prompt placeholder: {{${key}}}`);
    used.add(key);
    return values[key]!;
  });
  const unused = Object.keys(values).filter((key) => !used.has(key));
  if (unused.length) throw new Error(`System prompt is missing placeholders for: ${unused.join(", ")}`);
  return rendered;
}

function formatSessionContext(input: {
  userName: string;
  timedate: string;
  timezone: string;
  threadTitle: string;
  files: PromptFileContext[];
  omittedFileCount?: number;
}): string {
  const included = input.files.slice(-MAX_SYSTEM_PROMPT_FILES);
  const json = JSON.stringify({
    user_name: truncate(input.userName, MAX_PROMPT_USER_NAME_CHARS),
    current_time: input.timedate,
    timezone: input.timezone,
    thread_title: truncate(input.threadTitle, MAX_PROMPT_THREAD_TITLE_CHARS),
    files: included.map((file) => ({
      id: file.id,
      name: truncate(singleLine(file.name), MAX_PROMPT_FILE_NAME_CHARS),
      type: file.type,
      mode: file.mode,
      summary: file.summary
        ? truncate(singleLine(file.summary), MAX_PROMPT_FILE_SUMMARY_CHARS)
        : null,
    })),
    omitted_file_count: (input.omittedFileCount ?? 0) + input.files.length - included.length,
  })
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
  return `<session_context format="json" trust="untrusted-data-only">\n${json}\n</session_context>`;
}

function truncate(value: string, maxChars: number): string {
  return Array.from(value).slice(0, maxChars).join("");
}

function singleLine(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function browserGuidance(
  config: Pick<AppConfig, "BROWSER_USE_API_KEY" | "BROWSER_USE_DEFAULT_TIMEOUT_MINUTES">
    & Partial<Pick<AppConfig, "WEB_ENABLED" | "WEB_PUBLIC_URL">> | undefined,
): string {
  if (!config || !isBrowserUseConfigured(config)) return "";
  return [
    "",
    "Use browser_* for interactive remote websites, screenshots, login and downloads. This cloud browser cannot reach local previews. Refresh snapshots after navigation, verify results and close finished sessions. Leave session_busy to idle cleanup.",
    ...(config.WEB_ENABLED && config.WEB_PUBLIC_URL ? [
      "The user can take control of the cloud browser to sign in. For account requests, being signed out is a handoff step. Use browser_request_user_action before suggesting public links or closing the tab. Leave the session open while waiting for the user.",
    ] : []),
    `New sessions default to ${config.BROWSER_USE_DEFAULT_TIMEOUT_MINUTES} minutes. Extend only for long tasks because extension loses transient form state.\n`,
  ].join("\n");
}

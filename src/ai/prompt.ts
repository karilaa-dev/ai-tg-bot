import { officeFormat } from "../office/formats.js";
import { englishLanguageNames } from "../locales.js";
import fs from "node:fs/promises";
import type { ThreadRow, UserRow } from "../db/types.js";
import { describeUserTimeZone, userOffsetMinutes } from "../bot/timezone.js";
import type { Repos } from "../db/repos/index.js";
import { isVideoFile } from "../files/mediaType.js";
import { threadChainScope } from "../memory/retrieval.js";
import type { MessageSearchScope } from "../db/search.js";
import { availableWebTools, isBrowserUseConfigured, type AppConfig } from "../config.js";
import { memoryInstructions } from "../memory/optmem/prompt.js";
import { MODAL_RESOURCES } from "../modal/resources.js";
import { threadAllowsOpenUi } from "./openui.js";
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

export async function renderThreadSessionContext(input: {
  repos: Repos;
  user: UserRow;
  thread: ThreadRow;
  maxMessageId?: number;
  fileIds?: string[];
  messageScopes?: MessageSearchScope[];
  now?: Date;
}): Promise<string> {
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
  return renderSessionContext({ ...input, files: promptFiles, omittedFileCount: ids.length - recent.length });
}

export async function renderSystemPrompt(input: {
  user: UserRow;
  thread?: Pick<ThreadRow, "origin"> & Partial<Pick<ThreadRow, "id">>;
  config?: Pick<AppConfig, "BROWSER_USE_API_KEY" | "BROWSER_USE_DEFAULT_TIMEOUT_MINUTES">
    & Partial<Pick<AppConfig, "OPTMEM_ENTRY_CHARS" | "WEB_SEARCH_PROVIDER" | "TAVILY_API_KEY" | "WEB_ENABLED" | "WEB_PUBLIC_URL">>;
  webTools?: ReturnType<typeof availableWebTools>;
}): Promise<string> {
  const web = input.webTools ?? availableWebTools(input.config, false);
  const webTools = [
    ...(web.search ? ["web_search for discovery"] : []),
    ...(web.extract ? ["web_extract for readable pages"] : []),
    web.extract ? "bash for raw URLs or APIs" : "bash for known URLs and APIs",
  ];
  const base = renderPromptTemplate(await loadTemplate(), {
    language: englishLanguageNames[input.user.lang],
    web_guidance: `Use ${new Intl.ListFormat("en").format(webTools)}.`,
    browser_guidance: browserGuidance(input.config),
  });
  const memory = input.user.memory_enabled === 0
    ? "Permanent memory is disabled for this user. Do not call memo or save permanent memories."
    : [
      memoryInstructions("memo", "this user's private database across all their chats", input.config?.OPTMEM_ENTRY_CHARS, true),
      'Use the native memo tool, unavailable in bash. For example, `memo note "fact"` means {"args":["note","fact"]}. Global settings are read-only. Users can switch memory with /memory on or /memory off.',
    ].join("\n\n");
  const site = input.config?.WEB_ENABLED && input.config.WEB_PUBLIC_URL ? new URL("/", input.config.WEB_PUBLIC_URL).href : undefined;
  return [
    base.trimEnd(),
    `The user's chats share a code sandbox with elastic limits of ${MODAL_RESOURCES.cpuLimit} physical CPU cores and ${MODAL_RESOURCES.memoryLimitMiB / 1024} GiB RAM. Answer general hardware questions from these limits without starting the sandbox. For requested measurements, distinguish current guest readings from limits. The model runs separately.`,
    "For requested reminders or future checks, discover schedule_chat. Use the user’s time zone and clarify ambiguous times. Each chat can have one schedule. Repeats are at least an hour apart and may shift with daylight saving. Confirm the saved time only after success.",
    memory,
    site
      ? `When asked for this bot’s website, a chat link or where to message you in a browser, give a clickable link to ${site} (New chat). Never substitute ChatGPT or another provider’s website. Signing in with the same Telegram account shows the shared chat history.`
        + (input.thread?.id ? ` Only when asked to reopen this exact conversation, give its private link ${site}?thread=${input.thread.id}.` : "")
      : "This bot has no configured web chat available. Never invent a chat link or send users to a model provider’s website to reach this bot.",
    input.thread?.origin === "telegram"
      ? "This conversation started in Telegram. If asked for an interactive response, including an interactive animation, briefly explain in the user’s language that Telegram cannot display it inline in this chat. Opening this same conversation in a browser does not change that."
        + (site ? ` Link to ${site} and suggest starting a new chat there for supported interactive views.` : "")
        + " Offer a standalone HTML file only as an alternative. Send it only if requested or accepted. Do not promise custom scripts will run in chat."
      : "",
    threadAllowsOpenUi(input.thread) ? openUiInstructions() : "",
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
  }, null, 2)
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
  config: Pick<AppConfig, "BROWSER_USE_API_KEY" | "BROWSER_USE_DEFAULT_TIMEOUT_MINUTES"> | undefined,
): string {
  if (!config || !isBrowserUseConfigured(config)) return "";
  return [
    "",
    "Use browser_* for interactive pages, screenshots, login and downloads. Take a fresh snapshot after navigation. Verify actions from the resulting page. Close the session when finished. Leave session_busy to idle cleanup.",
    `New sessions default to ${config.BROWSER_USE_DEFAULT_TIMEOUT_MINUTES} minutes. Extend only for long tasks because extension loses transient form state.\n`,
  ].join("\n");
}

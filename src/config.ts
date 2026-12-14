import { z } from "zod";
import { MAX_FILE_BYTES } from "./files/limits.js";
import { isIP } from "node:net";
import { E2B_TOOLBOX_RELEASE_REF } from "./e2b/templateIdentity.js";
import { MemoryEnvironmentSchema } from "./memory/optmem/settings.js";

const PiThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

const OptionalStringSchema = z.preprocess(normalizeOptionalString, z.string().min(1).optional());
const UserIdListSchema = z.preprocess(value => typeof value === "string" ? value.trim() === "" ? [] : value.split(",").map(id => id.trim()) : value,
  z.array(z.union([z.number(), z.string().regex(/^[1-9]\d*$/).transform(Number)]).pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER))).default([]));

const ConfigSchema = z.object({
  ...MemoryEnvironmentSchema.shape,
  WEB_ENABLED: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  /** Telegram user IDs that see the admin dashboard after signing in with Telegram. */
  WEB_ADMIN_USER_IDS: UserIdListSchema,
  WEB_TELEGRAM_CLIENT_ID: z.preprocess(normalizeOptionalString, z.string().regex(/^[1-9]\d*$/).max(32).optional()),
  WEB_TELEGRAM_CLIENT_SECRET: OptionalStringSchema,
  WEB_PUBLIC_URL: z.preprocess(normalizeOptionalString, z.string().refine(value => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash
        && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)));
    } catch { return false; }
  }, "WEB_PUBLIC_URL must be an HTTPS origin (HTTP is permitted only on loopback).").transform(value => new URL(value).origin).optional()),
  WEB_HOST: z.string().trim().min(1).default("0.0.0.0"),
  WEB_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  // File sizes must fit the PostgreSQL files.size integer column.
  WEB_FILE_MAX_BYTES: z.coerce.number().int().positive().max(2 ** 31 - 1).default(MAX_FILE_BYTES),
  WEB_AUTOLOAD_MAX_BYTES: z.coerce.number().int().min(0).max(MAX_FILE_BYTES).default(5 * 1024 * 1024),
  WEB_UPLOAD_USER_MAX_BYTES: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(5 * 1024 ** 3),
  WEB_UPLOAD_MIN_FREE_BYTES: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(512 * 1024 ** 2),
  WEB_TRUSTED_PROXY_IPS: z.preprocess(value => typeof value === "string" ? value.trim() === "" ? [] : value.split(",").map(ip => ip.trim()) : value,
    z.array(z.string().refine(ip => isIP(ip) !== 0, "Use exact proxy IP addresses.")).default([])),
  BOT_TOKEN: z.string().min(1),
  DB_URL: z.string().default("sqlite:./data/bot.db"),
  FILE_STORAGE_PATH: z.string().trim().min(1).default("./data/files"),
  PI_CODING_AGENT_DIR: z.string().min(1).default("./data/pi"),
  CODEX_AUTH_FILE: OptionalStringSchema,
  CODEX_FAST_MODE: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  CODEX_SERVER_COMPACTION: z.enum(["true", "false"]).default("true").transform(value => value === "true"),
  WEB_SEARCH_PROVIDER: z.enum(["auto", "codex", "tavily"]).default("auto"),
  CODEX_WEB_SEARCH_MODE: z.enum(["live", "cached"]).default("live"),
  // Pi starts automatic compaction above the window minus its 16,384-token reserve.
  MODEL_CONTEXT_TOKENS: z.coerce.number().int().positive().default(200_000 + 16_384),
  PI_THINKING_LEVEL: PiThinkingLevelSchema.default("low"),
  PI_TURN_TIMEOUT_MS: z.coerce.number().int().min(0).default(0),
  PI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
  LEGACY_TURN_RECOVERY_GRACE_MS: z.coerce.number().int().positive().default(960_000),
  PI_MAX_MODEL_CYCLES: z.coerce.number().int().min(0).default(0),
  PI_MAX_TOOL_CALLS: z.coerce.number().int().min(0).default(0),
  PI_MAX_CONSECUTIVE_TOOL_FAILURES: z.coerce.number().int().min(0).default(0),
  PI_MAX_IDENTICAL_TOOL_FAILURES: z.coerce.number().int().min(0).default(0),
  THREAD_TITLE_TIMEOUT_MS: z.coerce.number().int().min(0).default(30_000),
  CODEX_MODEL: z.string().default("gpt-6.3-astra"),
  CODEX_HELPER_MODEL: z.string().default("gpt-6-luna"),
  OPENROUTER_MAIN_MODEL: z.string().default("openai/gpt-6.3-astra"),
  OPENROUTER_HELPER_MODEL: z.string().default("openai/gpt-6-luna"),
  OPENROUTER_IMAGE_MODEL: z.string().default("openai/gpt-5.4-image-2"),
  OPENROUTER_TRANSCRIPTION_MODEL: z.string().trim().min(1).default("microsoft/mai-transcribe-2"),
  TRANSCRIPTION_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  OPENROUTER_SPEECH_MODEL: z.string().trim().min(1).default("fish-audio/s3-pro:free"),
  SPEECH_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  IMAGE_TIMEOUT_MS: z.coerce.number().int().min(0).default(300_000),
  OPENROUTER_API_KEY: z.string().min(1),
  TAVILY_API_KEY: OptionalStringSchema,
  BROWSER_USE_API_KEY: OptionalStringSchema,
  BROWSER_USE_DEPLOYMENT_ID: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).default("ai-tg-bot"),
  BROWSER_USE_DEFAULT_TIMEOUT_MINUTES: z.coerce.number().int().min(5).max(240).default(5),
  BROWSER_USE_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  BROWSER_USE_API_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  BROWSER_USE_NAVIGATION_TIMEOUT_MS: z.coerce.number().int().positive().default(45_000),
  FILE_INLINE_TOKENS: z.coerce.number().int().positive().default(6000),
  SANDBOX_PROVIDER: z.enum(["modal", "e2b"]).default("e2b"),
  MODAL_TOKEN_ID: OptionalStringSchema,
  MODAL_TOKEN_SECRET: OptionalStringSchema,
  MODAL_ENVIRONMENT: OptionalStringSchema,
  MODAL_APP_NAME: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,64}$/).default("ai-tg-bot"),
  MODAL_IMAGE_ID: z.preprocess(normalizeOptionalString, z.string().regex(/^im-[a-zA-Z0-9_-]+$/).optional()),
  MODAL_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  E2B_API_KEY: z.string().trim().default(""),
  E2B_TEMPLATE: z.string().min(1).default(E2B_TOOLBOX_RELEASE_REF),
  SANDBOX_DEPLOYMENT_ID: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).default("ai-tg-bot"),
  E2B_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  E2B_FILE_SOURCE_MAX_BYTES: z.coerce.number().int().positive().default(2 * 1024 * 1024 * 1024),
  TELEGRAM_FILE_RESTORE_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  TELEGRAM_FILE_RESTORE_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  BASH_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  BASH_MAX_OUTPUT_CHARS: z.coerce.number().int().positive().default(12_000),
  DRAFT_UPDATE_MS: z.coerce.number().int().min(0).default(250),
  ONBOARDING_TIMEZONE_DELAY_MS: z.coerce.number().int().min(0).default(2_000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
}).superRefine((config, context) => {
  const required = config.SANDBOX_PROVIDER === "modal"
    ? ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "MODAL_IMAGE_ID"] as const
    : ["E2B_API_KEY"] as const;
  for (const field of required) {
    if (!config[field]) context.addIssue({ code: "custom", path: [field], message: `Required for ${config.SANDBOX_PROVIDER} sandboxes.` });
  }
  const oauth = [config.WEB_TELEGRAM_CLIENT_ID, config.WEB_TELEGRAM_CLIENT_SECRET, config.WEB_PUBLIC_URL];
  if (oauth.some(Boolean) && !oauth.every(Boolean)) {
    context.addIssue({ code: "custom", path: ["WEB_TELEGRAM_CLIENT_ID"], message: "Telegram login requires WEB_TELEGRAM_CLIENT_ID, WEB_TELEGRAM_CLIENT_SECRET, and WEB_PUBLIC_URL together." });
  }
  if (config.WEB_ENABLED && !oauth.every(Boolean)) {
    context.addIssue({ code: "custom", path: ["WEB_TELEGRAM_CLIENT_ID"], message: "WEB_ENABLED=true requires Telegram login: set WEB_TELEGRAM_CLIENT_ID, WEB_TELEGRAM_CLIENT_SECRET, and WEB_PUBLIC_URL." });
  }
});

function normalizeOptionalString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const normalized = value.trim();
  return normalized === "" ? undefined : normalized;
}

export type AppConfig = z.infer<typeof ConfigSchema>;

export function availableWebTools(
  config: Partial<Pick<AppConfig, "WEB_SEARCH_PROVIDER" | "TAVILY_API_KEY">> | undefined,
  codexConfigured: boolean,
) {
  const extract = Boolean(config?.TAVILY_API_KEY);
  const provider = config?.WEB_SEARCH_PROVIDER ?? "auto";
  const search = (provider !== "tavily" && codexConfigured) || (provider !== "codex" && extract);
  return { search, extract };
}

export function isBrowserUseConfigured(
  config: Pick<AppConfig, "BROWSER_USE_API_KEY">,
): config is Pick<AppConfig, "BROWSER_USE_API_KEY"> & {
  BROWSER_USE_API_KEY: string;
} {
  return Boolean(config.BROWSER_USE_API_KEY);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  if (env.SANDBOX_DEPLOYMENT_ID && env.E2B_DEPLOYMENT_ID && env.SANDBOX_DEPLOYMENT_ID !== env.E2B_DEPLOYMENT_ID) {
    throw new Error("SANDBOX_DEPLOYMENT_ID must match the original E2B_DEPLOYMENT_ID.");
  }
  return ConfigSchema.parse({ ...env, SANDBOX_DEPLOYMENT_ID: env.SANDBOX_DEPLOYMENT_ID ?? env.E2B_DEPLOYMENT_ID });
}

export function loadTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = ConfigSchema.parse({
    BOT_TOKEN: "TEST:TOKEN",
    OPENROUTER_API_KEY: "test-openrouter",
    TAVILY_API_KEY: "test-tavily",
    E2B_API_KEY: "test-e2b",
  });
  return {
    ...base,
    DB_URL: "sqlite::memory:",
    DRAFT_UPDATE_MS: 0,
    ONBOARDING_TIMEZONE_DELAY_MS: 0,
    LOG_LEVEL: "error",
    ...overrides,
  };
}

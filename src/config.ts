import { z } from "zod";
import { MAX_FILE_BYTES } from "./files/limits.js";
import { isIP } from "node:net";
import { MemoryEnvironmentSchema } from "./memory/optmem/settings.js";
import { MODAL_DEFAULT_LIMITS, MODAL_REQUESTS } from "./modal/resources.js";
import { CODEX_CACHE_MS, IDLE_COMPACTION_LEAD_MS } from "./codex/cache-policy.js";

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
  DEVICE_IDENTITY_FILE: OptionalStringSchema,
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
  CODEX_AUTH_FILE: OptionalStringSchema,
  CODEX_AUTH_DIR: z.string().trim().min(1).default("./data/codex"),
  CODEX_MODEL: z.string().trim().min(1).default("gpt-6.3-astra"),
  CODEX_HELPER_MODEL: z.string().trim().min(1).default("gpt-6-luna"),
  CODEX_REASONING_EFFORT: z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "ultra"]).default("low"),
  CODEX_FAST_MODE: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  CODEX_QUESTIONS_ENABLED: z.enum(["true", "false"]).default("false").transform(value => value === "true"),
  CODEX_TURN_TIMEOUT_MS: z.coerce.number().int().min(0).default(0),
  CODEX_IDLE_COMPACTION_MIN_TOKENS: z.coerce.number().int().nonnegative().default(200_000),
  CODEX_PROMPT_CACHE_TTL_MS: z.coerce.number().int().gt(IDLE_COMPACTION_LEAD_MS).default(CODEX_CACHE_MS),
  LEGACY_TURN_RECOVERY_GRACE_MS: z.coerce.number().int().positive().default(960_000),
  THREAD_TITLE_TIMEOUT_MS: z.coerce.number().int().min(0).default(30_000),
  MINECRAFT_CLIENT_ID: OptionalStringSchema,
  MINECRAFT_AUTH_FLOW: z.enum(["microsoft", "afkfleet"]).default("microsoft"),
  MINECRAFT_CLIENT_JAR: OptionalStringSchema,
  MINECRAFT_IMAGE_ID_FILE: OptionalStringSchema,
  MINECRAFT_TOKEN_KEY: z.preprocess(normalizeOptionalString, z.string().regex(/^[0-9a-fA-F]{64}$/).optional()),
  MINECRAFT_IMAGE_ID: z.preprocess(normalizeOptionalString, z.string().regex(/^im-[a-zA-Z0-9_-]+$/).optional()),
  KASHKA_BASE_URL: z.preprocess(normalizeOptionalString, z.url({ protocol: /^https?$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash;
  }, "Use the Kashka API base URL without credentials, query or fragment.").optional()),
  KASHKA_API_KEY: OptionalStringSchema,
  OPENAI_API_KEY: OptionalStringSchema,
  OPENAI_IMAGE_MODEL: z.string().trim().min(1).default("gpt-image-2.6-sunburst"),
  OPENROUTER_TRANSCRIPTION_MODEL: z.string().trim().min(1).default("microsoft/mai-transcribe-2.5"),
  TRANSCRIPTION_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  OPENROUTER_SPEECH_MODEL: z.string().trim().min(1).default("fish-audio/s3-pro:free"),
  SPEECH_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  OPENROUTER_API_KEY: OptionalStringSchema,
  TAVILY_API_KEY: OptionalStringSchema,
  BROWSER_USE_API_KEY: OptionalStringSchema,
  BROWSER_USE_DEPLOYMENT_ID: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).default("ai-tg-bot"),
  BROWSER_USE_DEFAULT_TIMEOUT_MINUTES: z.coerce.number().int().min(5).max(240).default(5),
  BROWSER_USE_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  BROWSER_USE_API_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  BROWSER_USE_NAVIGATION_TIMEOUT_MS: z.coerce.number().int().positive().default(45_000),
  FILE_INLINE_TOKENS: z.coerce.number().int().positive().default(6000),
  MODAL_TOKEN_ID: z.string().trim().min(1),
  MODAL_TOKEN_SECRET: z.string().trim().min(1),
  MODAL_ENVIRONMENT: OptionalStringSchema,
  MODAL_APP_NAME: z.string().trim().regex(/^[a-zA-Z0-9_-]{1,64}$/).default("ai-tg-bot"),
  MODAL_IMAGE_ID: z.string().trim().regex(/^im-[a-zA-Z0-9_-]+$/),
  MODAL_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  // Modal serializes these limits as unsigned 32-bit millicores and MiB.
  MODAL_CPU_LIMIT: z.coerce.number().min(MODAL_REQUESTS.cpu).max(0xffffffff / 1000)
    .refine(value => Number.isInteger(value * 1000), "Use whole millicores.")
    .default(MODAL_DEFAULT_LIMITS.MODAL_CPU_LIMIT),
  MODAL_MEMORY_LIMIT_MIB: z.coerce.number().int().min(MODAL_REQUESTS.memoryMiB).max(0xffffffff)
    .default(MODAL_DEFAULT_LIMITS.MODAL_MEMORY_LIMIT_MIB),
  SANDBOX_DEPLOYMENT_ID: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/).default("ai-tg-bot"),
  TELEGRAM_FILE_RESTORE_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  TELEGRAM_FILE_RESTORE_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  BASH_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  BASH_MAX_OUTPUT_CHARS: z.coerce.number().int().positive().default(12_000),
  DRAFT_UPDATE_MS: z.coerce.number().int().min(0).default(250),
  ONBOARDING_TIMEZONE_DELAY_MS: z.coerce.number().int().min(0).default(2_000),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
}).superRefine((config, context) => {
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
export const codexChatDefaults = z.object(ConfigSchema.shape).pick({
  CODEX_MODEL: true, CODEX_FAST_MODE: true, CODEX_REASONING_EFFORT: true,
  CODEX_TURN_TIMEOUT_MS: true, CODEX_IDLE_COMPACTION_MIN_TOKENS: true, CODEX_PROMPT_CACHE_TTL_MS: true,
}).parse({});

export type MinecraftConfig = Pick<AppConfig, "WEB_ENABLED" | "MINECRAFT_CLIENT_ID" | "MINECRAFT_TOKEN_KEY" | "MINECRAFT_IMAGE_ID" | "MINECRAFT_IMAGE_ID_FILE">;

export function isMinecraftConfigured(config: MinecraftConfig): config is MinecraftConfig & {
  MINECRAFT_CLIENT_ID: string; MINECRAFT_TOKEN_KEY: string;
} {
  return Boolean(config.WEB_ENABLED && config.MINECRAFT_CLIENT_ID && config.MINECRAFT_TOKEN_KEY && (config.MINECRAFT_IMAGE_ID || config.MINECRAFT_IMAGE_ID_FILE));
}

export function isBrowserUseConfigured(
  config: Pick<AppConfig, "BROWSER_USE_API_KEY">,
): config is Pick<AppConfig, "BROWSER_USE_API_KEY"> & {
  BROWSER_USE_API_KEY: string;
} {
  return Boolean(config.BROWSER_USE_API_KEY);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return ConfigSchema.parse(env);
}

export function loadTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base = ConfigSchema.parse({
    BOT_TOKEN: "TEST:TOKEN",
    OPENAI_API_KEY: "test-openai",
    CODEX_AUTH_FILE: "/nonexistent/ai-tg-bot-test/auth.json",
    CODEX_AUTH_DIR: "/nonexistent/ai-tg-bot-test",
    OPENROUTER_API_KEY: "test-openrouter",
    TAVILY_API_KEY: "test-tavily",
    MODAL_TOKEN_ID: "ak-test",
    MODAL_TOKEN_SECRET: "as-test",
    MODAL_IMAGE_ID: "im-test",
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

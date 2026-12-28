import { describe, expect, it } from "vitest";
import { isBrowserUseConfigured, loadConfig } from "../src/config.js";

const required = {
  BOT_TOKEN: "TEST:TOKEN",
  OPENROUTER_API_KEY: "test-openrouter",
  TAVILY_API_KEY: "test-tavily",
  MODAL_TOKEN_ID: "ak-test",
  MODAL_TOKEN_SECRET: "as-test",
  MODAL_IMAGE_ID: "im-test",
};

describe("website access configuration", () => {
  it("keeps Kashka optional and accepts a private OpenAI-compatible base URL", () => {
    const url = "http://kashka:8000/v1";
    expect(loadConfig({ ...required, KASHKA_BASE_URL: url, KASHKA_API_KEY: " cat " })).toMatchObject({ KASHKA_BASE_URL: url, KASHKA_API_KEY: "cat" });
    expect(loadConfig({ ...required, KASHKA_API_KEY: " " }).KASHKA_API_KEY).toBeUndefined();
    for (const KASHKA_BASE_URL of ["file:///tmp", "https://user:pass@host/v1", "http://host/v1?key=x"]) {
      expect(() => loadConfig({ ...required, KASHKA_BASE_URL })).toThrow("KASHKA_BASE_URL");
    }
  });

  it("defaults website files to 50 MiB and accepts a positive byte limit", () => {
    expect(loadConfig(required).WEB_FILE_MAX_BYTES).toBe(50 * 1024 ** 2);
    expect(loadConfig({ ...required, WEB_FILE_MAX_BYTES: "209715200" }).WEB_FILE_MAX_BYTES).toBe(200 * 1024 ** 2);
    for (const value of ["0", "-1", "1.5", "200MB"]) {
      expect(() => loadConfig({ ...required, WEB_FILE_MAX_BYTES: value })).toThrow("WEB_FILE_MAX_BYTES");
    }
  });

  it("requires Telegram login only when the website is enabled", () => {
    expect(loadConfig(required).WEB_ENABLED).toBe(false);
    expect(() => loadConfig({ ...required, WEB_ENABLED: "true" })).toThrow("WEB_ENABLED=true requires Telegram login");
    // The retired admin token neither satisfies the requirement nor breaks startup.
    expect(() => loadConfig({ ...required, WEB_ENABLED: "true", WEB_ADMIN_TOKEN: "old-secret" })).toThrow("WEB_ENABLED=true requires Telegram login");
    expect(loadConfig({ ...required, WEB_ADMIN_TOKEN: "old-secret" })).not.toHaveProperty("WEB_ADMIN_TOKEN");
  });
  it("reads admin Telegram IDs and normalizes the canonical origin", () => {
    const config = loadConfig({ ...required, WEB_ENABLED: "true", WEB_TELEGRAM_CLIENT_ID: "123456", WEB_TELEGRAM_CLIENT_SECRET: "dedicated-oauth-secret", WEB_PUBLIC_URL: "https://chat.example/", BOT_ALLOWED_USER_IDS: "123, 456", WEB_ADMIN_USER_IDS: " 456 " });
    expect(config.WEB_ADMIN_USER_IDS).toEqual([456]);
    expect(config.WEB_PUBLIC_URL).toBe("https://chat.example");
    expect(config).not.toHaveProperty("BOT_ALLOWED_USER_IDS");
    expect(loadConfig(required).WEB_ADMIN_USER_IDS).toEqual([]);
    for (const WEB_ADMIN_USER_IDS of ["0", "@karilaa", "1,", "9007199254740992"]) {
      expect(() => loadConfig({ ...required, WEB_ADMIN_USER_IDS })).toThrow("WEB_ADMIN_USER_IDS");
    }
  });
  it("requires complete dedicated OAuth credentials, never deriving a secret from the bot token", () => {
    const oauth = { ...required, WEB_ENABLED: "true", WEB_TELEGRAM_CLIENT_ID: "123456", WEB_TELEGRAM_CLIENT_SECRET: "dedicated-oauth-secret", WEB_PUBLIC_URL: "https://chat.example" };
    for (const field of ["WEB_TELEGRAM_CLIENT_ID", "WEB_TELEGRAM_CLIENT_SECRET", "WEB_PUBLIC_URL"] as const) {
      expect(() => loadConfig({ ...oauth, [field]: "" })).toThrow("Telegram login requires");
    }
    for (const WEB_PUBLIC_URL of ["http://chat.example", "https://user:pass@chat.example", "https://chat.example/subpath", "https://chat.example?query=1", "https://chat.example/#hash"]) {
      expect(() => loadConfig({ ...oauth, WEB_PUBLIC_URL })).toThrow("WEB_PUBLIC_URL");
    }
    expect(loadConfig({ ...oauth, WEB_PUBLIC_URL: "http://localhost:3000" }).WEB_PUBLIC_URL).toBe("http://localhost:3000");
    expect(loadConfig(required)).not.toHaveProperty("BOT_ALLOWED_USER_IDS");
    expect(loadConfig({ ...required, WEB_TRUSTED_PROXY_IPS: "127.0.0.1, ::1" }).WEB_TRUSTED_PROXY_IPS).toEqual(["127.0.0.1", "::1"]);
    for (const WEB_TRUSTED_PROXY_IPS of ["proxy.example", "127.0.0.0/8", "invalid"]) {
      expect(() => loadConfig({ ...required, WEB_TRUSTED_PROXY_IPS })).toThrow("WEB_TRUSTED_PROXY_IPS");
    }
    for (const BOT_ALLOWED_USER_IDS of ["0", "-1", "1.5", "1,", "1,nope", "9007199254740992"]) {
      expect(loadConfig({ ...required, BOT_ALLOWED_USER_IDS })).not.toHaveProperty("BOT_ALLOWED_USER_IDS");
    }
  });
});

describe("Codex app server configuration", () => {
  it("uses the default prompt cache window and supports disabling idle compaction", () => {
    expect(loadConfig(required)).toMatchObject({ CODEX_IDLE_COMPACTION_MIN_TOKENS: 200_000, CODEX_PROMPT_CACHE_TTL_MS: 1_800_000 });
    expect(loadConfig({ ...required, CODEX_IDLE_COMPACTION_MIN_TOKENS: "0" }).CODEX_IDLE_COMPACTION_MIN_TOKENS).toBe(0);
    expect(() => loadConfig({ ...required, CODEX_PROMPT_CACHE_TTL_MS: "120000" })).toThrow("CODEX_PROMPT_CACHE_TTL_MS");
    expect(() => loadConfig({ ...required, CODEX_IDLE_COMPACTION_MIN_TOKENS: "-1" })).toThrow("CODEX_IDLE_COMPACTION_MIN_TOKENS");
  });

  it("enables interactive questions only on explicit opt-in", () => {
    expect(loadConfig(required).CODEX_QUESTIONS_ENABLED).toBe(false);
    expect(loadConfig({ ...required, CODEX_QUESTIONS_ENABLED: "false" }).CODEX_QUESTIONS_ENABLED).toBe(false);
    expect(loadConfig({ ...required, CODEX_QUESTIONS_ENABLED: "true" }).CODEX_QUESTIONS_ENABLED).toBe(true);
    expect(() => loadConfig({ ...required, CODEX_QUESTIONS_ENABLED: "yes" })).toThrow("CODEX_QUESTIONS_ENABLED");
  });

  it("supports OAuth without auxiliary services and the direct OpenAI fallback", () => {
    const config = loadConfig({ ...required, TAVILY_API_KEY: " ", OPENROUTER_API_KEY: "", OPENAI_API_KEY: "sk-test" });
    expect(config.TAVILY_API_KEY).toBeUndefined();
    expect(config.OPENROUTER_API_KEY).toBeUndefined();
    expect(config.OPENAI_API_KEY).toBe("sk-test");
    expect(config.CODEX_MODEL).toBe("gpt-6.3-astra");
    expect(config.CODEX_TURN_TIMEOUT_MS).toBe(0);
    expect(() => loadConfig({ ...required, CODEX_REASONING_EFFORT: "nonsense" })).toThrow();
  });
});

describe("Codex fast mode configuration", () => {
  it("defaults to disabled and accepts explicit true or false", () => {
    expect(loadConfig(required).CODEX_FAST_MODE).toBe(false);
    expect(loadConfig({ ...required, CODEX_FAST_MODE: "true" }).CODEX_FAST_MODE).toBe(true);
    expect(loadConfig({ ...required, CODEX_FAST_MODE: "false" }).CODEX_FAST_MODE).toBe(false);
  });

  it("rejects invalid boolean values", () => {
    expect(() => loadConfig({ ...required, CODEX_FAST_MODE: "invalid" })).toThrow();
  });
});

describe("Modal configuration", () => {
  it("defaults to 8 cores and 16 GiB and accepts independent sandbox limits", () => {
    expect(loadConfig(required)).toMatchObject({ MODAL_CPU_LIMIT: 8, MODAL_MEMORY_LIMIT_MIB: 16384 });
    expect(loadConfig({ ...required, MODAL_CPU_LIMIT: "2.5" })).toMatchObject({
      MODAL_CPU_LIMIT: 2.5, MODAL_MEMORY_LIMIT_MIB: 16384,
    });
    expect(loadConfig({ ...required, MODAL_MEMORY_LIMIT_MIB: "32768" })).toMatchObject({
      MODAL_CPU_LIMIT: 8, MODAL_MEMORY_LIMIT_MIB: 32768,
    });
    for (const MODAL_CPU_LIMIT of ["0.124", "1.2345", "8 cores", "4294968"]) {
      expect(() => loadConfig({ ...required, MODAL_CPU_LIMIT })).toThrow("MODAL_CPU_LIMIT");
    }
    for (const MODAL_MEMORY_LIMIT_MIB of ["127", "128.5", "16GB", "4294967296"]) {
      expect(() => loadConfig({ ...required, MODAL_MEMORY_LIMIT_MIB })).toThrow("MODAL_MEMORY_LIMIT_MIB");
    }
  });

  it("requires credentials and a prebuilt image", () => {
    for (const field of ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "MODAL_IMAGE_ID"]) {
      for (const value of [undefined, "", " "]) {
        expect(() => loadConfig({ ...required, [field]: value })).toThrow(field);
      }
    }
    expect(() => loadConfig({ ...required, MODAL_IMAGE_ID: "bad" })).toThrow("MODAL_IMAGE_ID");
    expect(loadConfig(required).SANDBOX_DEPLOYMENT_ID).toBe("ai-tg-bot");
    expect(loadConfig({ ...required, SANDBOX_DEPLOYMENT_ID: "custom" }).SANDBOX_DEPLOYMENT_ID).toBe("custom");
  });
});

describe("Browser Use configuration", () => {
  it("enables Browser Use only when an API key is configured", () => {
    const config = loadConfig({
      ...required,
      BROWSER_USE_API_KEY: "secret",
    });
    expect(isBrowserUseConfigured(loadConfig(required))).toBe(false);
    expect(isBrowserUseConfigured(config)).toBe(true);
  });

  it("bounds agent-selectable cloud timeouts", () => {
    expect(() => loadConfig({ ...required, BROWSER_USE_DEFAULT_TIMEOUT_MINUTES: "4" })).toThrow();
    expect(() => loadConfig({ ...required, BROWSER_USE_DEFAULT_TIMEOUT_MINUTES: "241" })).toThrow();
  });
});

describe("agent execution limits", () => {
  const names = ["CODEX_TURN_TIMEOUT_MS"] as const;

  it("keeps a finite recovery grace period for legacy ownerless turns", () => {
    expect(loadConfig({ ...required, LEGACY_TURN_RECOVERY_GRACE_MS: "120000" }).LEGACY_TURN_RECOVERY_GRACE_MS).toBe(120_000);
    for (const value of ["0", "-1", "1.5", "Infinity", "invalid"]) {
      expect(() => loadConfig({ ...required, LEGACY_TURN_RECOVERY_GRACE_MS: value })).toThrow();
    }
  });

  it.each(names)("accepts a positive cap or explicit unlimited value for %s", (name) => {
    expect(loadConfig({ ...required, [name]: "17" })[name]).toBe(17);
    expect(loadConfig({ ...required, [name]: "0" })[name]).toBe(0);
  });

  it.each(names)("rejects invalid values for %s", (name) => {
    for (const value of ["-1", "1.5", "Infinity", "invalid"]) {
      expect(() => loadConfig({ ...required, [name]: value })).toThrow();
    }
  });
});

describe("transcription configuration", () => {
  it("parses the configured transcription model and timeout", () => {
    expect(loadConfig({ ...required, OPENROUTER_TRANSCRIPTION_MODEL: "vendor/stt", TRANSCRIPTION_TIMEOUT_MS: "60000" }))
      .toMatchObject({ OPENROUTER_TRANSCRIPTION_MODEL: "vendor/stt", TRANSCRIPTION_TIMEOUT_MS: 60_000 });
  });

  it("rejects an empty model and unbounded timeout", () => {
    expect(() => loadConfig({ ...required, OPENROUTER_TRANSCRIPTION_MODEL: " " })).toThrow();
    expect(() => loadConfig({ ...required, TRANSCRIPTION_TIMEOUT_MS: "0" })).toThrow();
  });
});

describe("global OptMem configuration", () => {
  it("parses memory budgets from the environment", () => {
    expect(loadConfig({ ...required, OPTMEM_WAKE_LINES: "128", OPTMEM_ENTRY_CHARS: "120", OPTMEM_PART_CHARS: "12000", OPTMEM_PART_LINES: "100" }))
      .toMatchObject({ OPTMEM_WAKE_LINES: 128, OPTMEM_ENTRY_CHARS: 120, OPTMEM_PART_CHARS: 12000, OPTMEM_PART_LINES: 100 });
  });
  it("rejects invalid budgets and notes above the original byte limit", () => {
    for (const key of ["OPTMEM_WAKE_LINES", "OPTMEM_ENTRY_CHARS", "OPTMEM_PART_CHARS", "OPTMEM_PART_LINES"]) {
      for (const value of ["", "0", "-1", "1.5", "NaN", "9007199254740992"]) {
        expect(() => loadConfig({ ...required, [key]: value })).toThrow(key);
      }
    }
    expect(() => loadConfig({ ...required, OPTMEM_ENTRY_CHARS: "281" })).toThrow("OPTMEM_ENTRY_CHARS");
  });
});

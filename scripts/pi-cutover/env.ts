import { readFile, writeFile } from "node:fs/promises";
import { parseArgs, parseEnv } from "node:util";
import { loadConfig } from "../../src/config.js";

const obsolete = new Set([
  "SANDBOX_PROVIDER", "E2B_DEPLOYMENT_ID",
  "MODEL_CONTEXT_TOKENS", "CODEX_SERVER_COMPACTION", "WEB_SEARCH_PROVIDER", "CODEX_WEB_SEARCH_MODE",
  "OPENROUTER_MAIN_MODEL", "OPENROUTER_HELPER_MODEL", "OPENROUTER_IMAGE_MODEL", "IMAGE_TIMEOUT_MS",
]);

/** Preserve comments, quoting and secret references exactly. Fail closed on ambiguous assignments. */
export function planEnvironment(source: string, image?: string) {
  const env = parseEnv(source);
  const seen = new Set<string>();
  const remove: string[] = [];
  const lines: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*(?:#|$)/.test(line)) { lines.push(line); continue; }
    const key = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (!key || seen.has(key) || !(key in env) || parseEnv(line)[key] !== env[key]) {
      throw new Error("Expected a flat dotenv export with one assignment per key. Check duplicates and multiline values.");
    }
    seen.add(key);
    if (key.startsWith("PI_") || obsolete.has(key)) remove.push(key);
    else if (key !== "MODAL_IMAGE_ID") lines.push(line);
  }
  if (image && (!/^im-[a-zA-Z0-9_-]+$/.test(image) || image === env.MODAL_IMAGE_ID)) {
    throw new Error("Supply a different im- ID from the new Modal build.");
  }
  const updates: Record<string, string> = {};
  if (!("CODEX_AUTH_DIR" in env)) updates.CODEX_AUTH_DIR = "/app/data/codex";
  if (!("CODEX_REASONING_EFFORT" in env) && env.PI_THINKING_LEVEL) {
    const level = env.PI_THINKING_LEVEL;
    if (level === "max") throw new Error("Choose CODEX_REASONING_EFFORT explicitly for Pi max.");
    updates.CODEX_REASONING_EFFORT = level === "off" ? "minimal" : level;
  }
  if (!("CODEX_TURN_TIMEOUT_MS" in env) && env.PI_TURN_TIMEOUT_MS) updates.CODEX_TURN_TIMEOUT_MS = env.PI_TURN_TIMEOUT_MS;
  if (image) updates.MODAL_IMAGE_ID = image;
  const result = [...lines, ...Object.entries(updates).map(([key, value]) => key + "=" + value)].join("\n") + "\n";
  const candidate = parseEnv(result);
  let config;
  try {
    config = loadConfig({ ...candidate, MODAL_IMAGE_ID: image ?? "im-preview" });
  } catch (error) {
    // Schema errors may include the rejected value. Report field names only.
    const issues = (error as { issues?: { path: string[] }[] }).issues;
    throw new Error("Invalid target settings. Check " + (issues?.map(i => i.path.join(".")).join(", ") || "dotenv format"));
  }
  if (!image) updates.MODAL_IMAGE_ID = "<new build required>";
  return {
    result, report: {
      remove, updates, apiKeyPresent: Boolean(config.OPENAI_API_KEY),
      adminLoginEnabled: config.WEB_ENABLED && config.WEB_ADMIN_USER_IDS.length > 0,
      audioKeyPresent: Boolean(config.OPENROUTER_API_KEY),
      memoryWakeLines: config.OPTMEM_WAKE_LINES,
    },
  };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { input: { type: "string" }, image: { type: "string" }, out: { type: "string" } } });
    if (!values.input || (values.out && !values.image)) {
      throw new Error("Usage: bun scripts/pi-cutover/env.ts --input OLD.env [--image im-NEW --out NEW.env]");
    }
    const plan = planEnvironment(await readFile(values.input, "utf8"), values.image);
    console.log(JSON.stringify(plan.report, null, 2));
    if (values.out) await writeFile(values.out, plan.result, { flag: "wx", mode: 0o600 });
  } catch (error) {
    console.error(error instanceof Error && !("code" in error) ? error.message : "Check arguments, input access and that the output does not exist.");
    process.exitCode = 1;
  }
}

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { audit, rehearse } from "../scripts/pi-cutover/audit.js";
import { planEnvironment } from "../scripts/pi-cutover/env.js";
import { AccessControl } from "../src/access/control.js";
import { createDatabase } from "../src/db/index.js";
import { createRepos } from "../src/db/repos/index.js";

const env = [
  'BOT_TOKEN="private#token"', "MODAL_TOKEN_ID=private", "MODAL_TOKEN_SECRET=private",
  "MODAL_IMAGE_ID=im-old", "MODAL_ENVIRONMENT=main", "SANDBOX_DEPLOYMENT_ID=prod",
  "DB_URL=sqlite:/app/data/bot-modal-v231.db", "FILE_STORAGE_PATH=/app/data/files",
  "PI_CODING_AGENT_DIR=/app/data/pi", "PI_THINKING_LEVEL=medium", "PI_TURN_TIMEOUT_MS=10000",
  "E2B_DEPLOYMENT_ID=prod", "SANDBOX_PROVIDER=modal", "OPENROUTER_API_KEY=private",
].join("\n");

it("previews only the settings delta and preserves secret quoting and storage identity", () => {
  const { report, result } = planEnvironment(env, "im-new");
  expect(JSON.stringify(report)).not.toContain("private");
  expect(result).toContain('BOT_TOKEN="private#token"');
  expect(parseEnv(result)).toEqual({
    BOT_TOKEN: "private#token", MODAL_TOKEN_ID: "private", MODAL_TOKEN_SECRET: "private",
    MODAL_IMAGE_ID: "im-new", MODAL_ENVIRONMENT: "main", SANDBOX_DEPLOYMENT_ID: "prod",
    DB_URL: "sqlite:/app/data/bot-modal-v231.db", FILE_STORAGE_PATH: "/app/data/files",
    CODEX_AUTH_DIR: "/app/data/codex", CODEX_REASONING_EFFORT: "medium", CODEX_TURN_TIMEOUT_MS: "10000",
    OPENROUTER_API_KEY: "private",
  });
  expect(() => planEnvironment(env, "im-old")).toThrow("different");
  expect(() => planEnvironment(env + "\nBOT_TOKEN=private")).toThrow("duplicates");
  expect(() => planEnvironment(env + "\nCODEX_FAST_MODE=private")).toThrow("CODEX_FAST_MODE");
});

it("rehearses only on a copy and keeps a scheduled Pi thread searchable and runnable exactly once", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "test-pi-cutover-"));
  const file = path.join(directory, "test.db");
  const open = () => createDatabase({ DB_URL: "sqlite:" + file });
  let db = open();
  try {
    await db.initialize();
    let repos = createRepos(db.db, db.search);
    await repos.users.ensure({ tgId: 42 });
    await new AccessControl(db.db).initialize();
    const thread = await repos.threads.activeForUserTopic(42, null);
    await db.db.execute(sql`update threads set pi_session_file = 'old.jsonl', pi_session_id = 'old'`);
    const old = await repos.messages.insert({ threadId: thread.id, role: "assistant", textPlain: "oldcanary", content: {} });
    const now = Date.now();
    const schedule = await repos.schedules.create(42, { threadId: thread.id, title: "Check", prompt: "Look up oldcanary",
      intervalMinutes: 60, nextRunAt: now + 3600000 }, now);
    // Remove the additions since v2.4.1 to exercise the actual startup migration.
    for (const statement of [
      "drop table telegram_question_updates", "drop index turn_runs_idle_compaction_idx",
      "alter table turn_runs drop column idle_compaction_expires_at", "alter table messages drop column codex_turn_id",
      "alter table threads drop column codex_thread_id", "alter table threads drop column codex_memory_revision",
      "alter table browser_use_profiles drop column session_timeout_at", "alter table browser_use_profiles drop column session_id",
    ]) await db.db.execute(sql.raw(statement));
    await db.destroy();
    const original = await readFile(file);
    expect(await rehearse(file, "prod", "app")).toMatchObject({
      problems: [], legacy: 1, indexed: 1, native: { chats: 0 }, schedules: { enabled: 1, blocked: 0 },
    });
    expect((await readFile(file)).equals(original)).toBe(true);
    db = open();
    await db.initialize();
    repos = createRepos(db.db, db.search);
    expect(await repos.schedules.list(42)).toEqual([schedule]);
    expect(await db.search.searchMessages([thread.id], "oldcanary", 10)).toMatchObject([{ id: old.id }]);
    expect(await repos.schedules.enqueue(42, schedule.id, schedule.nextRunAt)).toMatchObject({ threadId: thread.id });
    expect(await repos.schedules.enqueue(42, schedule.id, schedule.nextRunAt)).toBeNull();
    const check = await audit(file, "after", "prod", "app");
    expect(check.unfinished).toBe(1);
    expect(check.problems).toContain("Drain active turns and operations");
    expect(check.schedules.nextDue).toBe(new Date(schedule.nextRunAt + 3600000).toISOString());
  } finally {
    await db.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

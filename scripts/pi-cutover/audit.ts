import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { stat, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import type { SQL } from "drizzle-orm";
import { CodexCredentials } from "../../src/codex/credentials.js";
import { createDatabase } from "../../src/db/index.js";
import type { SqlExecutor } from "../../src/db/sql.js";
import { inspect } from "./check.js";

function reader(file: string) {
  const sqlite = new DatabaseSync(file, { readOnly: true });
  const dialect = new SQLiteSyncDialect();
  const deny = async (): Promise<never> => { throw new Error("Read-only audit"); };
  const db: SqlExecutor = {
    dialect: "sqlite", execute: deny, transaction: deny, destroy: async () => sqlite.close(),
    query: async <T extends object>(statement: SQL) => {
      const { sql, params } = dialect.sqlToQuery(statement);
      return sqlite.prepare(sql).all(...params as SQLInputValue[]) as T[];
    },
  };
  return { sqlite, db };
}

export async function audit(file: string, phase: "before" | "after", deployment: string, app: string) {
  const { sqlite, db } = reader(file);
  try {
    sqlite.exec("pragma query_only=on; begin");
    const report = await inspect(db, deployment, app, phase);
    if (sqlite.prepare("pragma quick_check").get()?.quick_check !== "ok") report.problems.push("SQLite quick_check failed");
    if (sqlite.prepare("pragma foreign_key_check").get()) report.problems.push("Invalid foreign keys");
    return report;
  } finally { await db.destroy(); }
}

// Compare pre-existing data on the isolated copy. Never export transcript or schedule contents.
function fingerprint(file: string) {
  const sqlite = new DatabaseSync(file, { readOnly: true });
  const hash = createHash("sha256");
  try {
    for (const query of [
      "select id,user_id,parent_thread_id,fork_point_message_id,pi_session_id,pi_session_file from threads order by id",
      "select id,thread_id,role,text_plain,content_json,pi_entry_id from messages order by id",
      "select * from messages_fts order by rowid",
      "select * from chunks_fts order by rowid",
      "select * from chat_schedules order by id",
      "select * from files order by id",
      "select * from file_sources order by id",
      "select * from message_files order by message_id,file_id",
      "select * from modal_user_volumes order by deployment_id,user_id",
      "select * from modal_workspaces order by deployment_id,thread_id",
    ]) {
      hash.update(query);
      for (const row of sqlite.prepare(query).iterate()) hash.update(JSON.stringify(row)).update("\n");
    }
    return hash.digest("hex");
  } finally { sqlite.close(); }
}

// Only accept a standalone SQLite backup. Never initialize a database supplied by the operator.
export async function rehearse(backup: string, deployment: string, app: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "pi-rehearsal-"));
  const file = path.join(directory, "copy.db");
  try {
    for (const suffix of ["-wal", "-journal"]) {
      const sidecar = await stat(backup + suffix).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (sidecar?.size) throw new Error("Use the standalone SQLite backup");
    }
    await copyFile(backup, file);
    const before = await audit(file, "before", deployment, app);
    if (before.problems.length) throw new Error("Resolve preflight issues before rehearsing");
    const original = fingerprint(file);
    // The UUID migration on pre-v2 databases can write to external Pi paths.
    // inspect() requires its completion marker before we call initialize().
    const copy = createDatabase({ DB_URL: "sqlite:" + file });
    try {
      await copy.initialize();
      await copy.initialize();
    } finally { await copy.destroy(); }
    const after = await audit(file, "after", deployment, app);
    if (!isDeepStrictEqual(before, { ...after, native: undefined }) || original !== fingerprint(file)) {
      throw new Error("Stored history, schedules, files or workspace bindings changed during rehearsal");
    }
    return after;
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function main() {
  const [phase, backup] = process.argv.slice(2);
  const deployment = process.env.SANDBOX_DEPLOYMENT_ID ?? "ai-tg-bot";
  const app = process.env.MODAL_APP_NAME ?? "ai-tg-bot";
  if (phase === "rehearse" && backup) return rehearse(backup, deployment, app);
  if (phase !== "before" && phase !== "after") throw new Error("Expected before, after or rehearse BACKUP");
  const file = path.resolve((process.env.DB_URL ?? "").replace(/^sqlite:/, ""));
  if (file !== "/app/data/bot-modal-v231.db" || process.env.FILE_STORAGE_PATH !== "/app/data/files") {
    throw new Error("Unexpected database or attachment path");
  }
  const report = await audit(file, phase, deployment, app);
  const auth = await new CodexCredentials({
    CODEX_AUTH_DIR: process.env.CODEX_AUTH_DIR || "/app/data/codex",
    CODEX_AUTH_FILE: process.env.CODEX_AUTH_FILE || undefined,
  }).status();
  const apiKeyPresent = !!process.env.OPENAI_API_KEY?.trim();
  if (phase === "after") {
    if (auth !== "available" && !apiKeyPresent) report.problems.push("Complete Codex sign-in");
    if (!report.native?.checkpoints) report.problems.push("Verify a successful Codex reply");
    if (report.legacy && !report.native?.continued) report.problems.push("Continue an existing Pi chat for the smoke test");
  }
  return { ...report, auth, apiKeyPresent };
}

if (import.meta.main) {
  try {
    const result = await main();
    console.log(JSON.stringify(result, null, 2));
    if (result.problems.length) process.exitCode = 2;
  } catch (error) {
    console.error("Audit failed.", error instanceof Error ? error.message : "Check the database and arguments.");
    process.exitCode = 1;
  }
}

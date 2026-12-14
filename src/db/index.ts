import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { type SQL } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { drizzle as drizzlePg } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { AppConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { initializeSchema } from "./schema.js";
import { createTextSearch, type TextSearch } from "./search.js";
import { normalizeRows, type SqlExecutor } from "./sql.js";
import type { DialectName } from "./types.js";

export interface AppDatabase {
  db: SqlExecutor;
  dialect: DialectName;
  search: TextSearch;
  initialize(): Promise<void>;
  destroy(): Promise<void>;
}

export function createDatabase(config: Pick<AppConfig, "DB_URL">, logger?: Logger, options: { readOnly?: boolean } = {}): AppDatabase {
  const dialect = config.DB_URL.startsWith("postgres://") || config.DB_URL.startsWith("postgresql://")
    ? "postgres"
    : "sqlite";
  logger?.debug("creating database connection", { dialect });

  let db: SqlExecutor;
  if (dialect === "sqlite") {
    const target = config.DB_URL.replace(/^sqlite:/, "");
    const sqlitePath = target === ":memory:" ? ":memory:" : path.resolve(target);
    if (!options.readOnly && sqlitePath !== ":memory:") fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
    logger?.debug("opening sqlite database", { path: sqlitePath });
    // Bun's node:sqlite implementation supports the Unicode search function.
    const sqlite = new DatabaseSync(sqlitePath, { readOnly: options.readOnly ?? false });
    if (options.readOnly) sqlite.exec("pragma query_only = on");
    // Yield while another process/connection holds the writer lock. A blocking
    // busy timeout would prevent another connection in this process from committing.
    sqlite.exec("pragma busy_timeout = 0");
    const retryBusy = async <T>(operation: () => T): Promise<T> => {
      const deadline = Date.now() + 30_000;
      while (true) {
        try { return operation(); }
        catch (error) {
          const busy = error instanceof Error && (("errcode" in error && error.errcode === 5)
            || ("code" in error && error.code === "SQLITE_BUSY"));
          if (!busy || Date.now() >= deadline) throw error;
          await delay(10);
        }
      }
    };
    const sqliteDialect = new SQLiteSyncDialect();
    sqlite.function("unicode_lower", { deterministic: true }, (value) => String(value).toLowerCase());
    let operationTail = Promise.resolve();
    const withLock = async <T>(operation: () => Promise<T>): Promise<T> => {
      const previous = operationTail;
      let release!: () => void;
      operationTail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await operation();
      } finally {
        release();
      }
    };
    const rawQuery = async <T extends object>(statement: SQL): Promise<T[]> => {
      const query = sqliteDialect.sqlToQuery(statement);
      return retryBusy(() => normalizeRows(sqlite.prepare(query.sql).all(...query.params as SQLInputValue[]) as T[]));
    };
    const rawExecute = async (statement: SQL): Promise<void> => {
      const query = sqliteDialect.sqlToQuery(statement);
      await retryBusy(() => sqlite.prepare(query.sql).run(...query.params as SQLInputValue[]));
    };
    let transactionExecutor: SqlExecutor;
    transactionExecutor = {
      dialect,
      query: rawQuery,
      execute: rawExecute,
      // Nested repository transactions share the already-exclusive outer
      // transaction. A nested failure still rolls back the outer work.
      transaction: async <T>(callback: (tx: SqlExecutor) => Promise<T>) => callback(transactionExecutor),
      destroy: async () => undefined,
    };
    const sqliteExecutor: SqlExecutor = {
      dialect,
      query: <T extends object>(statement: SQL) => withLock(() => rawQuery<T>(statement)),
      execute: (statement: SQL) => withLock(() => rawExecute(statement)),
      transaction: async <T>(callback: (tx: SqlExecutor) => Promise<T>, options?: { rebuildSqliteTables: boolean }) => {
        return withLock(async () => {
          const rebuild = options?.rebuildSqliteTables === true;
          if (rebuild) sqlite.exec("pragma foreign_keys = off");
          let started = false;
          try {
            await retryBusy(() => sqlite.exec("begin immediate"));
            started = true;
            const result = await callback(transactionExecutor);
            if (rebuild && sqlite.prepare("pragma foreign_key_check").all().length) {
              throw new Error("Database migration would leave invalid foreign keys");
            }
            sqlite.exec("commit");
            return result;
          } catch (error) {
            if (started) sqlite.exec("rollback");
            throw error;
          } finally {
            if (rebuild) sqlite.exec("pragma foreign_keys = on");
          }
        });
      },
      destroy: () => withLock(async () => {
        logger?.debug("closing sqlite database");
        if (sqlite.isOpen) sqlite.close();
      }),
    };
    db = sqliteExecutor;
  } else {
    pg.types.setTypeParser(20, (value) => Number(value));
    logger?.debug("opening postgres database");
    const postgres = drizzlePg(new pg.Pool({ connectionString: config.DB_URL,
      ...(options.readOnly ? { options: "-c default_transaction_read_only=on" } : {}),
    }));
    db = postgresExecutor(postgres as unknown as PgDrizzleExecutor, async () => {
      logger?.debug("closing postgres database");
      await postgres.$client.end();
    });
  }

  return {
    db,
    dialect,
    search: createTextSearch(db, dialect),
    initialize: async () => {
      logger?.debug("database initialization starting", { dialect });
      await initializeSchema(db, dialect);
      logger?.info("database initialized", { dialect });
    },
    destroy: async () => {
      logger?.debug("database destroy starting", { dialect });
      await db.destroy();
      logger?.debug("database destroy complete", { dialect });
    },
  };
}

interface PgDrizzleExecutor {
  execute(statement: SQL): Promise<{ rows: unknown[] }>;
  transaction<T>(callback: (tx: PgDrizzleExecutor) => Promise<T>): Promise<T>;
}

function postgresExecutor(client: PgDrizzleExecutor, destroy: () => Promise<void> = async () => undefined): SqlExecutor {
  return {
    dialect: "postgres",
    query: async <T extends object>(statement: SQL) => {
      const result = await client.execute(statement);
      return normalizeRows(result.rows as T[]);
    },
    execute: async (statement: SQL) => {
      await client.execute(statement);
    },
    transaction: async <T>(callback: (tx: SqlExecutor) => Promise<T>) =>
      client.transaction(async (tx) => callback(postgresExecutor(tx))),
    destroy,
  };
}

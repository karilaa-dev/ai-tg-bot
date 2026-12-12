import { sql } from "drizzle-orm";
import { valueList, type SqlExecutor } from "./sql.js";
import type { DialectName } from "./types.js";

const SNIPPET_MAX_WORDS = 24;

interface SearchHit {
  id: number;
  snippet: string;
  // sqlite bm25: lower rank is better (ordered asc); pg ts_rank: higher is better (ordered desc).
  // Consumers must treat rank as opaque per dialect and rely on the returned ordering.
  rank: number;
}

export interface TextSearch {
  indexMessage(id: number, threadId: string, text: string): Promise<void>;
  indexChunk(id: number, fileId: string, text: string): Promise<void>;
  removeMessage(id: number): Promise<void>;
  removeChunksForFile(fileId: string): Promise<void>;
  searchMessages(threadIds: string[], q: string, limit: number, scopes?: MessageSearchScope[]): Promise<SearchHit[]>;
  searchChunks(fileIds: string[], q: string, limit: number): Promise<SearchHit[]>;
}

export interface MessageSearchScope {
  threadId: string;
  maxMessageId?: number;
  priorResultIds?: number[];
}

interface SearchTarget {
  sqliteTable: string;
  pgTable: string;
  idColumn: string;
  scopeColumn: string;
}

const TARGETS = {
  message: { sqliteTable: "messages_fts", pgTable: "message_search", idColumn: "message_id", scopeColumn: "thread_id" },
  chunk: { sqliteTable: "chunks_fts", pgTable: "chunk_search", idColumn: "chunk_id", scopeColumn: "file_id" },
} satisfies Record<string, SearchTarget>;

export function createTextSearch(db: SqlExecutor, dialect: DialectName): TextSearch {
  return dialect === "sqlite" ? new SqliteTextSearch(db) : new PgTextSearch(db);
}

class SqliteTextSearch implements TextSearch {
  constructor(private readonly db: SqlExecutor) {}

  indexMessage(id: number, threadId: string, text: string): Promise<void> {
    return this.index(TARGETS.message, id, threadId, text);
  }

  indexChunk(id: number, fileId: string, text: string): Promise<void> {
    return this.index(TARGETS.chunk, id, fileId, text);
  }

  removeMessage(id: number): Promise<void> {
    return this.removeById(TARGETS.message, id);
  }

  removeChunksForFile(fileId: string): Promise<void> {
    return this.removeByScope(TARGETS.chunk, fileId);
  }

  searchMessages(threadIds: string[], q: string, limit: number, scopes?: MessageSearchScope[]): Promise<SearchHit[]> {
    return this.search(TARGETS.message, threadIds, q, limit, scopes);
  }

  searchChunks(fileIds: string[], q: string, limit: number): Promise<SearchHit[]> {
    return this.search(TARGETS.chunk, fileIds, q, limit);
  }

  private async index(target: SearchTarget, id: number, scopeId: string, text: string): Promise<void> {
    const table = sql.raw(target.sqliteTable);
    const idColumn = sql.raw(target.idColumn);
    const scopeColumn = sql.raw(target.scopeColumn);
    await this.db.execute(sql`delete from ${table} where ${idColumn} = ${id}`);
    if (text.trim()) {
      await this.db.execute(sql`insert into ${table}(text, ${idColumn}, ${scopeColumn}) values (${text}, ${id}, ${scopeId})`);
    }
  }

  private async removeById(target: SearchTarget, id: number): Promise<void> {
    const table = sql.raw(target.sqliteTable);
    const idColumn = sql.raw(target.idColumn);
    await this.db.execute(sql`delete from ${table} where ${idColumn} = ${id}`);
  }

  private async removeByScope(target: SearchTarget, scopeId: string): Promise<void> {
    const table = sql.raw(target.sqliteTable);
    const scopeColumn = sql.raw(target.scopeColumn);
    await this.db.execute(sql`delete from ${table} where ${scopeColumn} = ${scopeId}`);
  }

  private search(
    target: SearchTarget,
    scopeIds: string[],
    q: string,
    limit: number,
    scopes?: MessageSearchScope[],
  ): Promise<SearchHit[]> {
    if (!scopeIds.length || scopes?.length === 0 || !q.trim()) return Promise.resolve([]);
    const query = literalSearchQuery(q);
    const table = sql.raw(target.sqliteTable);
    const idColumn = sql.raw(target.idColumn);
    const scopeColumn = sql.raw(target.scopeColumn);
    return this.db.query<SearchHit>(sql`
      select ${idColumn} as id, snippet(${table}, 0, '<b>', '</b>', '...', ${sql.raw(String(SNIPPET_MAX_WORDS))}) as snippet, bm25(${table}) as rank
      from ${table}
      where ${table} match ${query}
        and ${messageScopePredicate(scopeColumn, idColumn, scopeIds, scopes)}
      order by rank
      limit ${limit}
    `);
  }
}

class PgTextSearch implements TextSearch {
  constructor(private readonly db: SqlExecutor) {}

  indexMessage(id: number, threadId: string, text: string): Promise<void> {
    return this.index(TARGETS.message, id, threadId, text);
  }

  indexChunk(id: number, fileId: string, text: string): Promise<void> {
    return this.index(TARGETS.chunk, id, fileId, text);
  }

  removeMessage(id: number): Promise<void> {
    return this.removeById(TARGETS.message, id);
  }

  removeChunksForFile(fileId: string): Promise<void> {
    return this.removeByScope(TARGETS.chunk, fileId);
  }

  searchMessages(threadIds: string[], q: string, limit: number, scopes?: MessageSearchScope[]): Promise<SearchHit[]> {
    return this.search(TARGETS.message, threadIds, q, limit, scopes);
  }

  searchChunks(fileIds: string[], q: string, limit: number): Promise<SearchHit[]> {
    return this.search(TARGETS.chunk, fileIds, q, limit);
  }

  private async index(target: SearchTarget, id: number, scopeId: string, text: string): Promise<void> {
    const table = sql.raw(target.pgTable);
    const idColumn = sql.raw(target.idColumn);
    const scopeColumn = sql.raw(target.scopeColumn);
    await this.db.execute(sql`
      insert into ${table}(${idColumn}, ${scopeColumn}, text, ts)
      values (${id}, ${scopeId}, ${text}, to_tsvector('simple', ${text}))
      on conflict (${idColumn}) do update set
        ${scopeColumn} = excluded.${scopeColumn},
        text = excluded.text,
        ts = excluded.ts
    `);
  }

  private async removeById(target: SearchTarget, id: number): Promise<void> {
    const table = sql.raw(target.pgTable);
    const idColumn = sql.raw(target.idColumn);
    await this.db.execute(sql`delete from ${table} where ${idColumn} = ${id}`);
  }

  private async removeByScope(target: SearchTarget, scopeId: string): Promise<void> {
    const table = sql.raw(target.pgTable);
    const scopeColumn = sql.raw(target.scopeColumn);
    await this.db.execute(sql`delete from ${table} where ${scopeColumn} = ${scopeId}`);
  }

  private search(
    target: SearchTarget,
    scopeIds: string[],
    q: string,
    limit: number,
    scopes?: MessageSearchScope[],
  ): Promise<SearchHit[]> {
    if (!scopeIds.length || scopes?.length === 0 || !q.trim()) return Promise.resolve([]);
    const table = sql.raw(target.pgTable);
    const idColumn = sql.raw(target.idColumn);
    const scopeColumn = sql.raw(target.scopeColumn);
    const maxWords = sql.raw(`'MaxWords=${SNIPPET_MAX_WORDS}'`);
    const query = literalSearchQuery(q);
    return this.db.query<SearchHit>(sql`
      select ${idColumn} as id,
             ts_headline('simple', text, websearch_to_tsquery('simple', ${query}), ${maxWords}) as snippet,
             ts_rank(ts, websearch_to_tsquery('simple', ${query})) as rank
      from ${table}
      where ${messageScopePredicate(scopeColumn, idColumn, scopeIds, scopes)}
        and ts @@ websearch_to_tsquery('simple', ${query})
      order by rank desc
      limit ${limit}
    `);
  }
}

export function messageScopePredicate(
  scopeColumn: ReturnType<typeof sql.raw>,
  idColumn: ReturnType<typeof sql.raw>,
  scopeIds: string[],
  scopes?: MessageSearchScope[],
) {
  if (!scopes) return sql`${scopeColumn} in (${valueList(scopeIds)})`;
  const allowedThreadIds = new Set(scopeIds);
  const effectiveScopes = scopes.filter((scope) => allowedThreadIds.has(scope.threadId));
  if (!effectiveScopes.length) return sql`1 = 0`;
  const predicates = effectiveScopes.map(scope => {
    if (scope.maxMessageId === undefined) return sql`(${scopeColumn} = ${scope.threadId})`;
    const beforeCutoff = sql`${idColumn} <= ${scope.maxMessageId}`;
    const visible = scope.priorResultIds?.length
      ? sql`(${beforeCutoff} or ${idColumn} in (${valueList(scope.priorResultIds)}))`
      : beforeCutoff;
    return sql`(${scopeColumn} = ${scope.threadId} and ${visible})`;
  });
  return sql`(${sql.join(predicates, sql` or `)})`;
}

// Both engines search literal whitespace-separated terms with OR semantics.
function literalSearchQuery(q: string): string {
  const terms = q
    .split(/\s+/)
    .map((term) => term.trim().replace(/"/g, '""'))
    .filter(Boolean)
    .map((term) => `"${term}"`);
  return terms.join(" OR ");
}

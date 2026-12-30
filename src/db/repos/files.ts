import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { insertReturning, queryOne, valueList, type SqlExecutor } from "../sql.js";
import { createTextSearch, messageScopePredicate, type MessageSearchScope, type TextSearch } from "../search.js";
import type {
  FileChunkRow,
  FileRow,
  FileSourceRow,
  StoredFileType,
  TelegramFileRefRow,
} from "../types.js";
import type { ChatFileSource } from "../../files/source.js";

type FileMetadata = Pick<FileRow, "id" | "name" | "type" | "thread_id" | "message_id" | "mime_type" | "summary">;

export class FilesRepo {
  constructor(
    private readonly db: SqlExecutor,
    private readonly search: TextSearch,
  ) {}

  async insertFile(input: {
    userId: number;
    threadId: string;
    messageId?: number | null;
    requireMessage?: boolean;
    type: StoredFileType;
    contentSha256?: string | null;
    mimeType?: string | null;
    extractionStatus?: FileRow["extraction_status"];
    name: string;
    size: number;
    contentMd?: string | null;
    summary?: string | null;
    outline?: unknown;
    isInline: boolean;
  }): Promise<FileRow> {
    return insertReturning<FileRow>(
      this.db,
      sql`
        insert into files(id, user_id, thread_id, message_id, requires_message, type, content_sha256, mime_type, extraction_status, name, size, content_md, summary, outline_json, is_inline, created_at)
        values (
          ${randomUUID()},
          ${input.userId},
          ${input.threadId},
          ${input.messageId ?? null},
          ${input.requireMessage ? 1 : 0},
          ${input.type},
          ${input.contentSha256 ?? null},
          ${input.mimeType ?? null},
          ${input.extractionStatus ?? "ready"},
          ${input.name},
          ${input.size},
          ${input.contentMd ?? null},
          ${input.summary ?? null},
          ${input.outline ? JSON.stringify(input.outline) : null},
          ${input.isInline ? 1 : 0},
          ${Date.now()}
        )
        returning *
      `,
    );
  }

  async insertChunk(input: { fileId: string; idx: number; headingPath?: string | null; content: string }): Promise<FileChunkRow> {
    const inserted = await insertReturning<FileChunkRow>(
      this.db,
      sql`
        insert into file_chunks(file_id, idx, heading_path, content, created_at)
        values (${input.fileId}, ${input.idx}, ${input.headingPath ?? null}, ${input.content}, ${Date.now()})
        returning *
      `,
    );
    await this.search.indexChunk(inserted.id, input.fileId, input.content);
    return inserted;
  }

  async get(fileId: string, scopes?: MessageSearchScope[]): Promise<FileRow | undefined> {
    const file = await queryOne<FileRow>(this.db, sql`select * from files where id = ${fileId}`);
    return file && scopes ? (await this.scopedNames([file], scopes))[0] : file;
  }

  findBySource(source: Pick<ChatFileSource, "transport" | "connectionKey" | "remoteKey">): Promise<FileRow | undefined> {
    return queryOne<FileRow>(
      this.db,
      sql`
        select distinct f.*
        from files f
        join file_sources s on s.file_id = f.id
        where s.transport = ${source.transport}
          and s.connection_key = ${source.connectionKey}
          and s.remote_key = ${source.remoteKey}
        order by f.created_at asc, f.id asc
        limit 1
      `,
    );
  }

  findByContentHash(
    hash: string,
    input: { type: StoredFileType; size: number },
  ): Promise<FileRow | undefined> {
    return queryOne<FileRow>(
      this.db,
      sql`
        select *
        from files
        where content_sha256 = ${hash}
          and type = ${input.type}
          and size = ${input.size}
          and extraction_status in ('ready', 'source_only')
        order by created_at asc, id asc
        limit 1
      `,
    );
  }

  listForMessage(messageId: number): Promise<FileRow[]> {
    return this.listForMessages([messageId]);
  }

  async listForMessages(messageIds: number[]): Promise<FileRow[]> {
    if (!messageIds.length) return [];
    const files = await this.db.query<FileRow>(sql`
      select distinct f.*
      from files f
      left join message_files mf on mf.file_id = f.id
      where mf.message_id in (${valueList(messageIds)})
         or f.message_id in (${valueList(messageIds)})
      order by f.created_at asc, f.id asc
    `);
    const messages = await this.db.query<{ id: number; thread_id: string }>(sql`
      select id, thread_id from messages where id in (${valueList(messageIds)})
    `);
    const messageThreads = new Map(messages.map(message => [message.id, message.thread_id]));
    return this.projectNames(files, sql`m.id in (${valueList(messageIds)})`, file =>
      file.message_id !== null && messageThreads.get(file.message_id) === file.thread_id);
  }

  async listVisibleIds(scopes: MessageSearchScope[], includeUnattachedInbound: boolean): Promise<string[]> {
    if (!scopes.length) return [];
    const threadIds = scopes.map((scope) => scope.threadId);
    const visibleMessage = messageScopePredicate(sql`m.thread_id`, sql`m.id`, threadIds, scopes);
    const rows = await this.db.query<{ id: string }>(sql`
      select id from (
        select f.id, f.created_at, 1 as attached
        from files f join messages m on m.id = f.message_id
        where ${visibleMessage}
        union
        select mf.file_id as id, f.created_at, 1 as attached
        from message_files mf join messages m on m.id = mf.message_id join files f on f.id = mf.file_id
        where ${visibleMessage}
        union all
        select f.id, f.created_at, 0 as attached
        from files f
        where f.message_id is null and f.thread_id = ${scopes.at(-1)!.threadId}
          and f.requires_message = 0
          and not exists (select 1 from message_files mf where mf.file_id = f.id)
          and (${includeUnattachedInbound ? 1 : 0} = 1 or not (
            exists (select 1 from telegram_file_refs r where r.file_id = f.id and r.direction = 'inbound')
            or exists (select 1 from file_sources s where s.file_id = f.id and s.transport = 'telegram')
          ))
      ) candidates
      order by attached desc, created_at asc, id asc
    `);
    return rows.map((row) => row.id);
  }

  async listByIds(fileIds: string[], scopes?: MessageSearchScope[]): Promise<FileRow[]> {
    if (!fileIds.length) return [];
    const files = await this.db.query<FileRow>(sql`select * from files where id in (${valueList(fileIds)}) order by created_at asc, id asc`);
    return scopes ? this.scopedNames(files, scopes) : files;
  }

  // File discovery needs scoped display names, never extracted text, private
  // summaries or the original uploader's identity.
  async scopedFileNames(fileIds: string[], scopes: MessageSearchScope[]) {
    const files = [];
    for (let i = 0; i < fileIds.length; i += 500) {
      const rows = await this.db.query<FileMetadata>(sql`select id, name, type, thread_id, message_id, mime_type, null as summary
        from files where id in (${valueList(fileIds.slice(i, i + 500))}) order by created_at, id`);
      for (const { id, name, type, mime_type } of await this.scopedNames(rows, scopes)) {
        files.push({ id, name, type, mime_type });
      }
    }
    return files;
  }

  private scopedNames<T extends FileMetadata>(files: T[], scopes: MessageSearchScope[]): Promise<T[]> {
    const threadIds = scopes.map(scope => scope.threadId);
    return this.projectNames(files,
      messageScopePredicate(sql`m.thread_id`, sql`m.id`, threadIds, scopes),
      file => file.message_id === null
        ? file.thread_id === scopes.at(-1)?.threadId
        : scopes.some(scope => scope.threadId === file.thread_id
          && (scope.maxMessageId === undefined || file.message_id! <= scope.maxMessageId
            || scope.priorResultIds?.includes(file.message_id!))));
  }

  private async projectNames<T extends FileMetadata>(files: T[], visibleMessage: SQL, ownsFile: (file: T) => boolean): Promise<T[]> {
    if (!files.length) return files;
    const names = await this.db.query<{ file_id: string; display_name: string }>(sql`
      select mf.file_id, mf.display_name
      from message_files mf join messages m on m.id = mf.message_id
      where mf.file_id in (${valueList(files.map(file => file.id))})
        and mf.display_name is not null and ${visibleMessage}
      order by m.id desc
    `);
    const latest = new Map<string, string>();
    for (const row of names) if (!latest.has(row.file_id)) latest.set(row.file_id, row.display_name);
    return files.map(file => {
      // Byte deduplication crosses users; the original uploader's name is private.
      const name = latest.get(file.id) ?? (ownsFile(file) ? file.name : anonymousFileName(file));
      // Legacy image summaries and generated-image prompts can include private
      // context. An attachment link only grants access to the image bytes.
      const summary = file.type === "image" && !ownsFile(file) ? null
        : file.summary === `Outbound file ${file.name}` ? `Outbound file ${name}` : file.summary;
      return { ...file, name, summary };
    });
  }

  async listRecoverableIds(fileIds: string[]): Promise<string[]> {
    if (!fileIds.length) return [];
    const rows = await this.db.query<{ id: string }>(sql`
      select f.id
      from files f
      where f.id in (${valueList(fileIds)})
        and (
          f.content_md is not null
          or exists (select 1 from file_chunks fc where fc.file_id = f.id)
          or exists (select 1 from file_sources fs where fs.file_id = f.id)
        )
      order by f.created_at asc, f.id asc
    `);
    return rows.map((row) => row.id);
  }

  async listIdsWithSources(fileIds: string[], transports: string[], ...connectionKeys: string[]): Promise<string[]> {
    if (!fileIds.length || !transports.length || !connectionKeys.length) return [];
    const rows = await this.db.query<{ file_id: string }>(sql`
      select distinct file_id from file_sources
      where file_id in (${valueList(fileIds)}) and transport in (${valueList(transports)})
        and connection_key in (${valueList(connectionKeys)})
    `);
    return rows.map(row => row.file_id);
  }

  async setMessageId(
    fileId: string,
    messageId: number,
    attachment: { displayName?: string | null; caption?: string | null } = {},
  ): Promise<void> {
    await this.db.execute(sql`update files set message_id = coalesce(message_id, ${messageId})
      where id = ${fileId} and thread_id = (select thread_id from messages where id = ${messageId})`);
    const file = await this.get(fileId);
    const message = await queryOne<{ thread_id: string }>(this.db, sql`select thread_id from messages where id = ${messageId}`);
    await this.attachToMessage(messageId, fileId, {
      displayName: attachment.displayName ?? (file ? file.thread_id === message?.thread_id ? file.name : anonymousFileName(file) : null),
      caption: attachment.caption ?? null,
    });
  }

  async attachToMessage(
    messageId: number,
    fileId: string,
    input: { displayName?: string | null; caption?: string | null } = {},
  ): Promise<void> {
    await this.db.execute(sql`
      insert into message_files(message_id, file_id, display_name, caption, created_at)
      values (${messageId}, ${fileId}, ${input.displayName ?? null}, ${input.caption ?? null}, ${Date.now()})
      on conflict(message_id, file_id) do update set
        display_name = excluded.display_name,
        caption = excluded.caption
    `);
  }

  async updateContentHash(fileId: string, hash: string): Promise<void> {
    await this.db.execute(sql`update files set content_sha256 = ${hash} where id = ${fileId}`);
  }

  async updateExtraction(fileId: string, input: {
    contentSha256: string;
    mimeType: string | null;
    size: number;
    contentMd: string | null;
    summary: string | null;
    outline: unknown;
    isInline: boolean;
    status: FileRow["extraction_status"];
  }): Promise<FileRow> {
    await this.db.execute(sql`
      update files set
        content_sha256 = ${input.contentSha256},
        mime_type = ${input.mimeType},
        size = ${input.size},
        content_md = ${input.contentMd},
        summary = ${input.summary},
        outline_json = ${input.outline === null ? null : JSON.stringify(input.outline)},
        is_inline = ${input.isInline ? 1 : 0},
        extraction_status = ${input.status}
      where id = ${fileId}
    `);
    const updated = await this.get(fileId);
    if (!updated) throw new Error(`File #${fileId} disappeared while updating its extracted content.`);
    return updated;
  }

  async replaceDocumentExtraction(fileId: string, input: {
    contentSha256: string;
    mimeType: string | null;
    size: number;
    contentMd: string | null;
    summary: string | null;
    isInline: boolean;
    chunks: Array<{
      idx: number;
      headingPath: string | null;
      content: string;
    }>;
  }): Promise<FileRow> {
    return this.db.transaction(async (tx) => {
      const transactionalSearch = createTextSearch(tx, tx.dialect);
      await transactionalSearch.removeChunksForFile(fileId);
      await tx.execute(sql`delete from file_chunks where file_id = ${fileId}`);
      const outline = input.chunks.map((chunk) => ({
        chunk_index: chunk.idx,
        heading_path: chunk.headingPath,
      }));
      await tx.execute(sql`
        update files set
          content_sha256 = ${input.contentSha256},
          mime_type = ${input.mimeType},
          size = ${input.size},
          content_md = ${input.contentMd},
          summary = ${input.summary},
          outline_json = ${outline.length ? JSON.stringify(outline) : null},
          is_inline = ${input.isInline ? 1 : 0},
          extraction_status = 'ready'
        where id = ${fileId}
      `);
      for (const chunk of input.chunks) {
        const inserted = await insertReturning<FileChunkRow>(tx, sql`
          insert into file_chunks(file_id, idx, heading_path, content, created_at)
          values (${fileId}, ${chunk.idx}, ${chunk.headingPath}, ${chunk.content}, ${Date.now()})
          returning *
        `);
        await transactionalSearch.indexChunk(inserted.id, fileId, inserted.content);
      }
      const updated = await queryOne<FileRow>(tx, sql`select * from files where id = ${fileId}`);
      if (!updated) throw new Error(`File #${fileId} disappeared while replacing its extracted content.`);
      return updated;
    });
  }

  async updateSummary(fileId: string, summary: string | null): Promise<void> {
    await this.db.execute(sql`update files set summary = ${summary} where id = ${fileId}`);
  }

  async rememberSource(fileId: string, source: ChatFileSource): Promise<FileSourceRow> {
    return insertReturning<FileSourceRow>(this.db, sql`
      insert into file_sources(
        file_id, transport, connection_key, remote_key, locator_json, mime_type, last_verified_at, created_at
      ) values (
        ${fileId},
        ${source.transport},
        ${source.connectionKey},
        ${source.remoteKey},
        ${JSON.stringify(source.locator)},
        ${source.mimeType ?? null},
        ${Date.now()},
        ${Date.now()}
      )
      on conflict(transport, connection_key, remote_key) do update set
        locator_json = excluded.locator_json,
        mime_type = coalesce(excluded.mime_type, file_sources.mime_type),
        last_verified_at = excluded.last_verified_at
      returning *
    `);
  }

  async rememberTelegramFileRefs(
    fileId: string,
    input: TelegramFileObservation,
  ): Promise<TelegramFileRefRow[]> {
    return this.db.transaction(async (tx) => {
      return rememberTelegramRefs(tx, fileId, input, Date.now());
    });
  }

  async rememberTelegramObservation(
    fileId: string,
    source: ChatFileSource,
    input: TelegramFileObservation,
  ): Promise<{ source: FileSourceRow; refs: TelegramFileRefRow[] }> {
    return this.db.transaction(async (tx) => {
      const now = Date.now();
      const storedSource = await insertReturning<FileSourceRow>(tx, sql`
        insert into file_sources(
          file_id, transport, connection_key, remote_key, locator_json, mime_type, last_verified_at, created_at
        ) values (
          ${fileId},
          ${source.transport},
          ${source.connectionKey},
          ${source.remoteKey},
          ${JSON.stringify(source.locator)},
          ${source.mimeType ?? null},
          ${now},
          ${now}
        )
        on conflict(transport, connection_key, remote_key) do update set
          locator_json = excluded.locator_json,
          mime_type = coalesce(excluded.mime_type, file_sources.mime_type),
          last_verified_at = excluded.last_verified_at
        returning *
      `);
      const refs = await rememberTelegramRefs(tx, storedSource.file_id, input, now);
      return { source: storedSource, refs };
    });
  }

  listTelegramFileRefs(fileIds: string[]): Promise<TelegramFileRefRow[]> {
    if (!fileIds.length) return Promise.resolve([]);
    return this.db.query<TelegramFileRefRow>(sql`
      select * from telegram_file_refs
      where file_id in (${valueList(fileIds)})
      order by file_id asc, is_primary desc, last_seen_at desc, id desc
    `);
  }

  listSources(fileId: string): Promise<FileSourceRow[]> {
    return this.db.query<FileSourceRow>(sql`
      select * from file_sources
      where file_id = ${fileId}
      order by
        case transport
          when 'local' then 0 when 'web' then 1 when 'telegram' then 2 when 'modal' then 4 else 3
        end,
        case when last_verified_at is null then 1 else 0 end,
        last_verified_at desc,
        id desc
    `);
  }

  async deleteSourcesByIds(sourceIds: number[]): Promise<number> {
    if (!sourceIds.length) return 0;
    const deleted = await this.db.query<{ id: number }>(sql`
      delete from file_sources
      where id in (${valueList(sourceIds)})
      returning id
    `);
    return deleted.length;
  }

  async markSourceVerified(sourceId: number): Promise<void> {
    await this.db.execute(sql`update file_sources set last_verified_at = ${Date.now()} where id = ${sourceId}`);
  }

  async setOutline(fileId: string, outline: unknown): Promise<void> {
    await this.db.execute(sql`update files set outline_json = ${JSON.stringify(outline)} where id = ${fileId}`);
  }

  chunkMetadata(ids: number[], fileIds: string[]): Promise<Pick<FileChunkRow, "id" | "idx" | "file_id" | "heading_path">[]> {
    if (!ids.length || !fileIds.length) return Promise.resolve([]);
    return this.db.query(sql`
      select id, idx, file_id, heading_path from file_chunks
      where id in (${valueList(ids)}) and file_id in (${valueList(fileIds)})
    `);
  }

  chunkRange(fileId: string, first: number, count: number): Promise<FileChunkRow[]> {
    return this.db.query(sql`select * from file_chunks where file_id = ${fileId} and idx >= ${first}
      and idx < ${first + count} order by idx asc`);
  }

  chunkOutline(fileId: string): Promise<Pick<FileChunkRow, "idx" | "heading_path">[]> {
    return this.db.query(sql`select idx, heading_path from file_chunks where file_id = ${fileId} order by idx asc`);
  }

  chunks(fileId: string): Promise<FileChunkRow[]> {
    return this.db.query<FileChunkRow>(sql`select * from file_chunks where file_id = ${fileId} order by idx asc`);
  }

  async clearChunks(fileId: string): Promise<number[]> {
    const chunks = await this.chunks(fileId);
    await this.search.removeChunksForFile(fileId);
    await this.db.execute(sql`delete from file_chunks where file_id = ${fileId}`);
    return chunks.map((chunk) => chunk.id);
  }

  async deleteFile(fileId: string): Promise<number[]> {
    const chunkIds = await this.clearChunks(fileId);
    await this.db.execute(sql`delete from file_sources where file_id = ${fileId}`);
    await this.db.execute(sql`delete from message_files where file_id = ${fileId}`);
    await this.db.execute(sql`delete from files where id = ${fileId}`);
    return chunkIds;
  }

  /** `onDeleted` runs in the deleting transaction, e.g. to record filesystem cleanup that is still owed. */
  async deleteFileIfUnattached(fileId: string, onDeleted?: (tx: SqlExecutor) => Promise<void>): Promise<boolean> {
    return this.db.transaction(async tx => {
      const file = await queryOne<FileRow>(tx, sql`
        select * from files where id = ${fileId} ${tx.dialect === "postgres" ? sql`for update` : sql``}
      `);
      if (!file || file.message_id !== null) return false;
      const attachment = await queryOne(tx, sql`select 1 from message_files where file_id = ${fileId} limit 1`);
      if (attachment) return false;
      await new FilesRepo(tx, createTextSearch(tx, tx.dialect)).deleteFile(fileId);
      await onDeleted?.(tx);
      return true;
    });
  }

  listForThreads(threadIds: string[]): Promise<FileRow[]> {
    if (!threadIds.length) return Promise.resolve([]);
    return this.db.query<FileRow>(sql`
      select distinct f.*
      from files f
      left join message_files mf on mf.file_id = f.id
      left join messages m on m.id = mf.message_id
      where f.thread_id in (${valueList(threadIds)})
         or m.thread_id in (${valueList(threadIds)})
      order by f.created_at asc, f.id asc
    `);
  }


  chunksForFiles(fileIds: string[]): Promise<FileChunkRow[]> {
    if (!fileIds.length) return Promise.resolve([]);
    return this.db.query<FileChunkRow>(sql`select * from file_chunks where file_id in (${valueList(fileIds)}) order by file_id asc, idx asc`);
  }
}

function anonymousFileName(file: FileMetadata): string {
  const extension = file.name.match(/\.(txt|csv|pdf|docx|xlsx|pptx|jpe?g|png|webp|wav|mp3|flac|m4a|ogg|oga|opus|webm|aac)$/i)?.[0] ?? "";
  return `attachment-${file.id}${extension.toLowerCase()}`;
}

type TelegramFileObservation = {
  direction: TelegramFileRefRow["direction"];
  mediaKind: TelegramFileRefRow["media_kind"];
  telegramMessageId?: number | null;
  refs: Array<{
    fileId: string;
    fileUniqueId?: string | null;
    width?: number | null;
    height?: number | null;
    size?: number | null;
    primary: boolean;
  }>;
};

async function rememberTelegramRefs(
  db: SqlExecutor,
  fileId: string,
  input: TelegramFileObservation,
  now: number,
): Promise<TelegramFileRefRow[]> {
  for (const ref of input.refs) {
    const telegramFileId = ref.fileId.trim();
    if (!telegramFileId) continue;
    const uniqueId = ref.fileUniqueId?.trim() || null;
    await db.execute(sql`
      insert into telegram_file_refs(
        file_id, telegram_file_id, telegram_file_unique_id, direction, media_kind,
        telegram_message_id, width, height, telegram_size, is_primary, first_seen_at, last_seen_at
      ) values (
        ${fileId}, ${telegramFileId}, ${uniqueId}, ${input.direction}, ${input.mediaKind},
        ${input.telegramMessageId ?? null}, ${ref.width ?? null}, ${ref.height ?? null},
        ${ref.size ?? null}, ${ref.primary ? 1 : 0}, ${now}, ${now}
      )
      on conflict(file_id, telegram_file_id) do update set
        telegram_file_unique_id = coalesce(excluded.telegram_file_unique_id, telegram_file_refs.telegram_file_unique_id),
        telegram_message_id = coalesce(excluded.telegram_message_id, telegram_file_refs.telegram_message_id),
        width = coalesce(excluded.width, telegram_file_refs.width),
        height = coalesce(excluded.height, telegram_file_refs.height),
        telegram_size = coalesce(excluded.telegram_size, telegram_file_refs.telegram_size),
        is_primary = case when excluded.is_primary = 1 then 1 else telegram_file_refs.is_primary end,
        last_seen_at = excluded.last_seen_at
    `);
  }
  return db.query<TelegramFileRefRow>(sql`
    select * from telegram_file_refs
    where file_id = ${fileId}
    order by is_primary desc, last_seen_at desc, id desc
  `);
}

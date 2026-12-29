import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { insertReturning, queryOne, type SqlExecutor } from "../sql.js";
import type { ThreadRow, ThreadTitleSource } from "../types.js";

export class ThreadsRepo {
  constructor(private readonly db: SqlExecutor) {}

  get(id: string): Promise<ThreadRow | undefined> {
    return queryOne<ThreadRow>(this.db, sql`select * from threads where id = ${id}`);
  }

  telegramTitle(chatId: number, topicId: number): Promise<{ name: string | null; requested_activity_title: string | null } | undefined> {
    return queryOne(this.db, sql`select name, requested_activity_title from telegram_topic_titles where chat_id = ${chatId} and topic_id = ${topicId}`);
  }

  async recordTelegramTitle(chatId: number, topicId: number, name: string | null): Promise<void> {
    await this.db.execute(sql`
      insert into telegram_topic_titles(chat_id, topic_id, name) values (${chatId}, ${topicId}, ${name})
      on conflict(chat_id, topic_id) do update set name = excluded.name
    `);
  }

  async recordActivityTitleRequest(chatId: number, topicId: number, name: string): Promise<void> {
    await this.db.execute(sql`
      insert into telegram_topic_titles(chat_id, topic_id, requested_activity_title) values (${chatId}, ${topicId}, ${name})
      on conflict(chat_id, topic_id) do update set requested_activity_title = excluded.requested_activity_title
    `);
  }

  async activeForUserTopic(
    userId: number,
    topicId: number | null,
    title = "General",
    titleSource: ThreadTitleSource = "explicit",
  ): Promise<ThreadRow> {
    return this.db.transaction(async tx => {
      // Updates can arrive concurrently before any thread exists. SQLite's
      // transaction is exclusive; PostgreSQL needs a stable row to lock.
      if (tx.dialect === "postgres") await tx.query(sql`select tg_id from users where tg_id = ${userId} for update`);
      const existing = await queryOne<ThreadRow>(
        tx,
        topicId === null
          ? sql`select * from threads where user_id = ${userId} and archived = 0 and topic_id is null and origin = 'telegram' order by created_at desc, id desc limit 1`
          : sql`select * from threads where user_id = ${userId} and archived = 0 and topic_id = ${topicId} order by created_at desc, id desc limit 1`,
      );
      return existing ?? new ThreadsRepo(tx).create({ userId, topicId, title, titleSource });
    });
  }

  async create(input: {
    userId: number;
    topicId: number | null;
    title: string;
    titleSource?: ThreadTitleSource;
    device?: import("../../web/device-types.js").DeviceWorkspace;
    origin?: ThreadRow["origin"];
    parentThreadId?: string | null;
    forkPointMessageId?: number | null;
  }): Promise<ThreadRow> {
    return insertReturning<ThreadRow>(
      this.db,
      sql`
        insert into threads(
          id, user_id, topic_id, parent_thread_id, fork_point_message_id, title, origin, device_workspace,
          title_source, title_attempts, topic_title_synced, archived, created_at
        )
        values (
          ${randomUUID()}, ${input.userId}, ${input.topicId}, ${input.parentThreadId ?? null}, ${input.forkPointMessageId ?? null}, ${input.title}, ${input.origin ?? "telegram"}, ${input.device ? JSON.stringify(input.device) : null},
          ${input.titleSource ?? "explicit"}, 0, 1, 0, ${Date.now()}
        )
        returning *
      `,
    );
  }

  claimTitleGeneration(threadId: string, maxAttempts: number): Promise<ThreadRow | undefined> {
    return queryOne<ThreadRow>(this.db, sql`
      update threads
      set title_attempts = title_attempts + 1
      where id = ${threadId}
        and title_source = 'placeholder'
        and title_attempts < ${maxAttempts}
      returning *
    `);
  }

  setGeneratedTitleIfPlaceholder(threadId: string, title: string): Promise<ThreadRow | undefined> {
    return queryOne<ThreadRow>(this.db, sql`
      update threads
      set title = ${title}, title_source = 'generated', topic_title_synced = 0
      where id = ${threadId} and title_source = 'placeholder'
      returning *
    `);
  }

  markTopicTitleSynced(threadId: string, title: string): Promise<ThreadRow | undefined> {
    return queryOne<ThreadRow>(this.db, sql`
      update threads
      set topic_title_synced = 1
      where id = ${threadId} and title_source = 'generated' and title = ${title}
      returning *
    `);
  }

  applyTelegramTopicTitle(
    threadId: string,
    title: string,
    implicit: boolean,
  ): Promise<ThreadRow | undefined> {
    if (implicit) {
      return queryOne<ThreadRow>(this.db, sql`
        update threads
        set title = ${title}
        where id = ${threadId} and title_source = 'placeholder'
        returning *
      `);
    }
    return queryOne<ThreadRow>(this.db, sql`
      update threads
      set
        title = ${title},
        title_source = case
          when title_source = 'generated' and title = ${title} then 'generated'
          else 'explicit'
        end,
        topic_title_synced = 1
      where id = ${threadId}
      returning *
    `);
  }

  async setCodexThread(threadId: string, codexId: string): Promise<void> {
    const result = await queryOne<{ id: string }>(this.db, sql`
      update threads set codex_thread_id = ${codexId}
      where id = ${threadId} and (codex_thread_id is null or codex_thread_id = ${codexId})
      returning id
    `);
    if (!result) throw new Error("Codex thread binding changed.");
  }

  async setCodexMemoryRevision(threadId: string, revision: number | null): Promise<void> {
    await this.db.transaction(async tx => {
      if (revision !== null) {
        // Lock in the same order as disabling memory (user, then thread).
        const user = await queryOne<{ memory_enabled: number }>(tx, sql`select memory_enabled from users
          where tg_id = (select user_id from threads where id = ${threadId})
          ${tx.dialect === "postgres" ? sql`for update` : sql``}`);
        if (!user?.memory_enabled) return;
      }
      await tx.execute(sql`update threads set codex_memory_revision = ${revision} where id = ${threadId}`);
    });
  }

  async archive(id: string): Promise<void> {
    await this.db.execute(sql`update threads set archived = 1 where id = ${id}`);
  }

  async chain(thread: ThreadRow): Promise<ThreadRow[]> {
    const chain: ThreadRow[] = [thread];
    const seen = new Set([thread.id]);
    let current = thread;
    while (current.parent_thread_id !== null) {
      if (seen.has(current.parent_thread_id) || chain.length >= 1000) throw new Error("Invalid thread ancestry");
      const parent = await this.get(current.parent_thread_id);
      if (!parent || parent.user_id !== thread.user_id || current.fork_point_message_id === null) break;
      seen.add(parent.id);
      chain.push(parent);
      current = parent;
    }
    return chain.reverse();
  }
}

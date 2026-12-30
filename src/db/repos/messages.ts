import type { ToolActivity } from "../../ai/toolActivity.js";
import { sql } from "drizzle-orm";
import { insertReturning, queryOne, valueList, type SqlExecutor } from "../sql.js";
import { createTextSearch, messageScopePredicate, type MessageSearchScope } from "../search.js";
import type { MessageKind, MessageRole, MessageRow, ThreadRow } from "../types.js";
import { existingSourceMappings, QuestionUpdateReplay, type TelegramTurnSource } from "../telegramSources.js";
import { lockThreadTransaction } from "../threadLock.js";

export class MessagesRepo {
  /** Pending previews belong to one live turn and are released by its bridge. */
  readonly liveToolImages = new Map<string, { threadId: string; thumbnail: Buffer; full: Buffer }>();

  constructor(private readonly db: SqlExecutor) {}

  async insert(input: {
    threadId: string;
    role: MessageRole;
    kind?: MessageKind;
    content: unknown;
    textPlain: string;
    thinking?: string | null;
    tgMessageId?: number | null;
    codexTurnId?: string | null;
    toolImageIds?: string[];
  }): Promise<MessageRow> {
    const message = await this.db.transaction(async (tx) => {
      await lockThreadTransaction(tx, input.threadId);
      const inserted = await insertReturning<MessageRow>(
        tx,
        sql`
          insert into messages(thread_id, role, kind, content_json, text_plain, thinking, tg_message_id, codex_turn_id, created_at)
          values (
            ${input.threadId},
            ${input.role},
            ${input.kind ?? "text"},
            ${JSON.stringify(input.content)},
            ${input.textPlain},
            ${input.thinking ?? null},
            ${input.tgMessageId ?? null},
            ${input.codexTurnId ?? null},
            ${Date.now()}
          )
          returning *
        `,
      );
      if (input.role === "assistant" && input.toolImageIds?.length) {
        for (const id of new Set(input.toolImageIds)) {
          const image = this.liveToolImages.get(id);
          if (id.startsWith("admin-") || image?.threadId !== input.threadId) continue;
          await tx.execute(sql`insert into tool_images(id, message_id, thumbnail, full_image)
            values (${id}, ${inserted.id}, ${image.thumbnail}, ${image.full})`);
        }
      }
      await createTextSearch(tx, tx.dialect).indexMessage(
        inserted.id,
        inserted.thread_id,
        inserted.text_plain,
      );
      return inserted;
    });
    if (input.role === "assistant" && input.toolImageIds?.length) {
      await this.saveAdminPreviews(input.threadId, message.id, input.toolImageIds);
    }
    return message;
  }

  // A failed optional preview write must never roll back an answer.
  private async saveAdminPreviews(threadId: string, messageId: number, ids: string[]) {
    for (const id of new Set(ids)) {
      if (!id.startsWith("admin-")) continue;
      const image = this.liveToolImages.get(id);
      if (image?.threadId !== threadId) continue;
      await this.db.execute(sql`insert into tool_images(id, message_id, thumbnail, full_image)
        values (${id}, ${messageId}, ${image.thumbnail}, ${image.full})`).catch(() => {});
    }
  }

  async finishComputerPrompt(threadId: string, messageId: number, turnId: string, toolActivity: ToolActivity) {
    // Keep the published form and any subsequent edits while folding in the
    // completed turn's activity. No second reply should cover the open card.
    await this.db.transaction(async tx => {
      await lockThreadTransaction(tx, threadId);
      const message = await new MessagesRepo(tx).get(messageId);
      if (message?.thread_id !== threadId || message.role !== "assistant") throw new Error("Missing computer prompt.");
      const content = { ...JSON.parse(message.content_json), toolActivity };
      await tx.execute(sql`update messages set codex_turn_id = ${turnId}, content_json = ${JSON.stringify(content)}
        where id = ${messageId}`);
    });
    await this.saveAdminPreviews(threadId, messageId, toolActivity.calls.flatMap(call => call.imageIds ?? []));
  }

  async setCodexTurnId(messageId: number, turnId: string): Promise<void> {
    await this.db.execute(sql`update messages set codex_turn_id = ${turnId} where id = ${messageId}`);
  }

  async setDeliveryContent(input: {
    messageId: number;
    content: unknown;
    textPlain: string;
    tgMessageId: number | null;
  }): Promise<void> {
    await this.db.transaction(async (tx) => {
      const message = await queryOne<MessageRow>(tx, sql`select * from messages where id = ${input.messageId}`);
      if (!message) throw new Error(`Message #${input.messageId} no longer exists.`);
      await tx.execute(sql`
        update messages
        set content_json = ${JSON.stringify(input.content)},
            text_plain = ${input.textPlain},
            tg_message_id = ${input.tgMessageId}
        where id = ${input.messageId}
      `);
      await createTextSearch(tx, tx.dialect).indexMessage(message.id, message.thread_id, input.textPlain);
    });
  }

  /** A web answer or a newer prompt may already have closed the card during Telegram delivery. */
  async bindAsyncQuestion(message: MessageRow, telegramId: number): Promise<boolean> {
    return this.db.transaction(async tx => {
      await lockThreadTransaction(tx, message.thread_id);
      const current = await new MessagesRepo(tx).latestQuestion(message.thread_id);
      if (current?.id !== message.id) return false;
      return !!await queryOne(tx, sql`
        update messages set tg_message_id = ${telegramId}
        where id = ${message.id} and content_json = ${message.content_json} returning id
      `);
    });
  }

  /** Intermediate Telegram answers have no turn_run_sources row. Commit their
   * update IDs with the draft, including when undoing a rejected card edit. */
  async editTelegramQuestion(message: MessageRow, draft: unknown, sources: TelegramTurnSource[], undo = false) {
    return this.db.transaction(async tx => {
      await lockThreadTransaction(tx, message.thread_id);
      const messages = new MessagesRepo(tx);
      if ((await messages.latestQuestion(message.thread_id))?.id !== message.id) return;
      const updateIds = sources.map(source => source.updateId);
      if (!undo) {
        const mappings = await existingSourceMappings(tx, updateIds);
        if (mappings.length) {
          const owned = new Set(mappings.map(row => row.telegram_update_id));
          return new QuestionUpdateReplay(sources.filter(source => !owned.has(source.updateId)));
        }
      }
      const next = await messages.setQuestionDraft(message, draft);
      if (!next) return;
      if (undo) {
        await tx.execute(sql`delete from telegram_question_updates where message_id = ${message.id} and telegram_update_id in (${valueList(updateIds)})`);
      } else {
        for (const id of updateIds) {
          await tx.execute(sql`insert into telegram_question_updates(telegram_update_id, message_id) values (${id}, ${message.id})`);
        }
      }
      return next;
    });
  }

  /** A competing stop or delivery update must never resurrect an old prompt. */
  setQuestionDraft(message: MessageRow, telegramDraft: unknown): Promise<MessageRow | undefined> {
    const content = { ...JSON.parse(message.content_json), telegramDraft };
    return queryOne(this.db, sql`
      update messages set content_json = ${JSON.stringify(content)}
      where id = ${message.id} and kind = 'question' and content_json = ${message.content_json}
      returning *
    `);
  }

  async setThinking(messageId: number, thinking: string, tgMessageId?: number): Promise<void> {
    await this.db.execute(sql`
      update messages
      set thinking = ${thinking},
          tg_message_id = coalesce(tg_message_id, ${tgMessageId ?? null})
      where id = ${messageId}
    `);
  }

  listThread(threadId: string): Promise<MessageRow[]> {
    return this.db.query<MessageRow>(sql`select * from messages where thread_id = ${threadId} order by id asc`);
  }

  async hasUserMessage(threadId: string): Promise<boolean> {
    return !!await queryOne(this.db, sql`select 1 from messages where thread_id = ${threadId} and role = 'user' limit 1`);
  }

  async listForThreadChain(threads: ThreadRow[], maxMessageId?: number): Promise<MessageRow[]> {
    const scopes = messageSearchScopesForChain(threads, maxMessageId);
    return this.db.query<MessageRow>(sql`
      select * from messages
      where ${messageScopePredicate(sql`thread_id`, sql`id`, threads.map((thread) => thread.id), scopes)}
      order by id asc
    `);
  }

  async listIdsForScopes(scopes: MessageSearchScope[]): Promise<number[]> {
    const rows = await this.db.query<{ id: number }>(sql`
      select id from messages
      where ${messageScopePredicate(sql`thread_id`, sql`id`, scopes.map((scope) => scope.threadId), scopes)}
      order by id asc
    `);
    return rows.map((row) => row.id);
  }

  latest(threadId: string): Promise<MessageRow | undefined> {
    return queryOne<MessageRow>(this.db, sql`select * from messages where thread_id = ${threadId} order by id desc limit 1`);
  }

  /** System notices such as compaction progress do not answer a browser request. */
  latestChatMessage(threadId: string, beforeId?: number): Promise<MessageRow | undefined> {
    return queryOne<MessageRow>(this.db, sql`
      select * from messages where thread_id = ${threadId} and role in ('user','assistant')
      ${beforeId === undefined ? sql`` : sql`and id < ${beforeId}`}
      order by id desc limit 1
    `);
  }

  /** Recheck an open browser request without fetching its thumbnail on every input. */
  async isLatestChatMessage(userId: number, threadId: string, messageId: number): Promise<boolean> {
    return !!await queryOne(this.db, sql`
      select 1 from threads
      where id = ${threadId} and user_id = ${userId} and archived = 0
        and ${messageId} = (
          select id from messages where thread_id = ${threadId} and role in ('user','assistant')
          order by id desc limit 1
        )
    `);
  }

  /** An async question can be answered after other assistant progress and the final message. */
  latestQuestion(threadId: string, beforeId?: number): Promise<MessageRow | undefined> {
    return queryOne<MessageRow>(this.db, sql`
      select * from messages where kind = 'question' and id = (
        select id from messages where thread_id = ${threadId} and (role = 'user' or kind = 'question')
        ${beforeId === undefined ? sql`` : sql`and id < ${beforeId}`}
        order by id desc limit 1
      )
    `);
  }

  get(id: number): Promise<MessageRow | undefined> {
    return queryOne<MessageRow>(this.db, sql`select * from messages where id = ${id}`);
  }

  searchMetadata(ids: number[]): Promise<Pick<MessageRow, "id" | "role" | "created_at">[]> {
    if (!ids.length) return Promise.resolve([]);
    return this.db.query(sql`select id, role, created_at from messages where id in (${valueList(ids)})`);
  }
}

export function messageSearchScopesForChain(
  threads: ThreadRow[],
  maxMessageId?: number,
): MessageSearchScope[] {
  // A fork can point into inherited history, so its bound also applies to
  // every earlier ancestor, not just its immediate parent.
  const scopes: MessageSearchScope[] = [];
  let ceiling = maxMessageId;
  for (let i = threads.length - 1; i >= 0; i--) {
    const thread = threads[i]!;
    const child = threads[i + 1];
    if (child?.parent_thread_id === thread.id) {
      const forkPoint = child.fork_point_message_id ?? 0;
      ceiling = Math.min(ceiling ?? forkPoint, forkPoint);
    }
    scopes.push({ threadId: thread.id, ...(ceiling === undefined ? {} : { maxMessageId: ceiling }) });
  }
  return scopes.reverse();
}

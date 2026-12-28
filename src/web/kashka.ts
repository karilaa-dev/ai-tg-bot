import { sql } from "drizzle-orm";
import OpenAI from "openai";
import { z } from "zod";
import { synthesizeSpeech } from "../audio/speech.js";
import type { AppConfig } from "../config.js";
import { queryOne, type SqlExecutor } from "../db/sql.js";
import { WebHttpError } from "./auth.js";
import { ChatSendSchema, type ToyHistory, type ToyMessage, type ToyThread } from "./chat-types.js";
import { WebNotFound } from "./repository.js";
import type { WebPage } from "./types.js";

export const KashkaInput = z.object({
  threadId: z.uuid().optional(),
  requestId: ChatSendSchema.shape.requestId,
  revision: z.number().int().nonnegative(),
  text: z.string().trim().min(1).max(32_000).refine(text => !text.includes("\0")),
}).strict().refine(input => !!input.threadId === (input.revision > 0));

const pageSize = 50;
const summary = sql`id, title, preview, updated_at as "lastActivity"`;
const conflict = () => new WebHttpError(409, "This chat changed. Reload it and try again.");
const short = (text: string) => Array.from(text.replace(/\s+/g, " ")).slice(0, 100).join("");

// Keep the full transcript on the website. Fit the most recent complete exchanges
// into Kashka's 64 KiB JSON request limit, including UTF-8 and JSON escaping.
function completionBody(history: ToyMessage[]) {
  // Request IDs belong to the website. Only model-visible text counts towards the byte limit.
  const messages = history.map(({ role, content }) => ({ role, content }));
  const body = { model: "kashka", stream: false as const, max_tokens: 40, messages: messages.slice(-1) };
  let remaining = 64 * 1024 - Buffer.byteLength(JSON.stringify(body));
  if (remaining < 0) throw new WebHttpError(413, "Message is too long.");
  let start = messages.length - 1;
  while (start >= 2) {
    remaining -= Buffer.byteLength(JSON.stringify(messages[start - 1])) + Buffer.byteLength(JSON.stringify(messages[start - 2])) + 2;
    if (remaining < 0) break;
    start -= 2;
  }
  body.messages = messages.slice(start);
  return body;
}

export class KashkaChat {
  constructor(private db: SqlExecutor, private config: Pick<AppConfig, "KASHKA_BASE_URL" | "KASHKA_API_KEY" | "OPENROUTER_API_KEY" | "SPEECH_TIMEOUT_MS">) {}

  async list(userId: number, offset: number): Promise<WebPage<ToyThread>> {
    const rows = await this.db.query<ToyThread>(sql`select ${summary} from toybox_threads
      where user_id = ${userId} and toy = 'kashka' order by updated_at desc, id desc limit ${pageSize + 1} offset ${offset}`);
    return { items: rows.slice(0, pageSize), nextOffset: rows.length > pageSize ? offset + pageSize : null };
  }

  private async find(userId: number, where: ReturnType<typeof sql>): Promise<ToyHistory | undefined> {
    const row = await queryOne<ToyThread & { messages: string; revision: number }>(this.db, sql`
      select ${summary}, revision, messages from toybox_threads where user_id = ${userId} and toy = 'kashka' and ${where}`);
    return row ? { ...row, messages: JSON.parse(row.messages) } : undefined;
  }

  async history(userId: number, id: string): Promise<ToyHistory> {
    const history = await this.find(userId, sql`id = ${id}`);
    if (!history) throw new WebNotFound();
    return history;
  }

  // Only voice a saved answer owned by this account. A late request must never read a different reply.
  async speech(userId: number, id: string, revision: number, signal: AbortSignal) {
    const history = await this.history(userId, id);
    const reply = history.messages.at(-1);
    if (history.revision !== revision || reply?.role !== "assistant") throw conflict();
    try {
      return await synthesizeSpeech({
        OPENROUTER_API_KEY: this.config.OPENROUTER_API_KEY,
        OPENROUTER_SPEECH_MODEL: "fish-audio/s3-pro:free",
        SPEECH_TIMEOUT_MS: this.config.SPEECH_TIMEOUT_MS,
      }, { text: reply.content, voice: "f913e92ff5f74fba83173087198a4ec7", signal });
    } catch {
      throw new WebHttpError(502, "Kashka audio is unavailable.");
    }
  }

  async send(userId: number, input: z.infer<typeof KashkaInput>, signal: AbortSignal): Promise<ToyHistory> {
    const { threadId, requestId, text, revision } = input;
    const current = threadId ? await this.history(userId, threadId) : undefined;
    // IDs are stored in the same atomic update as the messages. A retry can arrive
    // with either the original revision or a fresh revision after reopening the tab.
    const acknowledged = (history: ToyHistory) => {
      const prior = history.messages.find(message => message.role === "user" && message.requestId === requestId);
      if (prior && prior.content !== text) throw conflict();
      return !!prior;
    };
    if (current && acknowledged(current)) return current;
    if ((current?.revision ?? 0) !== revision) throw conflict();
    const recoverStart = async () => {
      const saved = await this.find(userId, sql`start_request_id = ${requestId}`);
      if (saved && saved.messages[0]?.content !== text) throw conflict();
      return saved;
    };
    if (!current) {
      const saved = await recoverStart();
      if (saved) return saved;
    }
    const { KASHKA_BASE_URL: baseURL, KASHKA_API_KEY: apiKey } = this.config;
    if (!baseURL || !apiKey) throw new WebHttpError(503, "Kashka is unavailable.");
    const messages: ToyMessage[] = [...(current?.messages ?? []), { role: "user", content: text, requestId }];
    const body = completionBody(messages);
    const client = new OpenAI({ baseURL, apiKey, organization: null, project: null, maxRetries: 0, timeout: 90_000, logLevel: "off" });
    let answer: string | undefined | null;
    try {
      const result = await client.chat.completions.create(body, { signal });
      answer = result.choices[0]?.message?.content;
    } catch (error) {
      if (error instanceof OpenAI.APIError && error.status === 413) throw new WebHttpError(413, "Message is too long.");
      if (error instanceof OpenAI.APIError && error.status === 429) throw new WebHttpError(429, "Kashka is busy.");
      throw new WebHttpError(502, "Kashka did not respond.");
    }
    if (typeof answer !== "string" || !answer.trim()) throw new WebHttpError(502, "Kashka did not respond.");
    signal.throwIfAborted();
    messages.push({ role: "assistant", content: answer });
    const id = current?.id ?? crypto.randomUUID();
    const title = current?.title ?? short(text);
    const preview = short(answer);
    const lastActivity = Date.now();
    // Never hold a database lock during inference. A stale tab cannot overwrite another reply.
    if (current) {
      const saved = await queryOne(this.db, sql`update toybox_threads set preview = ${preview}, updated_at = ${lastActivity},
        messages = ${JSON.stringify(messages)}, revision = revision + 1
        where id = ${id} and user_id = ${userId} and toy = 'kashka' and revision = ${revision} returning id`);
      if (!saved) {
        const latest = await this.history(userId, id);
        if (acknowledged(latest)) return latest;
        throw conflict();
      }
    } else {
      const inserted = await queryOne(this.db, sql`insert into toybox_threads (id, user_id, toy, start_request_id, title, preview, updated_at, revision, messages)
        values (${id}, ${userId}, 'kashka', ${requestId}, ${title}, ${preview}, ${lastActivity}, 1, ${JSON.stringify(messages)})
        on conflict (user_id, toy, start_request_id) do nothing returning id`);
      if (!inserted) {
        const saved = await recoverStart();
        if (!saved) throw conflict();
        return saved;
      }
    }
    return { id, title, preview, lastActivity, messages, revision: revision + 1 };
  }
}

import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { queryOne, type SqlExecutor } from "../db/sql.js";

export type EnrollmentPrompt = "pending" | "offered" | "enrolled";
export type PasskeyDeviceType = "singleDevice" | "multiDevice";

export interface StoredPasskey {
  id: string;
  userId: number;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  deviceType: PasskeyDeviceType;
  backedUp: boolean;
  aaguid: string;
  name: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PasskeyAccount { userId: number; userHandle: string; prompt: EnrollmentPrompt }

interface PasskeyRow {
  id: string; user_id: number; public_key: string; counter: number; transports: string; device_type: PasskeyDeviceType;
  backed_up: number; aaguid: string; name: string; created_at: number; last_used_at: number | null;
}

const transports = (value: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
};
const passkey = (row: PasskeyRow): StoredPasskey => ({
  id: row.id, userId: Number(row.user_id), publicKey: Buffer.from(row.public_key, "base64url"), counter: Number(row.counter),
  transports: transports(row.transports), deviceType: row.device_type, backedUp: Number(row.backed_up) === 1, aaguid: row.aaguid,
  name: row.name, createdAt: Number(row.created_at), lastUsedAt: row.last_used_at === null ? null : Number(row.last_used_at),
});

/** Credential public keys and the one-time enrollment offer, stored per Telegram account. */
export class WebPasskeyStore {
  constructor(private readonly db: SqlExecutor, private readonly now: () => number = Date.now) {}

  async account(userId: number): Promise<PasskeyAccount | undefined> {
    const row = await queryOne<{ user_handle: string; enrollment_prompt: EnrollmentPrompt }>(this.db, sql`
      select user_handle, enrollment_prompt from web_passkey_accounts where user_id = ${userId}
    `);
    return row && { userId, userHandle: row.user_handle, prompt: row.enrollment_prompt };
  }

  /** Creates the account's WebAuthn user handle the first time it is needed. */
  async ensureAccount(userId: number): Promise<PasskeyAccount> {
    await this.db.execute(sql`
      insert into web_passkey_accounts(user_id, user_handle, enrollment_prompt, updated_at)
      values (${userId}, ${randomBytes(32).toString("base64url")}, 'pending', ${this.now()})
      on conflict(user_id) do nothing
    `);
    return (await this.account(userId))!;
  }

  /**
   * Claims the one-time enrollment offer: true for exactly one caller, while the account has never
   * been offered a passkey and has none. Showing it is the answer, so ignoring it counts too.
   */
  async claimPrompt(userId: number): Promise<boolean> {
    await this.ensureAccount(userId);
    const rows = await this.db.query<{ user_id: number }>(sql`
      update web_passkey_accounts set enrollment_prompt = 'offered', updated_at = ${this.now()}
      where user_id = ${userId} and enrollment_prompt = 'pending'
        and not exists (select 1 from web_passkeys where web_passkeys.user_id = ${userId})
      returning user_id
    `);
    return rows.length === 1;
  }

  async list(userId: number): Promise<StoredPasskey[]> {
    const rows = await this.db.query<PasskeyRow>(sql`select * from web_passkeys where user_id = ${userId} order by created_at, id`);
    return rows.map(passkey);
  }

  async count(userId: number): Promise<number> {
    const row = await queryOne<{ count: number }>(this.db, sql`select count(*) as count from web_passkeys where user_id = ${userId}`);
    return Number(row?.count ?? 0);
  }

  async get(id: string): Promise<StoredPasskey | undefined> {
    const row = await queryOne<PasskeyRow>(this.db, sql`select * from web_passkeys where id = ${id}`);
    return row && passkey(row);
  }

  /**
   * Saves a verified credential and marks the account's enrollment offer as answered. Returns
   * undefined, saving nothing, when the account already holds `limit` passkeys. The account row is
   * updated first, which serializes concurrent registrations for one account: PostgreSQL holds its
   * row lock until commit, and SQLite runs write transactions one at a time.
   */
  async add(value: Omit<StoredPasskey, "createdAt" | "lastUsedAt">, limit: number): Promise<StoredPasskey | undefined> {
    const createdAt = this.now();
    const saved = await this.db.transaction(async tx => {
      await tx.execute(sql`
        update web_passkey_accounts set updated_at = ${createdAt} where user_id = ${value.userId}
      `);
      const row = await queryOne<{ count: number }>(tx, sql`select count(*) as count from web_passkeys where user_id = ${value.userId}`);
      if (Number(row?.count ?? 0) >= limit) return false;
      await tx.execute(sql`
        insert into web_passkeys(id, user_id, public_key, counter, transports, device_type, backed_up, aaguid, name, created_at)
        values (${value.id}, ${value.userId}, ${Buffer.from(value.publicKey).toString("base64url")}, ${value.counter},
          ${JSON.stringify(value.transports)}, ${value.deviceType}, ${value.backedUp ? 1 : 0}, ${value.aaguid}, ${value.name}, ${createdAt})
      `);
      await tx.execute(sql`
        update web_passkey_accounts set enrollment_prompt = 'enrolled', updated_at = ${createdAt} where user_id = ${value.userId}
      `);
      return true;
    });
    return saved ? { ...value, createdAt, lastUsedAt: null } : undefined;
  }

  /**
   * Records a sign-in. The counter only moves forward, so a concurrent replay with a stale
   * counter cannot win the update; returns false when another sign-in got there first.
   */
  async used(id: string, previousCounter: number, counter: number, backedUp: boolean): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(sql`
      update web_passkeys set counter = ${counter}, backed_up = ${backedUp ? 1 : 0}, last_used_at = ${this.now()}
      where id = ${id} and counter = ${previousCounter} returning id
    `);
    return rows.length === 1;
  }

  async rename(userId: number, id: string, name: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(sql`update web_passkeys set name = ${name} where id = ${id} and user_id = ${userId} returning id`);
    return rows.length === 1;
  }

  async delete(userId: number, id: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(sql`delete from web_passkeys where id = ${id} and user_id = ${userId} returning id`);
    return rows.length === 1;
  }
}

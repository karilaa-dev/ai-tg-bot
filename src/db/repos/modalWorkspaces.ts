import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { isUuid } from "../../utils/uuid.js";
import { insertReturning, queryOne, type SqlExecutor } from "../sql.js";

export interface UserVolume {
  deployment_id: string;
  user_id: number;
  app_name: string;
  volume_name: string;
  volume_id: string | null;
}

export interface ChatWorkspace {
  deployment_id: string;
  user_id: number;
  thread_id: string;
  workspace_id: string;
  verified_at: number | null;
}

export interface WorkspaceScope {
  deploymentId: string;
  userId: number;
  threadId: string;
}

export class ModalWorkspacesRepo {
  constructor(private readonly db: SqlExecutor) {}

  async assertReady(deployment: string, appName: string): Promise<void> {
    const mismatch = await queryOne(this.db, sql`
      select 1 from modal_user_volumes
      where deployment_id <> ${deployment} or app_name <> ${appName}
      limit 1
    `);
    if (mismatch) throw new Error("Unexpected Modal deployment or app. Check SANDBOX_DEPLOYMENT_ID and MODAL_APP_NAME.");

    const invalid = await queryOne(this.db, sql`
      select 1 from modal_workspaces w
      left join modal_user_volumes v on v.deployment_id = w.deployment_id and v.user_id = w.user_id
      left join threads t on t.id = w.thread_id
      where t.user_id is null or w.user_id <> t.user_id or v.user_id is null
        or (w.verified_at is not null and v.volume_id is null)
      limit 1
    `);
    if (invalid) throw new Error("Modal workspace owner or volume binding is missing or inconsistent.");

    // Upgraded databases can contain old mappings. Never initialize a blank
    // workspace over a chat whose transfer was interrupted or never completed.
    const legacy = await queryOne(this.db, this.db.dialect === "sqlite"
      ? sql`select 1 from sqlite_schema where type = 'table' and name = 'thread_sandboxes'`
      : sql`select 1 where to_regclass('thread_sandboxes') is not null`);
    if (!legacy) return;
    const receipts = await queryOne(this.db, this.db.dialect === "sqlite"
      ? sql`select 1 from pragma_table_info('modal_workspaces') where name = 'source_sandbox_id'`
      : sql`select 1 from information_schema.columns where table_schema = current_schema()
            and table_name = 'modal_workspaces' and column_name = 'source_sandbox_id'`);
    const pending = await queryOne(this.db, receipts ? sql`
      select 1 from thread_sandboxes s
      left join modal_workspaces w on w.deployment_id = s.deployment_id and w.thread_id = s.thread_id
      where w.verified_at is null or w.source_sandbox_id is null or w.manifest_sha256 is null
        or w.source_sandbox_id <> s.sandbox_id or w.user_id <> s.user_id
      union all
      select 1 from modal_workspaces where source_sandbox_id is not null and verified_at is null
      limit 1
    ` : sql`select 1 from thread_sandboxes limit 1`);
    if (pending) throw new Error("Incomplete Modal workspace transfer. Finish the transfer with the previous bot version before starting.");
  }

  getVolume(deployment: string, userId: number): Promise<UserVolume | undefined> {
    return queryOne(this.db, sql`select * from modal_user_volumes
      where deployment_id = ${deployment} and user_id = ${userId}`);
  }

  async reserveVolume(deployment: string, userId: number, appName: string): Promise<UserVolume> {
    // Persist the opaque name *before* talking to Modal. A retry after a crash
    // finds the same volume. Two databases with identical Telegram IDs do not.
    const existing = await this.getVolume(deployment, userId);
    const volume = existing ?? await insertReturning<UserVolume>(this.db, sql`
      insert into modal_user_volumes(deployment_id, user_id, app_name, volume_name)
      values (${deployment}, ${userId}, ${appName}, ${`tg-${randomUUID()}`})
      on conflict(deployment_id, user_id) do update set volume_name = modal_user_volumes.volume_name
      returning *
    `);
    if (volume.app_name !== appName) throw new Error("The Modal app does not match this user's storage.");
    return volume;
  }

  async bindVolume(volume: UserVolume, id: string): Promise<void> {
    if (!id || (volume.volume_id !== null && volume.volume_id !== id)) {
      throw new Error("Unexpected Modal volume ID. Refusing to substitute an empty volume.");
    }
    if (volume.volume_id === id) return;
    const bound = await queryOne(this.db, sql`
      update modal_user_volumes set volume_id = ${id}
      where volume_name = ${volume.volume_name} and (volume_id is null or volume_id = ${id}) returning volume_id
    `);
    if (!bound) throw new Error("Modal volume binding changed.");
  }

  get(scope: WorkspaceScope): Promise<ChatWorkspace | undefined> {
    return queryOne(this.db, sql`select * from modal_workspaces where deployment_id = ${scope.deploymentId}
      and thread_id = ${scope.threadId} and user_id = ${scope.userId}`);
  }

  async reserve(scope: WorkspaceScope): Promise<ChatWorkspace> {
    const { deploymentId, userId, threadId } = scope;
    if (!isUuid(threadId)) throw new Error("Invalid workspace thread ID.");
    const workspace = await queryOne<ChatWorkspace>(this.db, sql`
      insert into modal_workspaces(deployment_id, user_id, thread_id, workspace_id)
      select ${deploymentId}, t.user_id, t.id, ${randomUUID()} from threads t
      where t.id = ${threadId} and t.user_id = ${userId}
      on conflict(deployment_id, thread_id) do update set workspace_id = modal_workspaces.workspace_id
      returning *
    `);
    if (!workspace || workspace.user_id !== userId) {
      throw new Error("Modal workspace owner mismatch.");
    }
    return workspace;
  }

  async initialized(workspace: ChatWorkspace): Promise<void> {
    const row = await queryOne(this.db, sql`update modal_workspaces set verified_at = coalesce(verified_at, ${Date.now()})
      where workspace_id = ${workspace.workspace_id} returning workspace_id`);
    if (!row) throw new Error("Modal workspace no longer exists.");
  }
}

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
  source_sandbox_id: string | null;
  manifest_sha256: string | null;
  file_count: number | null;
  byte_count: number | null;
  verified_at: number | null;
}

export interface WorkspaceScope {
  deploymentId: string;
  userId: number;
  threadId: string;
}

// File recovery and inventory can run against a stopped, pre-Modal bot.
// Neither operation should have to upgrade the database to check its state.
export async function hasModalSchema(db: SqlExecutor): Promise<boolean> {
  const tables = await db.query(db.dialect === "sqlite"
    ? sql`select name from sqlite_schema where type = 'table' and name in ('modal_user_volumes', 'modal_workspaces')`
    : sql`select 1 where to_regclass('modal_user_volumes') is not null
          union all select 1 where to_regclass('modal_workspaces') is not null`);
  if (tables.length === 1) throw new Error("Incomplete Modal storage schema. Check the database before continuing.");
  return tables.length === 2;
}

export class ModalWorkspacesRepo {
  constructor(private readonly db: SqlExecutor) {}

  // Startup is a database-only check. Never start a VM, create storage, or
  // silently change the provider of an unmigrated thread here.
  async assertReady(deployment: string, provider: "modal" | "e2b", appName: string): Promise<void> {
    const installed = await hasModalSchema(this.db);
    const other = await queryOne(this.db, sql`
      select deployment_id from thread_sandboxes where deployment_id <> ${deployment}
      ${installed ? sql`union all select deployment_id from modal_user_volumes where deployment_id <> ${deployment}` : sql``}
      limit 1
    `);
    if (other) throw new Error("Unexpected sandbox deployment in this database. Check SANDBOX_DEPLOYMENT_ID before starting.");
    if (!installed) {
      if (provider === "modal") throw new Error("Modal storage is missing. Run the offline migration before starting.");
      return;
    }
    if (provider === "e2b") {
      if (await queryOne(this.db, sql`select 1 from modal_user_volumes where deployment_id = ${deployment} limit 1`)) {
        throw new Error("Modal storage already exists. Do not write to stale E2B workspaces. Complete migration or restore the pre-migration backup.");
      }
      return;
    }
    const pending = await queryOne(this.db, sql`
      select s.thread_id from thread_sandboxes s
      left join modal_workspaces w on w.deployment_id = s.deployment_id and w.thread_id = s.thread_id
      left join threads t on t.id = s.thread_id
      where s.deployment_id = ${deployment} and (t.id is null or w.verified_at is null or w.source_sandbox_id is null or w.manifest_sha256 is null
        or w.source_sandbox_id <> s.sandbox_id or w.user_id <> s.user_id or w.user_id <> t.user_id)
      union all
      select w.thread_id from modal_workspaces w
      join modal_user_volumes v on v.deployment_id = w.deployment_id and v.user_id = w.user_id
      where w.deployment_id = ${deployment} and (v.app_name <> ${appName}
        or (w.verified_at is not null and v.volume_id is null)
        or (w.source_sandbox_id is not null and w.verified_at is null))
      limit 1
    `);
    if (pending) throw new Error("Modal workspace migration is incomplete or the app changed. Run the offline migration before starting.");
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

  async reserve(scope: WorkspaceScope, sourceId: string | null): Promise<ChatWorkspace> {
    const { deploymentId, userId, threadId } = scope;
    if (!isUuid(threadId)) throw new Error("Invalid workspace thread ID.");
    const workspace = await queryOne<ChatWorkspace>(this.db, sql`
      insert into modal_workspaces(deployment_id, user_id, thread_id, workspace_id, source_sandbox_id)
      select ${deploymentId}, t.user_id, t.id, ${randomUUID()}, ${sourceId} from threads t
      where t.id = ${threadId} and t.user_id = ${userId}
      on conflict(deployment_id, thread_id) do update set workspace_id = modal_workspaces.workspace_id
      returning *
    `);
    if (!workspace || workspace.user_id !== userId || workspace.source_sandbox_id !== sourceId) {
      throw new Error("Modal workspace owner or source mismatch.");
    }
    return workspace;
  }

  async initialized(workspace: ChatWorkspace): Promise<void> {
    const row = await queryOne(this.db, sql`update modal_workspaces set verified_at = coalesce(verified_at, ${Date.now()})
      where workspace_id = ${workspace.workspace_id} and source_sandbox_id is null returning workspace_id`);
    if (!row) throw new Error("Cannot initialize an imported workspace without verification.");
  }
}

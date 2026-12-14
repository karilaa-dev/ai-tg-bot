import { sql } from "drizzle-orm";
import type { AppConfig } from "../../config.js";
import { createRepos } from "../../db/repos/index.js";
import { ModalWorkspacesRepo, type ChatWorkspace } from "../../db/repos/modalWorkspaces.js";
import { createTextSearch } from "../../db/search.js";
import { queryOne, type SqlExecutor } from "../../db/sql.js";
import { sandboxFileSource } from "../../sandbox/fileSource.js";
import { SANDBOX_FILE_SOURCES } from "../../sandbox/paths.js";
import { IDLE_MS, syncVolume, type Machine, type Provider } from "../client.js";
import { migrationPlan, type LegacyChat, type MigrationPlan } from "./plan.js";
import { verifyCopy, type LegacyReader, type Proof } from "./transfer.js";

interface Pending {
  chat: LegacyChat;
  row: ChatWorkspace;
}

export function confirmPlan(plan: MigrationPlan, digest: string) {
  if (plan.fingerprint !== digest) throw new Error("Migration inventory changed. Review a new offline plan.");
  if (plan.summary.unfinishedTurns) throw new Error("Drain unfinished turns before migrating.");
}

async function saveProof(db: SqlExecutor, row: ChatWorkspace, proof: Proof) {
  const saved = await queryOne<ChatWorkspace>(db, sql`update modal_workspaces
    set manifest_sha256 = ${proof.digest}, file_count = ${proof.files}, byte_count = ${proof.bytes}
    where workspace_id = ${row.workspace_id} and verified_at is null
    and (manifest_sha256 is null or manifest_sha256 = ${proof.digest}) returning *`);
  if (!saved) throw new Error("A pending workspace changed during transfer.");
  return saved;
}

async function activate(tx: SqlExecutor, config: AppConfig, { row, chat }: Pending) {
  const { files } = createRepos(tx, createTextSearch(tx, tx.dialect));
  for (const source of chat.sources) {
    const result = await files.rememberSource(source.file_id, sandboxFileSource(config, {
      sandboxId: row.workspace_id, userId: chat.user_id, threadId: chat.thread_id,
      fileId: source.file_id, size: source.size, contentSha256: source.content_sha256,
      sourceCanonicalPath: `${SANDBOX_FILE_SOURCES}/${source.content_sha256}`, mimeType: source.mime_type,
    }));
    if (result.file_id !== source.file_id) throw new Error("Conflicting Modal file source.");
  }
  const activated = await queryOne(tx, sql`update modal_workspaces set verified_at = ${Date.now()}
    where workspace_id = ${row.workspace_id} and manifest_sha256 = ${row.manifest_sha256}
    and verified_at is null returning workspace_id`);
  if (!activated) throw new Error("A workspace changed during verification.");
}

// A slow E2B export can take longer than the VM's normal three-minute idle
// timeout. Keep the target alive only while a transfer or verification runs.
async function inMachine<T>(
  provider: Provider, user: number, purpose: "import" | "verify", operation: (machine: Machine) => Promise<T>,
) {
  const connect = () => provider.connect(user, true, 2 * 60 * 60_000);
  let opened = await connect();
  if (purpose === "verify" && !opened.created) {
    // An interrupted script may have recorded a successful sync and then died
    // before the writer stopped. Never use that writer as proof of persistence.
    await syncVolume(opened.machine);
    await opened.machine.stop();
    opened = await connect();
    if (!opened.created) {
      opened.machine.detach();
      throw new Error("Another worker is using the migration volume.");
    }
  }
  const { machine } = opened;
  let heartbeat: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    heartbeat ??= machine.run(["true"], 15_000).catch(() => {}).finally(() => { heartbeat = undefined; });
  }, IDLE_MS / 3);
  try { return await operation(machine); }
  finally {
    clearInterval(timer);
    await heartbeat;
    await machine.stop();
  }
}

export async function migrateOffline(
  db: SqlExecutor, config: AppConfig, digest: string, provider: Provider, reader: LegacyReader,
  progress: (message: string) => void = () => {},
) {
  const { SANDBOX_DEPLOYMENT_ID: deployment, MODAL_APP_NAME: app } = config;
  if (config.SANDBOX_PROVIDER !== "modal") throw new Error("Choose the Modal destination.");
  const plan = await migrationPlan(db, deployment);
  confirmPlan(plan, digest);
  const workspaces = new ModalWorkspacesRepo(db);
  // Check every pending owner before resuming any sandbox or reserving storage.
  for (const chat of plan.chats) {
    if (!chat.sandbox_id) continue;
    const saved = await workspaces.get({ deploymentId: deployment, userId: chat.user_id, threadId: chat.thread_id });
    if (!saved?.verified_at && !saved?.manifest_sha256) await reader.check(chat);
  }

  const users = await db.transaction(async tx => {
    confirmPlan(await migrationPlan(tx, deployment), digest);
    const repos = new ModalWorkspacesRepo(tx);
    const pending = new Map<number, Pending[]>();
    const reserved = new Set<number>();
    for (const chat of plan.chats) {
      const user = chat.user_id;
      if (!reserved.has(user)) {
        await repos.reserveVolume(deployment, user, app);
        reserved.add(user);
      }
      const row = await repos.reserve({ deploymentId: deployment, userId: user, threadId: chat.thread_id }, chat.sandbox_id);
      if (row.verified_at || !chat.sandbox_id) continue;
      if (!pending.has(user)) pending.set(user, []);
      pending.get(user)!.push({ row, chat });
    }
    return pending;
  });

  let copied = 0, verified = 0;
  for (const [user, group] of users) {
    const outstanding = group.filter(item => !item.row.manifest_sha256);
    const writer = !outstanding.length ? null : await inMachine(provider, user, "import", async machine => {
      for (const item of outstanding) {
        const proof = await reader.copy(item.chat, item.row, machine);
        await syncVolume(machine);
        item.row = await saveProof(db, item.row, proof);
        progress(`Copied ${++copied} workspace(s) this run.`);
      }
      return machine.id;
    });
    // A receipt is provisional until the same bytes can be read back after
    // terminating the writer and remounting the volume in another VM.
    await inMachine(provider, user, "verify", async machine => {
      if (writer === machine.id) throw new Error("Expected a fresh VM for verification.");
      for (const { row } of group) {
        const proof = await verifyCopy(machine, row);
        if (row.manifest_sha256 !== proof.digest || row.file_count !== proof.files || row.byte_count !== proof.bytes) {
          throw new Error(`Persisted workspace failed verification for thread ${row.thread_id}.`);
        }
        if (proof.quarantinedLinks) progress(`Verified ${proof.quarantinedLinks} quarantined external link(s) in one workspace.`);
      }
    });
    await db.transaction(async tx => {
      confirmPlan(await migrationPlan(tx, deployment), digest);
      for (const item of group) await activate(tx, config, item);
    });
    verified += group.length;
    progress(`Verified ${verified} workspace(s) this run.`);
  }
  await workspaces.assertReady(deployment, "modal", app);
  return { copied, verified, lazy: plan.summary.withoutSandbox, alreadyVerified: plan.summary.mapped - verified };
}

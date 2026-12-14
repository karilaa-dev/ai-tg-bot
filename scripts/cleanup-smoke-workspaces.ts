import { sql } from "drizzle-orm";
import { Sandbox } from "e2b";
import { NotFoundError } from "modal";
import type { AppConfig } from "../src/config.js";
import type { UserVolume } from "../src/db/repos/modalWorkspaces.js";
import type { SqlExecutor } from "../src/db/sql.js";
import { createModalClient } from "../src/modal/client.js";

/** Remove only disposable, randomly namespaced resources from a Pi smoke run. */
export async function cleanupSmokeWorkspaces(config: AppConfig, db: SqlExecutor) {
  const deployment = config.SANDBOX_DEPLOYMENT_ID;
  if (config.DB_URL !== "sqlite::memory:" || !/-smoke-[a-f0-9-]{36}$/.test(deployment)) {
    throw new Error("Refusing to clean a non-test database.");
  }
  if (config.SANDBOX_PROVIDER === "e2b") {
    const rows = await db.query<{ sandbox_id: string }>(sql`
      select sandbox_id from thread_sandboxes where deployment_id = ${deployment}`);
    for (const row of rows) await Sandbox.kill(row.sandbox_id, { apiKey: config.E2B_API_KEY });
    return;
  }
  const rows = await db.query<UserVolume>(sql`
    select * from modal_user_volumes where deployment_id = ${deployment} and volume_id is not null`);
  if (!rows.length) return;
  const client = createModalClient(config);
  try {
    for (const row of rows) {
      const volume = await client.volumes.fromName(row.volume_name);
      if (volume.volumeId !== row.volume_id) throw new Error("Unexpected test volume ID.");
      const sandbox = await client.sandboxes.fromName(row.app_name, row.volume_name).catch(error => {
        if (!(error instanceof NotFoundError)) throw error;
      });
      if (sandbox) {
        try {
          if ((await sandbox.getTags()).volume !== row.volume_id) throw new Error("Unexpected test VM.");
          await sandbox.terminate({ wait: true });
        } finally { sandbox.detach(); }
      }
      await client.volumes.delete(row.volume_name);
    }
  } finally { client.close(); }
}

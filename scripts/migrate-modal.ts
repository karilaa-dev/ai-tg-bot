import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/index.js";
import { ModalWorkspacesRepo } from "../src/db/repos/modalWorkspaces.js";
import { ModalProvider } from "../src/modal/client.js";
import { confirmPlan, migrateOffline } from "../src/modal/migration/copy.js";
import { migrationPlan, migrationProgress } from "../src/modal/migration/plan.js";
import { E2BReader } from "../src/modal/migration/transfer.js";

const { values } = parseArgs({
  args: process.argv.slice(2), strict: true, allowPositionals: false,
  options: { apply: { type: "boolean" }, offline: { type: "boolean" }, plan: { type: "string" },
    "quarantine-external-links": { type: "boolean" } },
});
const { DB_URL, SANDBOX_DEPLOYMENT_ID, E2B_DEPLOYMENT_ID } = process.env;
if (!DB_URL) throw new Error("Set DB_URL explicitly to the existing bot database.");
if (SANDBOX_DEPLOYMENT_ID && E2B_DEPLOYMENT_ID && SANDBOX_DEPLOYMENT_ID !== E2B_DEPLOYMENT_ID) {
  throw new Error("Use the original deployment ID.");
}
const deployment = SANDBOX_DEPLOYMENT_ID ?? E2B_DEPLOYMENT_ID ?? "ai-tg-bot";
if (values.apply && (!values.offline || !values.plan)) {
  throw new Error("Stop all bot processes, back up data, then use --apply --offline --plan <fingerprint>.");
}

// Do not run schema initialization, allocate storage or contact either
// provider while inspecting the source database.
const preview = createDatabase({ DB_URL }, undefined, { readOnly: true });
try {
  const plan = await migrationPlan(preview.db, deployment);
  const { summary, fingerprint } = plan;
  const progress = await migrationProgress(preview.db, deployment);
  console.log(JSON.stringify({ summary, progress, fingerprint }, null, 2));
  if (summary.filesWithoutSource) console.warn("Files without any registered source require separate review.");
  if (values.apply) confirmPlan(plan, values.plan!);
} finally {
  await preview.destroy();
}

if (values.apply) {
  const config = loadConfig({ ...process.env, SANDBOX_PROVIDER: "modal" });
  const reader = new E2BReader(config, values["quarantine-external-links"]);
  const target = createDatabase(config);
  try {
    const provider = new ModalProvider(config, new ModalWorkspacesRepo(target.db));
    try {
      await provider.checkDestination();
      await target.initialize();
      console.log(await migrateOffline(target.db, config, values.plan!, provider, reader, console.log));
    } finally {
      provider.close();
    }
  } finally {
    await target.destroy();
  }
}

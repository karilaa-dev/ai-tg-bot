import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loadConfig, loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { sha256Hex } from "../../src/files/hash.js";
import { checked, createModalClient, ModalProvider, type Machine, type Provider } from "../../src/modal/client.js";
import { migrateOffline } from "../../src/modal/migration/copy.js";
import { migrationPlan } from "../../src/modal/migration/plan.js";
import { importArchive } from "../../src/modal/migration/transfer.js";
import { ModalRuntime } from "../../src/modal/runtime.js";
import { SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import { dockerFixture } from "./docker.js";

const { values } = parseArgs({ args: process.argv.slice(2), strict: true, allowPositionals: false,
  options: { docker: { type: "string" }, live: { type: "boolean" } } });
if (!!values.docker === !!values.live) throw new Error("Specify --docker <local-image> or --live.");
const config = values.docker
  ? loadTestConfig({ SANDBOX_PROVIDER: "modal", MODAL_IMAGE_ID: "im-local" })
  : loadConfig({
    BOT_TOKEN: "TEST:TOKEN", OPENROUTER_API_KEY: "unused", DB_URL: "sqlite::memory:", SANDBOX_PROVIDER: "modal",
    MODAL_TOKEN_ID: process.env.MODAL_TOKEN_ID, MODAL_TOKEN_SECRET: process.env.MODAL_TOKEN_SECRET,
    MODAL_ENVIRONMENT: process.env.MODAL_ENVIRONMENT, MODAL_APP_NAME: process.env.MODAL_APP_NAME,
    MODAL_IMAGE_ID: process.env.MODAL_IMAGE_ID,
  });
const db = createDatabase(config);
const userId = 12345;
const repos = createRepos(db.db, db.search);
const workspaces = repos.modalWorkspaces;
const local = values.docker ? await dockerFixture(values.docker) : undefined;
const client = values.live ? createModalClient(config) : undefined;
const provider = local?.provider ?? new ModalProvider(config, workspaces, client!);
let current: Machine | undefined;
let starts = 0;
const tracked: Provider = {
  async connect(user, allow, required) {
    const { machine, created } = await provider.connect(user, allow, required);
    if (local) {
      const row = await workspaces.getVolume(config.SANDBOX_DEPLOYMENT_ID, user);
      await workspaces.bindVolume(row!, "vo-local-fixture");
    }
    current = machine;
    if (created) starts++;
    return { machine, created };
  },
  close() {},
};
const payload = randomBytes(1024 * 1024 + 47);
const runtime = new ModalRuntime({ config, repos, provider: tracked, downloadTelegramBytes: async () => payload });
const deployment = config.SANDBOX_DEPLOYMENT_ID;

async function timed<T>(label: string, fn: () => Promise<T>) {
  const start = performance.now();
  const result = await fn();
  console.log(`${label} took ${Math.round(performance.now() - start)} ms`);
  return result;
}

async function verifyReconnect() {
  // Exercise the provider's image, volume and resource tag checks without
  // using the runtime's cached handle or authorizing a replacement.
  assert(current);
  const { machine, created } = await provider.connect(userId, false, 30_000);
  try {
    assert.equal(created, false);
    assert.equal(machine.id, current.id);
  } finally {
    machine.detach();
  }
}

async function check() {
  await db.initialize();
  await repos.users.ensure({ tgId: userId });
  const first = { userId, threadId: (await repos.threads.activeForUserTopic(userId, null)).id };
  const second = { userId, threadId: (await repos.threads.create({ userId, topicId: null, title: "Second" })).id };
  await runtime.acquireActivityLease(userId, first.threadId).release();
  assert.equal(await workspaces.getVolume(deployment, userId), undefined);

  // Simulate a legacy chat using the same trusted exporter as the offline CLI.
  // No E2B account, real Telegram credentials or production database are used.
  await repos.threadSandboxes.insertIfAbsent({ ...first, deploymentId: deployment, sandboxId: "synthetic" });
  const helper = await readFile(new URL("../../src/modal/migration/transfer.py", import.meta.url), "utf8");
  const plan = await migrationPlan(db.db, deployment);
  const results = await timed("Migration and fresh mount verification", () =>
    migrateOffline(db.db, config, plan.fingerprint, tracked, {
      async check() {},
      async copy(chat, row, machine) {
        const token = randomUUID();
        checked(await machine.run(["bash", "-ec", `
          mkdir -p /home/user/workspace/folder /home/user/telegram-files
          cd /home/user/workspace
          printf draft > 'folder/.hidden file'
          ln -s 'folder/.hidden file' link
          ln -s /usr/bin/python3 external
          printf 'echo ok' > script && chmod 700 script
        `], 60_000));
        const exported = checked(await machine.run(["/usr/bin/python3", "-I", "-c", helper, "export", token,
          "--quarantine-external-links"], 60_000));
        const archive = checked(await machine.run(["cat", "/tmp/chat-" + token + ".tgz"], 30_000));
        const proof = await importArchive(config, chat, row, machine, JSON.parse(exported.toString()),
          new Blob([new Uint8Array(archive)]).stream(), true);
        assert.equal(proof.quarantinedLinks, 1);
        return proof;
      },
    }));
  assert.equal(results.verified, 1);
  current = undefined;
  const bash = async (threadId: string, script: string, stdin = "", timeoutMs = 30_000) => {
    const result = await runtime.execute({ userId, threadId, command: "bash", args: ["-ec", script], env: {},
      stdin, workingDir: SANDBOX_WORKSPACE, timeoutMs, maxOutputChars: 4000 });
    assert.equal(result.exitCode, 0, result.stderr || result.error || "Command failed.");
    return result.stdout;
  };
  const before = starts;
  await timed("First two chats in one VM", () => Promise.all([
    bash(first.threadId, `
      test "$(id -u)" = 1000 && test ! -e /workspace && test -z "$MODAL_TOKEN_SECRET" || exit 1
      test "$(cat link)" = draft && test -x script || exit 1
      test ! -L external && test ! -e external && test ! -e ../.external-links.json || exit 1
      cat > shared.txt`, "first"),
    bash(second.threadId, "test ! -e link && test ! -e folder || exit 1; cat > shared.txt", "second"),
  ]));
  assert.equal(starts - before, 1);
  assert.equal(await timed("Warm command", () => bash(first.threadId, "cat shared.txt")), "first");
  assert.equal(await bash(second.threadId, "cat shared.txt"), "second");
  if (values.live) {
    await verifyReconnect();
    const cpuCount = await bash(first.threadId, "nproc");
    console.log(`Reconnected to the same VM. Guest reports ${cpuCount.trim()} CPUs.`);
    await bash(first.threadId, "curl -fsS --max-time 15 https://example.com/ >/dev/null");
  }

  const input = { ...first, virtualPath: `${SANDBOX_WORKSPACE}/nested/input.bin`, bytes: payload };
  await runtime.writeWorkspaceFile(input);
  const snapshot = await runtime.readWorkspaceFile({ ...input, preserveSource: true, maxBytes: payload.length });
  assert.deepEqual(snapshot.bytes, payload);
  await runtime.writeWorkspaceFile({ ...input, bytes: Buffer.from("modified") });
  assert(snapshot.sourceCanonicalPath);
  const file = await repos.files.insertFile({ ...first, type: "other", name: "upload.bin",
    contentSha256: sha256Hex(payload), size: payload.length, isInline: false });
  const [ref] = await repos.files.rememberTelegramFileRefs(file.id, { direction: "inbound", mediaKind: "document",
    refs: [{ fileId: "fake-tg", size: payload.length, primary: true }] });
  const restored = await runtime.materializeFiles({ ...first, files: [{
    fileId: file.id, messageId: null, name: file.name, mimeType: null, expectedSize: payload.length,
    expectedSha256: sha256Hex(payload), telegramRefs: [{
      id: ref!.id, telegramFileId: "fake-tg", telegramSize: payload.length, direction: "inbound",
      mediaKind: "document", isPrimary: true, lastSeenAt: Date.now(),
    }],
  }] });
  const attachment = restored.files[0]?.path;
  assert(attachment, JSON.stringify(restored));
  await bash(first.threadId, `test -r '${attachment}' && test ! -w '${attachment}' && test ! -w /home/user/telegram-files`);
  await bash(second.threadId, `test ! -e '${attachment}'`);
  await stop();
  const source = await timed("First snapshot read after VM termination", () => runtime.readSourceFile({
    ...first, canonicalPath: snapshot.sourceCanonicalPath!, maxBytes: payload.length, sandboxId: snapshot.sandboxId,
  }));
  assert.deepEqual(source, payload);
  assert.equal(await bash(first.threadId, "cat nested/input.bin"), "modified");
  assert.equal(await bash(second.threadId, "cat shared.txt"), "second");
  assert.equal(starts - before, 2);
  await timed("Toolbox contract", () => bash(first.threadId, "tool-contract.sh", "", 300_000));
  console.log("Two chats, attachments, migration, VM replacement and snapshot checks passed.");
}

async function stop() {
  if (current && await current.running()) await current.stop();
  current = undefined;
}

try {
  await check();
} finally {
  try {
    await stop();
    await runtime.dispose();
    await local?.cleanup();
    if (client) {
      const row = await workspaces.getVolume(deployment, userId);
      if (row?.volume_id) {
        const testVolume = await client.volumes.fromName(row.volume_name);
        assert.equal(testVolume.volumeId, row.volume_id);
        await client.volumes.delete(row.volume_name);
      }
    }
  } finally {
    provider.close();
    await db.destroy();
  }
}

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { loadConfig, loadTestConfig } from "../../src/config.js";
import { hasAppIsolation } from "../../src/codex/apps.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { sha256Hex } from "../../src/files/hash.js";
import { createModalClient, ModalProvider, type Machine, type Provider } from "../../src/modal/client.js";
import { ModalRuntime } from "../../src/modal/runtime.js";
import { SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import { CODEX_SKILLS } from "../../modal-template/image.js";
import { codexMedia } from "../../test/helpers/codexMedia.js";
import { checkCodexRollouts } from "./rollouts.js";
import { dockerFixture } from "./docker.js";

const { values } = parseArgs({ args: process.argv.slice(2), strict: true, allowPositionals: false,
  options: { docker: { type: "string" }, live: { type: "boolean" }, codex: { type: "boolean" } } });
if (!!values.docker === !!values.live) throw new Error("Specify --docker <local-image> or --live.");
const config = values.docker
  ? loadTestConfig({ MODAL_IMAGE_ID: "im-local" })
  : loadConfig({
    BOT_TOKEN: "TEST:TOKEN", DB_URL: "sqlite::memory:",
    ...(values.codex ? { CODEX_AUTH_DIR: process.env.CODEX_AUTH_DIR, CODEX_AUTH_FILE: process.env.CODEX_AUTH_FILE,
      CODEX_MODEL: process.env.CODEX_MODEL, OPENAI_API_KEY: process.env.OPENAI_API_KEY, CODEX_TURN_TIMEOUT_MS: "180000" } : {}),
    MODAL_TOKEN_ID: process.env.MODAL_TOKEN_ID, MODAL_TOKEN_SECRET: process.env.MODAL_TOKEN_SECRET,
    MODAL_ENVIRONMENT: process.env.MODAL_ENVIRONMENT, MODAL_APP_NAME: process.env.MODAL_APP_NAME,
    MODAL_IMAGE_ID: process.env.MODAL_IMAGE_ID,
    MODAL_CPU_LIMIT: process.env.MODAL_CPU_LIMIT, MODAL_MEMORY_LIMIT_MIB: process.env.MODAL_MEMORY_LIMIT_MIB,
  });
const db = createDatabase(config);
const userId = 12345;
const repos = createRepos(db.db, db.search);
const workspaces = repos.modalWorkspaces;
const local = values.docker ? await dockerFixture(values.docker, values.codex) : undefined;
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
const media = local && values.codex ? codexMedia() : [];
const runtime = new ModalRuntime({ config, repos, provider: tracked,
  downloadTelegramBytes: async id => media.find(([, name]) => name === id)?.[2] ?? payload,
});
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
      mkdir -p folder && printf draft > 'folder/.hidden file'
      ln -s 'folder/.hidden file' link
      printf 'echo ok' > script && chmod 700 script
      cat > shared.txt`, "first"),
    bash(second.threadId, "test ! -e link && test ! -e folder || exit 1; cat > shared.txt", "second"),
  ]));
  assert.equal(starts - before, 1);
  assert.equal(await timed("Warm command", () => bash(first.threadId, "cat shared.txt")), "first");
  assert.equal(await bash(second.threadId, "cat shared.txt"), "second");
  // Exercise the trusted receiver and its per-command staging path without a signed URL.
  const receiver = await runtime.execute({
    ...first, command: "/usr/bin/python3", args: ["-I", "/usr/local/libexec/save-sound.py"], env: {},
    stdin: "[]", workingDir: SANDBOX_WORKSPACE, timeoutMs: 30_000, maxOutputChars: 1000,
  });
  assert.equal(receiver.exitCode, 0, receiver.stderr || receiver.error);
  await bash(first.threadId, `mkdir -p .codex && cat > .codex/config.toml <<'TOML'
model = "workspace-override"
[features]
multi_agent_v2 = true
goals = true
apps = true
plugins = true
remote_plugin = true
[agents]
enabled = true
[tools.update_plan]
enabled = true
[plugins._default]
enabled = true
[apps._default]
enabled = true
TOML`);
  await timed("App Server transport, skills and isolation", () => runtime.withCodex(first, async rpc => {
    const cwd = SANDBOX_WORKSPACE;
    assert(await hasAppIsolation(rpc, rpc.signal), "Missing managed Codex app isolation policy.");
    const catalog = await rpc.request("skills/list", { cwds: [cwd], forceReload: true });
    const skills = (catalog.data as Array<{ skills: Array<{ name: string; enabled: boolean; path: string }> }>)[0]?.skills;
    for (const name of CODEX_SKILLS) assert(skills?.some(skill => skill.name === name && skill.enabled), name);
    assert.equal(skills?.find(skill => skill.name === "generate-audio")?.path, "/etc/codex/skills/generate-audio/SKILL.md");
    assert(!skills?.some(skill => skill.name === "video-understanding" && skill.enabled));
    // Exercise the normal credential channel using a dummy value. Never infer here.
    await rpc.request("account/login/start", { type: "apiKey", apiKey: "sk-local-fixture" });
    const { thread } = await rpc.request("thread/start", { cwd, permissions: "chat", approvalPolicy: "never", model: config.CODEX_MODEL });
    assert(thread);
    const configRead = await rpc.request("config/read", { cwd, includeLayers: true });
    const effective = configRead.config as {
      model?: string; features: Record<string, boolean>;
      agents: { enabled: boolean };
      plugins: { _default: { enabled: boolean } }; apps: { _default: { enabled: boolean } };
    };
    assert.notEqual(effective.model, "workspace-override");
    for (const feature of ["multi_agent_v2", "goals", "apps", "plugins", "remote_plugin", "recommended_plugins", "skill_mcp_dependency_install"]) {
      assert.equal(effective.features[feature], false, feature);
    }
    assert.equal(effective.agents.enabled, false);
    // In this protocol version the typed tools summary contains only web_search.
    // Check the raw active layers here and the actual tool catalog in responses.ts.
    const layers = configRead.layers as Array<{
      disabledReason?: string; config: { tools?: { update_plan?: { enabled?: boolean } } };
    }>;
    const plans = layers.filter(layer => !layer.disabledReason).map(layer => layer.config.tools?.update_plan?.enabled);
    assert.deepEqual(plans.filter(value => value !== undefined), [false]);
    assert.equal(effective.apps._default.enabled, false);
    assert.equal(effective.plugins._default.enabled, false);
    const installed = await rpc.request("plugin/installed", { cwds: [cwd] });
    assert.deepEqual((installed.marketplaces as { plugins: unknown[] }[]).flatMap(m => m.plugins), []);
    // The outer stream must not hold the thread queue while a nested tool is running.
    assert.equal(await bash(first.threadId, "cat shared.txt"), "first");
    // Codex exec_command runs a login shell by default. /etc/profile can
    // override the runtime PATH even if the non-login toolbox contract passes.
    const command = await rpc.request("command/exec", { cwd, permissionProfile: "chat", command: ["bash", "-lec", `
      test "$(id -u)" = 1000
      test ! -e /workspace
      test -d /home/user/sound
      test ! -w /home/user/sound
      test ! -e ~/.codex/auth.json
      test -z "$OPENAI_API_KEY$OPENROUTER_API_KEY$MODAL_TOKEN_SECRET$TELEGRAM_BOT_TOKEN"
      test "$(cat shared.txt)" = first
      if ls ~/.codex/sessions >/dev/null 2>&1; then exit 41; fi
      if touch ~/.codex/sessions/forbidden 2>/dev/null; then exit 42; fi
      if touch /home/user/telegram-files/forbidden 2>/dev/null; then exit 43; fi
      if touch ~/.codex/config.toml 2>/dev/null; then exit 44; fi
      if ls ~/.codex/cache >/dev/null 2>&1; then exit 48; fi
      if test -w /etc/codex/requirements.toml; then exit 49; fi
      if [[ ! /proc/1/ns/pid -ef /proc/self/ns/pid ]]; then
        for dir in /proc/1 /proc/2; do if ls "$dir" >/dev/null 2>&1; then exit 45; fi; done
      fi
      for db in ~/.codex/*.sqlite; do if test -r "$db"; then exit 46; fi; done
      # The command's own PID 1 can have comm "codex". Only allow the
      # Linux sandbox helper in this PID namespace, never the App Server.
      for proc in /proc/[0-9]*; do
        grep -qx codex "$proc/comm" 2>/dev/null || continue
        IFS= read -r -d '' argv0 < "$proc/cmdline" || exit 47
        [[ "$argv0" == codex-linux-sandbox && "$proc/ns/pid" -ef /proc/self/ns/pid ]] || exit 47
        grep -Eq '^NSpid:[[:space:]]+[0-9]+[[:space:]]+1$' "$proc/status" || exit 47
      done
      node -e 'require("fs").writeFileSync("node-check","yes")'
      bun --version
      if command -v playwright-core; then exit 50; fi
      printf '<main>Local preview</main>' > preview.html
      chromium-headless-shell --no-sandbox --disable-dev-shm-usage --window-size=390,844 --screenshot="$PWD/web-check.png" "file://$PWD/preview.html"
      python -c 'from PIL import Image; assert Image.open("web-check.png").size == (390, 844)'
      python -c 'import requests, bs4'
      python3 -c 'import pathlib, numpy, PIL; assert pathlib.Path("node-check").read_text() == "yes"'
      ffmpeg -v error -f lavfi -i color=blue:s=32x32 -frames:v 1 -threads 1 -y check.png
      printf ok > native.txt
    `] });
    assert.equal(command.exitCode, 0, String(command.stderr));
    const toolbox = await timed("Native toolbox contract", () => rpc.request("command/exec", {
      cwd, permissionProfile: "chat", command: ["bash", "-ec", "tool-contract.sh"], timeoutMs: 300_000,
    }, undefined, 330_000));
    assert.equal(toolbox.exitCode, 0, String(toolbox.stderr).slice(-2500));
  }));
  assert.equal(await bash(first.threadId, "cat native.txt"), "ok");
  await bash(second.threadId, "test ! -e native.txt");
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
  await bash(first.threadId, 'test "$(cat link)" = draft && test -x script');
  await bash(second.threadId, "test ! -e link && test ! -e folder");
  assert.equal(await bash(second.threadId, "cat shared.txt"), "second");
  assert.equal(starts - before, 2);
  console.log("Two chats, attachments, VM replacement and snapshot checks passed.");
}

async function stop() {
  if (current && await current.running()) await current.stop();
  current = undefined;
}

try {
  if (values.codex) {
    await db.initialize();
    await checkCodexRollouts({ config, db, repos, runtime, userId, stop, media });
  } else await check();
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

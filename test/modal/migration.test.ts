import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { FileNotFoundError, Sandbox, type SandboxInfo } from "e2b";
import { afterEach, expect, it, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { sha256Hex } from "../../src/files/hash.js";
import { LocalFileStore } from "../../src/files/localStore.js";
import type { Machine, MachineInput } from "../../src/modal/client.js";
import { confirmPlan, migrateOffline } from "../../src/modal/migration/copy.js";
import { checkLegacyOwner, migrationPlan, migrationProgress } from "../../src/modal/migration/plan.js";
import { E2BReader, importArchive } from "../../src/modal/migration/transfer.js";
import { sandboxFileSource } from "../../src/sandbox/fileSource.js";
import { createCommandRuntime } from "../../src/sandbox/runtime.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const bytes = Buffer.from("hello");
const digest = sha256Hex(bytes);
const manifest = { sha256: "a".repeat(64), files: 1, bytes: 5, snapshots: { [digest]: 5 } };
const stream = () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "bot-modal-migrate-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const config = loadTestConfig({ SANDBOX_PROVIDER: "modal", MODAL_IMAGE_ID: "im-test", FILE_STORAGE_PATH: root,
    DB_URL: `sqlite:${root}/migration.db` });
  const deploy = config.SANDBOX_DEPLOYMENT_ID;
  const app = config.MODAL_APP_NAME;
  const database = createDatabase(config);
  cleanup.push(() => database.destroy());
  await database.initialize();
  const db = database.db;
  const repos = createRepos(db, database.search);
  const userId = 4200;
  for (const tgId of [userId, 4201]) await repos.users.ensure({ tgId, lang: "en" });
  const threadId = (await repos.threads.activeForUserTopic(userId, null)).id;
  const other = (await repos.threads.activeForUserTopic(4201, null)).id;
  const second = (await repos.threads.create({ userId, topicId: null, title: "second" })).id;
  const scope = { deploymentId: deploy, userId, threadId };
  for (const id of [threadId, second]) {
    await repos.threadSandboxes.insertIfAbsent({ ...scope, threadId: id, sandboxId: "old-" + id });
  }
  await db.execute(sql`insert into legacy_uuid_ids(kind,legacy_id,uuid) values ('thread','110',${threadId})`);
  const file = await repos.files.insertFile({ userId, threadId, type: "txt", name: "hello.txt", size: bytes.length,
    contentSha256: digest, isInline: false });
  const source = sandboxFileSource({ ...config, SANDBOX_PROVIDER: "e2b" }, {
    threadId, userId, sandboxId: "old-" + threadId, size: bytes.length, fileId: file.id,
    sourceCanonicalPath: "/home/user/workspace/hello.txt", contentSha256: digest,
  });
  source.locator.thread_id = 110;
  await repos.files.rememberSource(file.id, source);
  const plan = await migrationPlan(db, deploy);
  const check = vi.fn(async () => {});
  const copies = vi.fn(async () => ({
    digest: sha256Hex(JSON.stringify([manifest.sha256, 1, 5, [[digest, 5]]])), files: 1, bytes: 5,
  }));
  const stops = vi.fn(async () => {});
  const output = { manifest };
  const run = vi.fn(async (argv: string[], _timeout: number, _input?: MachineInput) => ({
    stdout: Buffer.from(argv.includes("verify") || argv.includes("import") ? JSON.stringify(output.manifest) : ""),
    stderr: "", exitCode: 0,
  }));
  const connect = vi.fn(async (owner: number) => {
    const row = (await repos.modalWorkspaces.getVolume(deploy, owner))!;
    await repos.modalWorkspaces.bindVolume(row, "vo-test-" + owner);
    const machine: Machine = {
      id: randomUUID(), startedAt: Date.now(), run, running: async () => true, stop: stops, detach: () => {},
    };
    return { machine, created: true };
  });
  const perform = () => migrateOffline(db, config, plan.fingerprint, { connect, close: vi.fn() }, { check, copy: copies });
  const chat = plan.chats.find(c => c.thread_id === threadId)!;
  return { db, plan, repos, config, perform, check, copies, connect, stops, run, scope, file, deploy, app, other, output, chat };
}

it("permits legacy attachment recovery before schema upgrades but blocks partial or foreign storage", async () => {
  const { db, config, deploy, app, repos } = await fixture();
  await db.execute(sql`drop table modal_workspaces`);
  await expect(repos.modalWorkspaces.assertReady(deploy, "e2b", app)).rejects.toThrow(/Incomplete Modal storage/);
  await expect(migrationProgress(db, deploy)).rejects.toThrow(/Incomplete Modal storage/);
  await db.execute(sql`drop table modal_user_volumes`);
  const preview = createDatabase(config, undefined, { readOnly: true });
  cleanup.push(() => preview.destroy());
  const legacy = createRepos(preview.db, preview.search);
  const runtime = await createCommandRuntime({ config: { ...config, SANDBOX_PROVIDER: "e2b" }, repos: legacy });
  await runtime.dispose();
  await expect(legacy.modalWorkspaces.assertReady("other", "e2b", app)).rejects.toThrow(/deployment/);
  await expect(legacy.modalWorkspaces.assertReady(deploy, "modal", app)).rejects.toThrow(/offline migration/);
});

it("plans read-only against a pre-Modal database and checks numeric legacy metadata against the exact binding", async () => {
  const { db, config, plan, deploy, chat } = await fixture();
  await db.execute(sql`drop table modal_workspaces`);
  await db.execute(sql`drop table modal_user_volumes`);
  const preview = createDatabase(config, undefined, { readOnly: true });
  cleanup.push(() => preview.destroy());
  expect(await migrationPlan(preview.db, deploy)).toEqual(plan);
  expect(await migrationProgress(preview.db, deploy)).toEqual({ copied: 0, verified: 0, bytes: 0 });
  expect(plan.summary).toMatchObject({ users: 2, chats: 3, mapped: 2, withoutSandbox: 1, sandboxSources: 1 });
  await expect(preview.db.execute(sql`delete from threads`)).rejects.toThrow();
  const info = { sandboxId: chat.sandbox_id!, state: "paused", metadata: {
    deployment: deploy, app: "ai-tg-bot", telegram_user_id: "4200", thread_id: "110",
  } };
  checkLegacyOwner(deploy, chat, info);
  for (const patch of [{ sandboxId: "wrong" }, { state: "running" }, { metadata: { ...info.metadata, thread_id: "119" } },
    { metadata: { ...info.metadata, telegram_user_id: "4201" } }]) {
    expect(() => checkLegacyOwner(deploy, chat, { ...info, ...patch })).toThrow(/metadata/);
  }
  await expect(migrationPlan(db, "other")).rejects.toThrow(/deployment/);
  expect(() => confirmPlan({ ...plan, summary: { ...plan.summary, unfinishedTurns: 1 } }, plan.fingerprint)).toThrow(/Drain/);
});

it("does not touch a VM if the plan changed or one provider binding fails preflight", async () => {
  const { check, connect, perform, repos, deploy, scope } = await fixture();
  check.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("ownership"));
  await expect(perform()).rejects.toThrow("ownership");
  expect(await repos.modalWorkspaces.getVolume(deploy, scope.userId)).toBeUndefined();
  await repos.threads.create({ userId: scope.userId, topicId: null, title: "after plan" });
  await expect(perform()).rejects.toThrow(/inventory changed/);
  expect(connect).not.toHaveBeenCalled();
});

it("moves every mapped chat per owner, retains old sources and leaves the other user's volume cold", async () => {
  const { db, perform, copies, connect, stops, scope, other, repos, file, app, deploy } = await fixture();
  await expect(repos.modalWorkspaces.assertReady(deploy, "modal", app)).rejects.toThrow(/incomplete/);
  await repos.modalWorkspaces.assertReady(deploy, "e2b", app);
  expect(await perform()).toEqual({ copied: 2, verified: 2, alreadyVerified: 0, lazy: 1 });
  expect(connect.mock.calls.map(args => args[0])).toEqual([scope.userId, scope.userId]);
  expect(copies).toHaveBeenCalledTimes(2);
  expect(stops).toHaveBeenCalledTimes(2);
  expect(await migrationProgress(db, deploy)).toEqual({ copied: 2, verified: 2, bytes: 10 });
  const row = (await repos.modalWorkspaces.get(scope))!;
  expect(row.verified_at).toBeGreaterThan(0);
  const cold = await repos.modalWorkspaces.get({ ...scope, userId: 4201, threadId: other });
  expect(cold?.verified_at).toBeNull();
  expect((await repos.modalWorkspaces.getVolume(deploy, 4201))?.volume_id).toBeNull();
  const sources = await repos.files.listSources(file.id);
  expect(sources.map(s => s.transport).sort()).toEqual(["e2b", "modal"]);
  expect(JSON.parse(sources.find(s => s.transport === "modal")!.locator_json)).toMatchObject({
    thread_id: scope.threadId, workspace_id: row.workspace_id, sha256: digest,
  });
  await repos.modalWorkspaces.assertReady(deploy, "modal", app);
  await expect(repos.modalWorkspaces.assertReady(deploy, "e2b", app)).rejects.toThrow(/stale/);
  await expect(repos.modalWorkspaces.assertReady(deploy, "modal", "new-app")).rejects.toThrow(/app/);
  expect(await perform()).toEqual({ copied: 0, verified: 0, alreadyVerified: 2, lazy: 1 });
  expect(connect).toHaveBeenCalledTimes(2);
});

it("publishes no new file source on failed remount and retries from the last verified checksum", async () => {
  const { perform, copies, output, file, repos, deploy, app, scope } = await fixture();
  output.manifest = { ...manifest, sha256: "b".repeat(64) };
  await expect(perform()).rejects.toThrow(/verification/);
  expect((await repos.modalWorkspaces.get(scope))?.verified_at).toBeNull();
  expect((await repos.files.listSources(file.id)).map(s => s.transport)).toEqual(["e2b"]);
  await expect(repos.modalWorkspaces.assertReady(deploy, "modal", app)).rejects.toThrow(/incomplete/);
  output.manifest = manifest;
  expect(await perform()).toMatchObject({ copied: 0, verified: 2 });
  expect(copies).toHaveBeenCalledTimes(2);
});

it("resumes after an interrupted copy without overwriting the committed chat", async () => {
  const { perform, copies } = await fixture();
  copies.mockResolvedValueOnce(await copies.getMockImplementation()!()).mockRejectedValueOnce(new Error("disconnect"));
  await expect(perform()).rejects.toThrow(/disconnect/);
  expect(await perform()).toMatchObject({ copied: 1, verified: 2 });
  expect(copies).toHaveBeenCalledTimes(3);
});

it("recovers missing immutable sources only from a host copy matching the canonical hash", async () => {
  const { config, connect, run, file, scope, repos, app, deploy, chat, output } = await fixture();
  await repos.modalWorkspaces.reserveVolume(deploy, scope.userId, app);
  const { machine } = await connect(scope.userId);
  const row = await repos.modalWorkspaces.reserve(scope, chat.sandbox_id);
  const base = { ...manifest, files: 0, bytes: 0, snapshots: {} };
  output.manifest = base;
  const store = new LocalFileStore(config.FILE_STORAGE_PATH);
  await store.write(file.id, Buffer.from("wrong"));
  await expect(importArchive(config, chat, row, machine, base, stream())).rejects.toThrow(/corrupt/);
  await store.remove(file.id);
  await store.write(file.id, bytes);
  expect(await importArchive(config, chat, row, machine, base, stream())).toMatchObject({ files: 1, bytes: 5 });
  expect(run.mock.calls.at(-1)?.[0]).toContain("snapshot");
  expect(run.mock.calls.at(-1)?.[2]).toEqual(bytes);
});

async function readerFixture() {
  const { config, scope, chat, app, deploy, connect, repos } = await fixture();
  await repos.modalWorkspaces.reserveVolume(deploy, scope.userId, app);
  const { machine } = await connect(scope.userId);
  const row = await repos.modalWorkspaces.reserve(scope, chat.sandbox_id);
  const info: SandboxInfo = {
    sandboxId: chat.sandbox_id!, state: "paused", templateId: "old", startedAt: new Date(), endAt: new Date(),
    cpuCount: 2, memoryMB: 2048, envdVersion: "test",
    metadata: { deployment: deploy, app: "ai-tg-bot", telegram_user_id: String(chat.user_id), thread_id: chat.thread_id },
  };
  const getInfo = vi.spyOn(Sandbox, "getInfo").mockResolvedValue(info);
  const pause = vi.spyOn(Sandbox, "pause").mockResolvedValue(true);
  return { config, info, getInfo, pause, reader: new E2BReader(config), chat, row, machine };
}

it("requires explicit quarantine on both ends and verifies the number of inert link records", async () => {
  const { config, info, chat, row, machine } = await readerFixture();
  const data = { ...manifest, quarantinedLinks: 2 };
  const source = {
    getInfo: vi.fn().mockResolvedValue({ ...info, state: "running" }),
    commands: { run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: JSON.stringify(data) }) },
    files: { read: vi.fn(async () => stream()), remove: vi.fn() },
    pause: vi.fn(),
  };
  vi.spyOn(Sandbox, "connect").mockResolvedValue(source as unknown as Sandbox);
  await expect(importArchive(config, chat, row, machine, data, stream())).rejects.toThrow(/Unexpected external link/);
  expect(machine.run).not.toHaveBeenCalled();
  await expect(importArchive(config, chat, row, machine, data, stream(), true)).rejects.toThrow(/link count/);
  vi.mocked(machine.run).mockResolvedValueOnce({ stdout: Buffer.from(JSON.stringify(data)), stderr: "", exitCode: 0 });
  await expect(new E2BReader(config, true).copy(chat, row, machine)).resolves.toMatchObject({ quarantinedLinks: 2 });
  expect(source.commands.run.mock.calls[0]?.[0]).toMatch(/'--quarantine-external-links'$/);
  expect(vi.mocked(machine.run).mock.calls.at(-1)?.[0].at(-1)).toBe("--quarantine-external-links");
  expect(source.files.remove).toHaveBeenCalledOnce();
  expect(source.pause).toHaveBeenCalledWith({ mode: "full" });
});

it("pauses an old VM after ambiguous resume, only if its live ownership still matches", async () => {
  const { info, getInfo, pause, reader, chat, row, machine } = await readerFixture();
  vi.spyOn(Sandbox, "connect").mockRejectedValue(new Error("connection interrupted"));
  getInfo.mockResolvedValueOnce(info).mockResolvedValueOnce({ ...info, state: "running" });
  await expect(reader.copy(chat, row, machine)).rejects.toThrow(/interrupted/);
  expect(pause).toHaveBeenCalledWith(chat.sandbox_id, expect.objectContaining({ mode: "full" }));
  expect(getInfo).toHaveBeenCalledTimes(3);

  getInfo.mockResolvedValueOnce(info).mockResolvedValueOnce({
    ...info, state: "running", metadata: { ...info.metadata, telegram_user_id: "4201" },
  });
  await expect(reader.copy(chat, row, machine)).rejects.toThrow(/metadata/);
  expect(pause).toHaveBeenCalledTimes(1);
});

it("checks the resumed handle before exporting and keeps the original error if no archive exists", async () => {
  const { info, getInfo, pause, reader, chat, row, machine } = await readerFixture();
  const live = { ...info, state: "running" as const };
  const foreign = { ...live, metadata: { ...info.metadata, telegram_user_id: "4201" } };
  const source = {
    getInfo: vi.fn().mockResolvedValueOnce(foreign).mockResolvedValue(live),
    commands: { run: vi.fn().mockRejectedValue(new Error("export refused")) },
    files: { remove: vi.fn().mockRejectedValue(new FileNotFoundError("no archive")) },
    pause: vi.fn().mockResolvedValue(true),
  };
  vi.spyOn(Sandbox, "connect").mockResolvedValue(source as unknown as Sandbox);
  getInfo.mockResolvedValueOnce(info).mockResolvedValueOnce(foreign);
  await expect(reader.copy(chat, row, machine)).rejects.toThrow(/metadata/);
  expect(source.commands.run).not.toHaveBeenCalled();
  expect(source.files.remove).not.toHaveBeenCalled();
  expect(source.pause).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  await expect(reader.copy(chat, row, machine)).rejects.toThrow("export refused");
  expect(source.commands.run).toHaveBeenCalledOnce();
  expect(source.files.remove).toHaveBeenCalledOnce();
  expect(source.pause).toHaveBeenCalledWith({ mode: "full" });
});

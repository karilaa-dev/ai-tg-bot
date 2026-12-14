import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../src/config.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase, type AppDatabase } from "../../src/db/index.js";
import { createRepos, type Repos } from "../../src/db/repos/index.js";
import type { Machine, RemoteResult } from "../../src/modal/client.js";
import { ModalRuntime } from "../../src/modal/runtime.js";
import { SANDBOX_FILE_SOURCES, SANDBOX_TELEGRAM_FILES, SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import { SandboxFileSourceAdapter, sandboxFileSource } from "../../src/sandbox/fileSource.js";
import { resolveThreadFileDescriptors } from "../../src/sandbox/threadFiles.js";
import { MAX_FILE_BYTES, TG_DOWNLOAD_MAX_BYTES } from "../../src/files/limits.js";
import { LocalFileStore } from "../../src/files/localStore.js";
import { FileResolver } from "../../src/files/resolver.js";
import type { SandboxCommandRequest, SandboxThreadFile } from "../../src/sandbox/types.js";
import { WebFileSourceAdapter, webFileSource } from "../../src/web/file-source.js";
import { deferred } from "../helpers/async.js";

const FIRST_FILE_ID = "123e4567-e89b-42d3-a456-426614178002";
const SECOND_FILE_ID = "123e4567-e89b-42d3-a456-426614178001";

describe("Modal attachment restoration", () => {
  let config: AppConfig;
  let db: AppDatabase;
  let repos: Repos;
  let provider: FakeProvider;
  let runtime: ModalRuntime;
  let userId: number;
  let threadId: string;

  beforeEach(async () => {
    config = loadTestConfig();
    db = createDatabase(config);
    await db.initialize();
    repos = createRepos(db.db, db.search);
    const user = await repos.users.ensure({ tgId: 7001, firstName: "Test", lang: "en" });
    const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Sandbox" });
    userId = user.tg_id;
    threadId = thread.id;
    provider = new FakeProvider();
    runtime = createRuntime();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime.dispose();
    await db.destroy();
  });

  it("caches read-only Telegram restorations and repairs corrupted files after restart", async () => {
    provider.telegramFiles.set("tg-hello", Buffer.from("hello"));
    const stored = await repos.files.insertFile({
      userId,
      threadId,
      type: "txt",
      contentSha256: createHash("sha256").update("hello").digest("hex"),
      mimeType: "text/plain",
      name: "../draft?.txt",
      size: 5,
      isInline: true,
    });
    const [telegramRef] = await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "inbound",
      mediaKind: "document",
      telegramMessageId: 44,
      refs: [{
        fileId: "tg-hello",
        fileUniqueId: "unique-hello",
        size: 5,
        primary: true,
      }],
    });
    const file: SandboxThreadFile = {
      fileId: stored.id,
      messageId: 44,
      name: "../draft?.txt",
      mimeType: "text/plain",
      expectedSize: 5,
      expectedSha256: createHash("sha256").update("hello").digest("hex"),
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: "tg-hello",
        telegramSize: 5,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: Date.now(),
      }],
    };

    const first = await runtime.execute(commandRequest(userId, threadId, [file]));
    const second = await runtime.execute(commandRequest(userId, threadId, [file]));
    const sandbox = provider.machine;
    const restoredPath = `${SANDBOX_TELEGRAM_FILES}/${stored.id}--draft_.txt`;
    sandbox.files.set(restoredPath, Buffer.from("x"));
    await runtime.dispose();
    runtime = createRuntime();
    const repaired = await runtime.execute(commandRequest(userId, threadId, [file]));

    expect(first.threadFiles).toMatchObject({ directory: SANDBOX_TELEGRAM_FILES, available: 1 });
    expect(second.threadFiles.available).toBe(1);
    expect(repaired.threadFiles.available).toBe(1);
    expect(provider.telegramDownloadCalls).toBe(2);
    expect(sandbox.inventoryCalls).toBe(2);
    expect(sandbox.files.get(restoredPath)?.toString()).toBe("hello");
    expect(sandbox.controlCommands.some((command) =>
      command.includes("find '/home/user/telegram-files' -type f -exec chmod 444")))
      .toBe(true);
    expect(sandbox.controlCommands.some((command) =>
      command.includes("chmod 555 '/home/user/telegram-files'")))
      .toBe(true);
    expect(sandbox.controlCommands.some((command) =>
      command.includes("chown -R root '/home/user/telegram-files'")))
      .toBe(true);
    expect(await repos.modalWorkspaces.get({ deploymentId: config.SANDBOX_DEPLOYMENT_ID, userId, threadId }))
      .toMatchObject({ workspace_id: sandbox.workspaceId, thread_id: threadId, user_id: userId });
    expect(await repos.sandboxFileRestores.listForSandbox(config.SANDBOX_DEPLOYMENT_ID, sandbox.workspaceId))
      .toMatchObject([{
        file_id: stored.id,
        telegram_file_ref_id: telegramRef!.id,
        status: "available",
        restored_size: 5,
      }]);
    expect(sandbox.writeFileCalls.some((call) =>
      call.requestTimeoutMs === config.TELEGRAM_FILE_RESTORE_TIMEOUT_MS))
      .toBe(true);
  });

  it("materializes requested files selectively and preserves earlier restorations additively", async () => {
    provider.telegramFiles.set("tg-first", Buffer.from("first"));
    provider.telegramFiles.set("tg-second", Buffer.from("second"));
    const files: SandboxThreadFile[] = [
      descriptor(FIRST_FILE_ID, "first.txt", "tg-first", 9_001, 5),
      descriptor(SECOND_FILE_ID, "second.txt", "tg-second", 9_002, 6),
    ];

    const first = await runtime.materializeFiles({ userId, threadId, files: [files[0]!] });
    const second = await runtime.materializeFiles({ userId, threadId, files: [files[1]!] });
    const command = await runtime.execute(commandRequest(userId, threadId, files));

    expect(first.files).toEqual([expect.objectContaining({ fileId: FIRST_FILE_ID, status: "available" })]);
    expect(second.files).toEqual([expect.objectContaining({ fileId: SECOND_FILE_ID, status: "available" })]);
    expect(provider.telegramDownloadCalls).toBe(2);
    const sandbox = provider.machine;
    expect(sandbox.files.get(`${SANDBOX_TELEGRAM_FILES}/${FIRST_FILE_ID}--first.txt`)?.toString()).toBe("first");
    expect(sandbox.files.get(`${SANDBOX_TELEGRAM_FILES}/${SECOND_FILE_ID}--second.txt`)?.toString()).toBe("second");
    const index = JSON.parse(await sandbox.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(index.files.map((file: { file_id: string }) => file.file_id)).toEqual([SECOND_FILE_ID, FIRST_FILE_ID]);
    expect(command.threadFiles.available).toBe(2);
  });

  it.each([false, true])("restores durable web bytes after sandbox replacement (failed Telegram: %s)", async (failedTelegram) => {
    const bytes = Buffer.from("#!/bin/sh\ntouch /tmp/do-not-execute-web-attachment\n");
    const file = await storeWebDescriptor("../upload?.sh", bytes);
    if (failedTelegram) {
      file.telegramRefs = descriptor(file.fileId, file.name, "tg-missing-web", 9_111, bytes.length).telegramRefs;
    }
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    const first = await runtime.materializeFiles({ userId, threadId, files: [file] });
    expect(first.files).toEqual([expect.objectContaining({ fileId: file.fileId, status: "available" })]);
    const destination = `${SANDBOX_TELEGRAM_FILES}/${file.fileId}--upload_.sh`;
    expect(provider.machine.files.get(destination)).toEqual(bytes);
    expect(provider.machine.commandCalls).toBe(0);
    expect(fetch).toHaveBeenCalledWith(webFileSource(file.fileId, "text/plain"), expect.any(AbortSignal), MAX_FILE_BYTES);
    await runtime.dispose();
    provider.machine = new FakeMachine();
    runtime = createRuntime();

    const restored = await runtime.materializeFiles({ userId, threadId, files: [file] });
    const sandbox = provider.machine;
    expect(restored.available).toBe(1);
    expect(sandbox.files.get(destination)).toEqual(bytes);
    expect(provider.connectCalls).toBe(2);
    expect(provider.telegramDownloadCalls).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sandbox.commandCalls).toBe(0);
    expect(sandbox.controlCommands.join("\n")).not.toContain("do-not-execute-web-attachment");
    const writes = sandbox.writeFileCalls.filter(call => call.path.includes("/restore-"));
    expect(writes).toHaveLength(1);
    expect(sandbox.controlCommands.some(command => command.includes(`chmod 444 '${writes[0]?.path}'`))).toBe(true);
    expect(sandbox.controlCommands.some(command => command.includes(`chmod 555 '${SANDBOX_TELEGRAM_FILES}'`))).toBe(true);
    expect([...sandbox.files.keys()].some(name => name.includes("/restore-"))).toBe(false);
    expect(await repos.sandboxFileRestores.listForSandbox(config.SANDBOX_DEPLOYMENT_ID, sandbox.workspaceId))
      .toMatchObject([{ file_id: file.fileId, status: "available", telegram_file_ref_id: null, restored_size: bytes.length }]);
  });

  it("prefers canonical web bytes even when a Telegram representation is available", async () => {
    const file = await storeWebDescriptor("shared.txt", Buffer.from("hello"));
    provider.telegramFiles.set("tg-web-valid", Buffer.from("hello"));
    file.telegramRefs = descriptor(file.fileId, file.name, "tg-web-valid", 9_112, 5).telegramRefs;
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    expect((await runtime.materializeFiles({ userId, threadId, files: [file] })).available).toBe(1);
    expect(fetch).toHaveBeenCalledOnce();
    expect(provider.telegramDownloadCalls).toBe(0);
  });

  it.each(["read", "size", "hash"])("restores a canonical Telegram document after a web %s failure", async (failure) => {
    const bytes = Buffer.from("hello");
    const file = await storeWebDescriptor("fallback.txt", bytes);
    await addTelegramDocument(file, bytes);
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    if (failure === "read") fetch.mockRejectedValueOnce(new Error("web read unavailable"));
    else fetch.mockResolvedValueOnce(Buffer.from(failure === "size" ? "shorter?" : "wrong"));

    const result = await runtime.materializeFiles({ userId, threadId, files: [file] });
    const sandbox = provider.machine;
    expect(result.available).toBe(1);
    expect(fetch).toHaveBeenCalledOnce();
    expect(provider.telegramDownloadCalls).toBe(1);
    expect(sandbox.files.get(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--fallback.txt`)).toEqual(bytes);
    expect(await repos.sandboxFileRestores.listForSandbox(config.SANDBOX_DEPLOYMENT_ID, sandbox.workspaceId))
      .toMatchObject([{ file_id: file.fileId, status: "available", telegram_file_ref_id: file.telegramRefs[0]?.id,
        restored_size: bytes.length, restored_sha256: file.expectedSha256 }]);
    expect([...sandbox.files.keys()].some(name => name.includes("/restore-"))).toBe(false);
  });

  it.each(["hash", "unknown size", "different size"])("rejects a corrupt Telegram document fallback with %s", async (failure) => {
    const file = await storeWebDescriptor("corrupt.txt", Buffer.from("hello"));
    const corrupt = Buffer.from(failure === "different size" ? "wrong length" : "wrong");
    await addTelegramDocument(file, corrupt, failure === "unknown size" ? null : corrupt.length);
    vi.spyOn(WebFileSourceAdapter.prototype, "fetch").mockRejectedValueOnce(new Error("web read unavailable"));

    const result = await runtime.materializeFiles({ userId, threadId, files: [file] });
    const sandbox = provider.machine;
    expect(result.files).toEqual([expect.objectContaining({ fileId: file.fileId, path: null, errorCode: "file_unavailable" })]);
    expect(provider.telegramDownloadCalls).toBe(1);
    expect(sandbox.writeFileCalls.filter(call => call.path.includes("/restore-"))).toEqual([]);
    expect(sandbox.files.has(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--corrupt.txt`)).toBe(false);
  });

  it("does not download an oversized Telegram fallback after web failure", async () => {
    const file = await storeWebDescriptor("large.txt", Buffer.from("hello"));
    await addTelegramDocument(file, Buffer.from("hello"), TG_DOWNLOAD_MAX_BYTES + 1);
    vi.spyOn(WebFileSourceAdapter.prototype, "fetch").mockRejectedValueOnce(new Error("web read unavailable"));

    const result = await runtime.materializeFiles({ userId, threadId, files: [file] });
    expect(result.files).toEqual([expect.objectContaining({ fileId: file.fileId, path: null, errorCode: "file_unavailable" })]);
    expect(provider.telegramDownloadCalls).toBe(0);
    expect(provider.machine.writeFileCalls.filter(call => call.path.includes("/restore-"))).toEqual([]);
  });

  it("materializes a local-only attachment through the shared resolver", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "local-materialization-"));
    try {
      const bytes = Buffer.from("locally retained original bytes");
      const message = await repos.messages.insert({ threadId, role: "user", textPlain: "upload", content: {} });
      const file = await repos.files.insertFile({ userId, threadId, messageId: message.id,
        name: "original.custom", type: "other", size: bytes.length, isInline: false });
      const fileResolver = new FileResolver(repos.files, undefined, new LocalFileStore(directory));
      await fileResolver.persistFile(file, bytes);
      await runtime.dispose();
      runtime = new ModalRuntime({ config, repos, provider, fileResolver });
      const thread = await repos.threads.get(threadId);
      if (!thread) throw new Error("Missing local attachment thread");
      const files = await resolveThreadFileDescriptors({ repos, thread });
      expect(files).toEqual([expect.objectContaining({ fileId: file.id, telegramRefs: [] })]);
      expect((await runtime.materializeFiles({ userId, threadId, files })).available).toBe(1);
      expect(provider.machine.files.get(`${SANDBOX_TELEGRAM_FILES}/${file.id}--original.custom`)).toEqual(bytes);
      expect(provider.telegramDownloadCalls).toBe(0);
    } finally {
      await runtime.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("restores a valid empty web attachment", async () => {
    const file = await storeWebDescriptor("empty.txt", Buffer.alloc(0));
    expect((await runtime.materializeFiles({ userId, threadId, files: [file] })).available).toBe(1);
    expect(provider.machine.files.get(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--empty.txt`)).toEqual(Buffer.alloc(0));
  });

  it("materializes a web source above the Telegram limit after sandbox replacement", async () => {
    config.WEB_FILE_MAX_BYTES = MAX_FILE_BYTES + 1;
    const bytes = Buffer.alloc(config.WEB_FILE_MAX_BYTES, 0xa5);
    const file = await storeWebDescriptor("maximum.bin", bytes);
    file.telegramRefs = descriptor(file.fileId, file.name, "too-large-for-getFile", 9_113, bytes.length).telegramRefs;
    for (let attempt = 0; attempt < 2; attempt++) {
      const restored = await runtime.materializeFiles({ userId, threadId, files: [file] });
      expect(restored.available).toBe(1);
      expect(provider.machine.files.get(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--maximum.bin`)?.equals(bytes)).toBe(true);
      expect(provider.telegramDownloadCalls).toBe(0);
      await runtime.dispose();
      provider.machine = new FakeMachine();
      runtime = createRuntime();
    }
  }, 30_000);

  it.each(["missing", "size", "hash", "declared limit", "actual limit"])("rejects a web blob with %s failure before staging", async (failure) => {
    const file = await storeWebDescriptor("broken.txt", Buffer.from("hello"));
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    if (failure === "missing") await db.db.execute(sql`delete from web_file_blobs where file_id = ${file.fileId}`);
    if (failure === "size") file.expectedSize = 6;
    if (failure === "hash") file.expectedSha256 = "0".repeat(64);
    if (failure === "declared limit") file.expectedSize = MAX_FILE_BYTES + 1;
    if (failure === "actual limit") {
      await db.db.execute(sql`update web_file_blobs set bytes = ${Buffer.alloc(MAX_FILE_BYTES + 1)} where file_id = ${file.fileId}`);
    }

    const result = await runtime.materializeFiles({ userId, threadId, files: [file] });
    const sandbox = provider.machine;
    expect(result.available).toBe(0);
    expect(result.files).toEqual([expect.objectContaining({ fileId: file.fileId, path: null, errorCode: "file_unavailable" })]);
    expect(sandbox.writeFileCalls.filter(call => call.path.includes("/restore-"))).toEqual([]);
    expect(sandbox.files.has(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--broken.txt`)).toBe(false);
    if (failure === "declared limit") expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["missing", "connection", "remote key"])("requires a matching registered web source (%s)", async (failure) => {
    const file = await storeWebDescriptor("private.txt", Buffer.from("hello"));
    if (failure === "missing") await db.db.execute(sql`delete from file_sources where file_id = ${file.fileId}`);
    if (failure === "connection") await db.db.execute(sql`update file_sources set connection_key = 'other' where file_id = ${file.fileId}`);
    if (failure === "remote key") await db.db.execute(sql`update file_sources set remote_key = '999999' where file_id = ${file.fileId}`);
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    expect((await runtime.materializeFiles({ userId, threadId, files: [file] })).available).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects an arbitrary private file ID but restores an explicit cross-user attachment grant", async () => {
    const owner = await repos.users.ensure({ tgId: 7002, firstName: "Other", lang: "en" });
    const privateThread = await repos.threads.create({ userId: owner.tg_id, topicId: null, title: "Private" });
    const privateFile = await storeWebDescriptor("private-original.txt", Buffer.from("hello"), { userId: owner.tg_id, threadId: privateThread.id });
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    expect((await runtime.materializeFiles({ userId, threadId, files: [privateFile] })).available).toBe(0);
    expect(fetch).not.toHaveBeenCalled();

    const message = await repos.messages.insert({ threadId, role: "user", content: [], textPlain: "shared" });
    await repos.files.attachToMessage(message.id, privateFile.fileId, { displayName: "shared.txt" });
    const thread = await repos.threads.get(threadId);
    if (!thread) throw new Error("missing thread fixture");
    const files = await resolveThreadFileDescriptors({ repos, thread });
    const result = await runtime.materializeFiles({ userId, threadId, files });
    expect(result.files).toEqual([expect.objectContaining({ fileId: privateFile.fileId, originalName: "shared.txt", status: "available" })]);
    expect(fetch).toHaveBeenCalledOnce();
    const sandbox = provider.machine;
    expect(sandbox.files.get(`${SANDBOX_TELEGRAM_FILES}/${privateFile.fileId}--shared.txt`)).toEqual(Buffer.from("hello"));
    expect(await sandbox.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`)).not.toContain("private-original");
  });

  it.each([true, false])("does not bypass a private web file's scope with forged Telegram fallback refs (web adapter: %s)", async (webAdapter) => {
    await runtime.dispose();
    runtime = createRuntime(webAdapter);
    const owner = await repos.users.ensure({ tgId: 7002, firstName: "Other", lang: "en" });
    const privateThread = await repos.threads.create({ userId: owner.tg_id, topicId: null, title: "Private" });
    const bytes = Buffer.from("private bytes");
    const file = await storeWebDescriptor("private.txt", bytes, { userId: owner.tg_id, threadId: privateThread.id });
    file.telegramRefs = descriptor(file.fileId, file.name, "forged-private-ref", 9_114, bytes.length).telegramRefs;
    provider.telegramFiles.set("forged-private-ref", bytes);
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");

    const result = await runtime.materializeFiles({ userId, threadId, files: [file] });
    expect(result.available).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(provider.telegramDownloadCalls).toBe(0);
    expect(provider.machine.files.has(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--private.txt`)).toBe(false);
    expect(provider.machine.writeFileCalls.filter(call => call.path.includes("/restore-"))).toEqual([]);
  });

  it.each([false, true])("rejects a different user's thread before sandbox access (cached: %s)", async (cached) => {
    const file = await storeWebDescriptor("private.txt", Buffer.from("hello"));
    const other = await repos.users.ensure({ tgId: 7002, firstName: "Other", lang: "en" });
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    if (cached) {
      expect((await runtime.materializeFiles({ userId, threadId, files: [file] })).available).toBe(1);
      fetch.mockClear();
    }
    const connectCalls = provider.connectCalls;
    await expect(runtime.materializeFiles({ userId: other.tg_id, threadId, files: [file] }))
      .rejects.toThrow("Sandbox thread does not belong to this user");
    expect(fetch).not.toHaveBeenCalled();
    expect(provider.connectCalls).toBe(connectCalls);
  });

  it("restores only ancestor attachments before the fork boundary", async () => {
    const before = await storeWebDescriptor("before.txt", Buffer.from("before"));
    const after = await storeWebDescriptor("after.txt", Buffer.from("after"));
    await addTelegramDocument(after, Buffer.from("after"));
    const fork = await repos.threads.create({ userId, topicId: null, title: "Fork", parentThreadId: threadId, forkPointMessageId: before.messageId });
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    const result = await runtime.materializeFiles({ userId, threadId: fork.id, files: [before, after] });
    expect(result.available).toBe(1);
    expect(result.files).toHaveLength(2);
    expect(result.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ fileId: before.fileId, status: "available" }),
      expect.objectContaining({ fileId: after.fileId, path: null }),
    ]));
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith(webFileSource(before.fileId, "text/plain"), expect.any(AbortSignal), MAX_FILE_BYTES);
    expect(provider.telegramDownloadCalls).toBe(0);
  });

  it("propagates cancellation during web fetching and seals the sandbox directory", async () => {
    const file = await storeWebDescriptor("cancelled.txt", Buffer.from("hello"));
    await addTelegramDocument(file, Buffer.from("hello"));
    const controller = new AbortController();
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch").mockImplementationOnce(async () => {
      controller.abort(new Error("web download cancelled"));
      return Buffer.from("hello");
    });
    await expect(runtime.materializeFiles({ userId, threadId, files: [file], signal: controller.signal }))
      .rejects.toThrow("web download cancelled");
    await runtime.dispose();
    expect(fetch).toHaveBeenCalledOnce();
    expect(provider.telegramDownloadCalls).toBe(0);
    const sandbox = provider.machine;
    expect(sandbox.writeFileCalls.filter(call => call.path.includes("/restore-"))).toEqual([]);
    expect(sandbox.controlCommands.some(command => command.includes(`chmod 555 '${SANDBOX_TELEGRAM_FILES}'`))).toBe(true);
  });

  it("propagates a standalone web AbortError without Telegram fallback", async () => {
    const file = await storeWebDescriptor("cancelled.txt", Buffer.from("hello"));
    await addTelegramDocument(file, Buffer.from("hello"));
    const cancellation = new Error("web fetch cancelled");
    cancellation.name = "AbortError";
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch").mockRejectedValueOnce(cancellation);

    await expect(runtime.materializeFiles({ userId, threadId, files: [file] })).rejects.toBe(cancellation);
    expect(fetch).toHaveBeenCalledOnce();
    expect(provider.telegramDownloadCalls).toBe(0);
    const sandbox = provider.machine;
    expect(sandbox.writeFileCalls.filter(call => call.path.includes("/restore-"))).toEqual([]);
    expect(sandbox.controlCommands.some(command => command.includes(`chmod 555 '${SANDBOX_TELEGRAM_FILES}'`))).toBe(true);
  });

  it.each([true, false])("distinguishes staging control cancellation from recoverable failure (cancelled: %s)", async (cancelled) => {
    const bytes = Buffer.from("hello");
    const file = await storeWebDescriptor("staging.txt", bytes);
    await addTelegramDocument(file, bytes);
    const sandbox = provider.machine;
    const failure = new Error("staging command interrupted");
    if (cancelled) failure.name = "AbortError";
    const run = sandbox.control.bind(sandbox);
    let interrupted = false;
    vi.spyOn(sandbox, "control").mockImplementation(async (...args) => {
      if (!interrupted && args[0].includes("/restore-") && args[0].includes("mv -f")) {
        interrupted = true;
        throw failure;
      }
      return run(...args);
    });

    const restoration = runtime.materializeFiles({ userId, threadId, files: [file] });
    if (cancelled) {
      await expect(restoration).rejects.toBe(failure);
      expect(provider.telegramDownloadCalls).toBe(0);
      expect(sandbox.files.has(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--staging.txt`)).toBe(false);
    } else {
      expect((await restoration).available).toBe(1);
      expect(provider.telegramDownloadCalls).toBe(1);
      expect(sandbox.files.get(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--staging.txt`)).toEqual(bytes);
    }
    await runtime.dispose();
    expect([...sandbox.files.keys()].some(name => name.includes("/restore-"))).toBe(false);
    expect(sandbox.controlCommands.some(command => command.includes(`chmod 555 '${SANDBOX_TELEGRAM_FILES}'`))).toBe(true);
  });

  it("keeps adapter failure details out of the sandbox index and persisted restore status", async () => {
    const file = await storeWebDescriptor("unavailable.txt", Buffer.from("hello"));
    vi.spyOn(WebFileSourceAdapter.prototype, "fetch").mockRejectedValueOnce(new Error("private-db-detail-and-credentials"));
    expect((await runtime.materializeFiles({ userId, threadId, files: [file] })).available).toBe(0);
    const sandbox = provider.machine;
    expect(await sandbox.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`)).not.toContain("private-db-detail-and-credentials");
    expect(JSON.stringify(await repos.sandboxFileRestores.listForSandbox(config.SANDBOX_DEPLOYMENT_ID, sandbox.workspaceId)))
      .not.toContain("private-db-detail-and-credentials");
  });

  it("cleans partial web staging and seals the directory when a write is cancelled", async () => {
    const file = await storeWebDescriptor("cancelled.txt", Buffer.from("hello"));
    const sandbox = provider.machine;
    const controller = new AbortController();
    const writeFile = sandbox.writeFile.bind(sandbox);
    vi.spyOn(sandbox, "writeFile").mockImplementation(async (...args) => {
      await writeFile(...args);
      if (args[0].includes("/restore-")) {
        controller.abort(new Error("web staging cancelled"));
        throw controller.signal.reason;
      }
    });
    await expect(runtime.materializeFiles({ userId, threadId, files: [file], signal: controller.signal }))
      .rejects.toThrow("web staging cancelled");
    await runtime.dispose();
    expect([...sandbox.files.keys()].some(name => name.includes("/restore-"))).toBe(false);
    expect(sandbox.files.has(`${SANDBOX_TELEGRAM_FILES}/${file.fileId}--cancelled.txt`)).toBe(false);
    expect(sandbox.controlCommands.at(-1)).toContain(`chmod 555 '${SANDBOX_TELEGRAM_FILES}'`);
  });

  it("ignores traversal names read from a tampered sandbox index", async () => {
    await runtime.execute(commandRequest(userId, threadId));
    const sandbox = provider.machine;
    const outsidePath = "/home/etc/hosts";
    sandbox.files.set(outsidePath, Buffer.from("must survive"));
    sandbox.files.set(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`, Buffer.from(JSON.stringify({
      version: 2,
      generated_at: new Date().toISOString(),
      files: [{
        file_id: randomUUID(),
        message_id: null,
        original_name: "hosts",
        sandbox_name: "../../etc/hosts",
        mime_type: "text/plain",
        size: 12,
        sha256: null,
        status: "available",
      }],
    })));
    await runtime.dispose();
    runtime = createRuntime();

    const file = descriptor(FIRST_FILE_ID, "valid.txt", "tg-first", 9_001, 5);
    provider.telegramFiles.set("tg-first", Buffer.from("first"));
    await runtime.execute(commandRequest(userId, threadId, [file]));

    expect(sandbox.files.get(outsidePath)?.toString()).toBe("must survive");
    const rewritten = JSON.parse(await sandbox.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(rewritten.files).toEqual([expect.objectContaining({ file_id: FIRST_FILE_ID })]);
  });

  it("drops invalid or mismatched file IDs from the sandbox index while retaining UUID entries", async () => {
    provider.telegramFiles.set("tg-first", Buffer.from("first"));
    const file = descriptor(FIRST_FILE_ID, "first.txt", "tg-first", 9_001, 5);
    await runtime.materializeFiles({ userId, threadId, files: [file] });
    const sandbox = provider.machine;
    const indexPath = `${SANDBOX_TELEGRAM_FILES}/INDEX.json`;
    const index = JSON.parse(await sandbox.readText(indexPath));
    const valid = index.files[0];
    index.files.push(
      { ...valid, file_id: 123, sandbox_name: "123--legacy.txt" },
      { ...valid, file_id: "123", sandbox_name: `${SECOND_FILE_ID}--numeric.txt` },
      { ...valid, file_id: "not-a-uuid", sandbox_name: `${SECOND_FILE_ID}--invalid.txt` },
      { ...valid, file_id: SECOND_FILE_ID, sandbox_name: `${FIRST_FILE_ID}--mismatch.txt` },
      { ...valid, file_id: SECOND_FILE_ID, sandbox_name: "123--numeric-prefix.txt" },
    );
    sandbox.files.set(indexPath, Buffer.from(JSON.stringify(index)));
    await runtime.dispose();
    runtime = createRuntime();

    const result = await runtime.execute(commandRequest(userId, threadId, [file]));

    expect(result.threadFiles.files).toEqual([
      expect.objectContaining({ fileId: FIRST_FILE_ID, status: "available" }),
    ]);
    expect(JSON.parse(await sandbox.readText(indexPath)).files).toEqual([valid]);
  });

  it.each(["123", "not-a-uuid", "../escape"])("rejects invalid UUID file descriptors: %s", async (fileId) => {
    const file = descriptor(fileId, "file.txt", "tg-file", 9_001, 5);

    await expect(runtime.materializeFiles({ userId, threadId, files: [file] }))
      .rejects.toThrow("invalid Telegram file id");
    expect(provider.telegramDownloadCalls).toBe(0);
  });

  it("records a partial restore failure without surfacing failure details in the command result", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const stored = await repos.files.insertFile({
      userId,
      threadId,
      type: "txt",
      mimeType: "text/plain",
      name: "missing.txt",
      size: 7,
      isInline: true,
    });
    const [telegramRef] = await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "inbound",
      mediaKind: "document",
      refs: [{ fileId: "tg-missing", size: 7, primary: true }],
    });
    const result = await runtime.execute(commandRequest(userId, threadId, [{
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: telegramRef!.telegram_file_id,
        telegramSize: telegramRef!.telegram_size,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: telegramRef!.last_seen_at,
      }],
    }]));

    expect(result.exitCode).toBe(0);
    expect(result.threadFiles).toMatchObject({ directory: SANDBOX_TELEGRAM_FILES, available: 0 });
    expect(result.threadFiles).not.toHaveProperty("failed");
    const index = JSON.parse(await provider.machine.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(index).toMatchObject({
      version: 2,
      files: [{
        file_id: stored.id,
        status: "error",
        error_code: "file_unavailable",
      }],
    });
    expect(await repos.sandboxFileRestores.listForSandbox(
      config.SANDBOX_DEPLOYMENT_ID,
      provider.machine.workspaceId,
    )).toMatchObject([{
      file_id: stored.id,
      status: "error",
      error_code: "file_unavailable",
    }]);

    await runtime.execute(commandRequest(userId, threadId, [{
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: telegramRef!.telegram_file_id,
        telegramSize: telegramRef!.telegram_size,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: telegramRef!.last_seen_at,
      }],
    }]));
    expect(provider.telegramDownloadCalls).toBe(1);
    expect(provider.machine.inventoryCalls).toBe(1);

    now += 5 * 60_000 + 1;
    await runtime.execute(commandRequest(userId, threadId, [{
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: telegramRef!.telegram_file_id,
        telegramSize: telegramRef!.telegram_size,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: telegramRef!.last_seen_at,
      }],
    }]));
    expect(provider.telegramDownloadCalls).toBe(2);
    expect(provider.machine.inventoryCalls).toBe(2);
  });

  it("redacts configured Telegram tokens from persisted restore diagnostics", async () => {
    const stored = await repos.files.insertFile({
      userId,
      threadId,
      type: "txt",
      mimeType: "text/plain",
      name: "secret-error.txt",
      size: 7,
      isInline: true,
    });
    const [telegramRef] = await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "inbound",
      mediaKind: "document",
      refs: [{ fileId: "tg-secret-error", size: 7, primary: true }],
    });
    const leakedUrl = `https://api.telegram.org/file/bot${config.BOT_TOKEN}/documents/file.txt`;
    const encodedToken = encodeURIComponent(config.BOT_TOKEN);
    await runtime.dispose();
    runtime = new ModalRuntime({
      config,
      repos,
      provider,
      downloadTelegramBytes: async () => {
        throw new Error(`download failed at ${leakedUrl}; token=${encodedToken}`);
      },
    });

    await runtime.execute(commandRequest(userId, threadId, [{
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: telegramRef!.telegram_file_id,
        telegramSize: telegramRef!.telegram_size,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: telegramRef!.last_seen_at,
      }],
    }]));

    const indexText = await provider.machine.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`);
    expect(indexText).not.toContain(config.BOT_TOKEN);
    expect(indexText).not.toContain(encodedToken);
    expect(indexText).toContain("[redacted]");
    const records = await repos.sandboxFileRestores.listForSandbox(
      config.SANDBOX_DEPLOYMENT_ID,
      provider.machine.workspaceId,
    );
    expect(records[0]?.error_detail).not.toContain(config.BOT_TOKEN);
    expect(records[0]?.error_detail).not.toContain(encodedToken);
  });

  it("refreshes restored bytes when the logical file descriptor changes", async () => {
    const original = Buffer.from("old");
    const updated = Buffer.from("updated");
    provider.telegramFiles.set("tg-changing", original);
    const base: SandboxThreadFile = {
      fileId: randomUUID(),
      messageId: 90,
      name: "changing.txt",
      mimeType: "text/plain",
      expectedSize: original.length,
      expectedSha256: createHash("sha256").update(original).digest("hex"),
      telegramRefs: [{
        id: 3_900,
        telegramFileId: "tg-changing",
        telegramSize: original.length,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: Date.now(),
      }],
    };
    await runtime.execute(commandRequest(userId, threadId, [base]));
    const sandboxPath = `${SANDBOX_TELEGRAM_FILES}/${base.fileId}--changing.txt`;
    expect(provider.machine.files.get(sandboxPath)).toEqual(original);

    provider.telegramFiles.set("tg-changing", updated);
    const refreshed: SandboxThreadFile = {
      ...base,
      expectedSize: updated.length,
      expectedSha256: createHash("sha256").update(updated).digest("hex"),
      telegramRefs: [{ ...base.telegramRefs[0]!, telegramSize: updated.length }],
    };
    await runtime.execute(commandRequest(userId, threadId, [refreshed]));

    expect(provider.telegramDownloadCalls).toBe(2);
    expect(provider.machine.files.get(sandboxPath)).toEqual(updated);
    const index = JSON.parse(await provider.machine.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(index.files).toContainEqual(expect.objectContaining({
      file_id: base.fileId,
      descriptor_size: updated.length,
      descriptor_sha256: refreshed.expectedSha256,
      size: updated.length,
      sha256: refreshed.expectedSha256,
    }));

    provider.telegramFiles.delete("tg-changing");
    const unavailable: SandboxThreadFile = {
      ...refreshed,
      expectedSize: 6,
      expectedSha256: createHash("sha256").update("latest").digest("hex"),
      telegramRefs: [{ ...refreshed.telegramRefs[0]!, telegramSize: 6 }],
    };
    await runtime.execute(commandRequest(userId, threadId, [unavailable]));

    expect(provider.machine.files.has(sandboxPath)).toBe(false);
    const failedIndex = JSON.parse(await provider.machine.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(failedIndex.files).toContainEqual(expect.objectContaining({
      file_id: base.fileId,
      descriptor_sha256: unavailable.expectedSha256,
      status: "error",
    }));
  });

  it("preserves the primary synchronization error when directory sealing also fails", async () => {
    await runtime.execute(commandRequest(userId, threadId));
    const sandbox = provider.machine;
    sandbox.failIndexWrite = true;
    sandbox.failSeal = true;
    const file: SandboxThreadFile = {
      fileId: randomUUID(),
      messageId: null,
      name: "broken.txt",
      mimeType: "text/plain",
      expectedSize: 1,
      expectedSha256: null,
      telegramRefs: [],
    };

    await expect(runtime.execute(commandRequest(userId, threadId, [file])))
      .rejects.toMatchObject({
        name: "AggregateError",
        message: expect.stringContaining("index write failed"),
      });
  });

  it("waits for every restore worker to stop before sealing after cancellation", async () => {
    await runtime.dispose();
    const bothStarted = deferred<void>();
    const releaseDelayedWorker = deferred<void>();
    let started = 0;
    runtime = new ModalRuntime({
      config,
      repos,
      provider,
      downloadTelegramBytes: async (fileId, signal) => {
        if (!signal) throw new Error("test restore requires a cancellation signal");
        started += 1;
        if (started === 2) bothStarted.resolve();
        if (fileId === "abort-first") {
          return new Promise<Buffer>((_resolve, reject) => {
            const onAbort = () => reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
          });
        }
        await releaseDelayedWorker.promise;
        throw new Error("delayed restore worker stopped");
      },
    });
    const files: SandboxThreadFile[] = ["abort-first", "delay-second"].map((telegramFileId, index) => ({
      fileId: randomUUID(),
      messageId: null,
      name: `${index}.txt`,
      mimeType: "text/plain",
      expectedSize: 1,
      expectedSha256: null,
      telegramRefs: [{
        id: 2_200 + index,
        telegramFileId,
        telegramSize: 1,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: Date.now(),
      }],
    }));
    const controller = new AbortController();
    const execution = runtime.execute({
      ...commandRequest(userId, threadId, files),
      signal: controller.signal,
    });
    void execution.catch(() => undefined);
    await bothStarted.promise;

    controller.abort(new Error("restore cancelled"));
    await new Promise((resolve) => setImmediate(resolve));
    expect(provider.machine.controlCommands.some((command) =>
      command.includes("find '/home/user/telegram-files' -type f -exec chmod 444")))
      .toBe(false);

    releaseDelayedWorker.resolve();
    await expect(execution).rejects.toThrow("restore cancelled");
    // execute() rejects promptly on abort; the queued operation finishes cleanup.
    await vi.waitFor(() => {
      expect(provider.machine.controlCommands.some((command) =>
        command.includes("find '/home/user/telegram-files' -type f -exec chmod 444")))
        .toBe(true);
    });
  });

  it("reuses an outbound snapshot and falls back to Telegram when the snapshot is unavailable", async () => {
    const bytes = Buffer.from("outbound file");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const stored = await repos.files.insertFile({
      userId,
      threadId,
      type: "txt",
      contentSha256: hash,
      mimeType: "text/plain",
      name: "outbound.txt",
      size: bytes.length,
      isInline: true,
    });
    const [telegramRef] = await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "outbound",
      mediaKind: "document",
      refs: [{ fileId: "tg-outbound", size: bytes.length, primary: true }],
    });
    provider.telegramFiles.set("tg-outbound", bytes);
    const descriptor: SandboxThreadFile = {
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: telegramRef!.telegram_file_id,
        telegramSize: telegramRef!.telegram_size,
        direction: "outbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: telegramRef!.last_seen_at,
      }],
    };

    await runtime.execute(commandRequest(userId, threadId));
    const original = provider.machine;
    original.files.set(`${SANDBOX_FILE_SOURCES}/${hash}`, bytes);
    await repos.files.rememberSource(stored.id, sandboxFileSource(config, {
      sandboxId: original.workspaceId,
      fileId: stored.id,
      sourceCanonicalPath: `${SANDBOX_FILE_SOURCES}/${hash}`,
      userId,
      threadId,
      size: bytes.length,
      contentSha256: hash,
      mimeType: stored.mime_type,
    }));
    await runtime.execute(commandRequest(userId, threadId, [descriptor]));

    expect(provider.telegramDownloadCalls).toBe(0);
    expect(original.files.get(`${SANDBOX_TELEGRAM_FILES}/${stored.id}--outbound.txt`)).toEqual(bytes);

    await runtime.dispose();
    provider.machine = new FakeMachine();
    runtime = createRuntime();
    await runtime.execute(commandRequest(userId, threadId, [descriptor]));

    expect(provider.telegramDownloadCalls).toBe(1);
    expect(provider.machine.files.get(`${SANDBOX_TELEGRAM_FILES}/${stored.id}--outbound.txt`)).toEqual(bytes);
  });

  it.each([false, true])("accepts a Telegram-reencoded outbound photo as best-effort recovery (web failure: %s)", async (webFailure) => {
    const original = Buffer.from("original outbound photo bytes");
    const recovered = Buffer.from("telegram photo");
    const recoveredHash = createHash("sha256").update(recovered).digest("hex");
    const stored = await repos.files.insertFile({
      userId,
      threadId,
      type: "image",
      contentSha256: createHash("sha256").update(original).digest("hex"),
      mimeType: "image/jpeg",
      name: "photo.jpg",
      size: original.length,
      isInline: false,
    });
    const fetch = vi.spyOn(WebFileSourceAdapter.prototype, "fetch");
    if (webFailure) {
      await repos.files.rememberSource(stored.id, webFileSource(stored.id, "image/jpeg"));
      fetch.mockRejectedValueOnce(new Error("web read unavailable"));
    }
    const [telegramRef] = await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "outbound",
      mediaKind: "photo",
      refs: [{ fileId: "tg-photo", size: recovered.length, primary: true }],
    });
    provider.telegramFiles.set("tg-photo", recovered);
    await runtime.execute(commandRequest(userId, threadId, [{
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: telegramRef!.telegram_file_id,
        telegramSize: telegramRef!.telegram_size,
        direction: "outbound",
        mediaKind: "photo",
        isPrimary: true,
        lastSeenAt: telegramRef!.last_seen_at,
      }],
    }]));

    const sandbox = provider.machine;
    expect(fetch).toHaveBeenCalledTimes(webFailure ? 1 : 0);
    expect(provider.telegramDownloadCalls).toBe(1);
    expect(sandbox.files.get(`${SANDBOX_TELEGRAM_FILES}/${stored.id}--photo.jpg`)).toEqual(recovered);
    const index = JSON.parse(await sandbox.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(index.files[0]).toMatchObject({
      file_id: stored.id,
      status: "available",
      size: recovered.length,
      sha256: recoveredHash,
    });
  });

  it("does not let a newer smaller primary alias displace the canonical photo", async () => {
    const original = Buffer.from("largest photo representation");
    const smaller = Buffer.from("small photo");
    const stored = await repos.files.insertFile({
      userId,
      threadId,
      type: "image",
      contentSha256: createHash("sha256").update(original).digest("hex"),
      mimeType: "image/jpeg",
      name: "largest.jpg",
      size: original.length,
      isInline: false,
    });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "inbound",
      mediaKind: "photo",
      refs: [
        { fileId: "tg-primary-missing", width: 100, height: 100, size: original.length, primary: true },
        { fileId: "tg-smaller", width: 20, height: 20, size: smaller.length, primary: false },
      ],
    });
    now += 1;
    const refs = await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "inbound",
      mediaKind: "photo",
      refs: [{ fileId: "tg-smaller", width: 20, height: 20, size: smaller.length, primary: true }],
    });
    provider.telegramFiles.set("tg-smaller", smaller);
    await runtime.execute(commandRequest(userId, threadId, [{
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: refs.map((ref) => ({
        id: ref.id,
        telegramFileId: ref.telegram_file_id,
        telegramSize: ref.telegram_size,
        width: ref.width,
        height: ref.height,
        direction: "inbound" as const,
        mediaKind: "photo" as const,
        isPrimary: Boolean(ref.is_primary),
        lastSeenAt: ref.last_seen_at,
      })),
    }]));

    expect(provider.telegramDownloadCalls).toBe(1);
    const index = JSON.parse(await provider.machine.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(index.files[0]).toMatchObject({
      file_id: stored.id,
      status: "error",
      error_code: "file_unavailable",
    });
  });

  it("uses conservative attachment paths for hostile Telegram names", async () => {
    const bytes = Buffer.from("safe");
    const stored = await repos.files.insertFile({
      userId,
      threadId,
      type: "txt",
      contentSha256: createHash("sha256").update(bytes).digest("hex"),
      mimeType: "text/plain",
      name: "../../$(touch PWN);&`x`\u202Ereport.txt",
      size: bytes.length,
      isInline: true,
    });
    const [telegramRef] = await repos.files.rememberTelegramFileRefs(stored.id, {
      direction: "inbound",
      mediaKind: "document",
      refs: [{ fileId: "tg-hostile", size: bytes.length, primary: true }],
    });
    provider.telegramFiles.set("tg-hostile", bytes);
    await runtime.execute(commandRequest(userId, threadId, [{
      fileId: stored.id,
      messageId: null,
      name: stored.name,
      mimeType: stored.mime_type,
      expectedSize: stored.size,
      expectedSha256: stored.content_sha256,
      telegramRefs: [{
        id: telegramRef!.id,
        telegramFileId: telegramRef!.telegram_file_id,
        telegramSize: telegramRef!.telegram_size,
        direction: "inbound",
        mediaKind: "document",
        isPrimary: true,
        lastSeenAt: telegramRef!.last_seen_at,
      }],
    }]));

    const index = JSON.parse(await provider.machine.readText(`${SANDBOX_TELEGRAM_FILES}/INDEX.json`));
    expect(index.files[0].original_name).toBe(stored.name);
    expect(index.files[0].sandbox_name).toMatch(new RegExp(`^${stored.id}--[A-Za-z0-9][A-Za-z0-9._-]*$`));
    expect(index.files[0].sandbox_name).not.toMatch(/[$`;'"&\u202E]/u);
  });

  it("reads Modal sources with UUID thread locators and rejects numeric or malformed IDs", async () => {
    await runtime.execute(commandRequest(userId, threadId));
    const sandbox = provider.machine;
    const bytes = Buffer.from("saved");
    const canonicalPath = `${SANDBOX_FILE_SOURCES}/${createHash("sha256").update(bytes).digest("hex")}`;
    sandbox.files.set(canonicalPath, bytes);
    const source = sandboxFileSource(config, {
      fileId: FIRST_FILE_ID,
      sandboxId: sandbox.workspaceId,
      userId,
      threadId,
      sourceCanonicalPath: canonicalPath,
      size: bytes.length,
      contentSha256: createHash("sha256").update(bytes).digest("hex"),
    });
    const adapter = new SandboxFileSourceAdapter(config, runtime);

    await expect(adapter.fetch(source)).resolves.toEqual(bytes);
    expect(() => adapter.fetch({ ...source, locator: { ...source.locator, workspace_id: undefined } }))
      .toThrow("workspace ID");
    for (const invalidId of [123, "123", "not-a-uuid", null]) {
      expect(() => adapter.fetch({ ...source, locator: { ...source.locator, thread_id: invalidId } }))
        .toThrow("Sandbox source has no valid thread_id.");
    }
  });

  it("refuses to run an agent command when the Telegram directory cannot be sealed", async () => {
    await runtime.execute(commandRequest(userId, threadId));
    const sandbox = provider.machine;
    expect(sandbox.commandCalls).toBe(1);
    sandbox.failSeal = true;
    await runtime.dispose();
    runtime = createRuntime();

    const file = descriptor(FIRST_FILE_ID, "input.txt", "tg-file", 9_001, 5);
    await expect(runtime.execute(commandRequest(userId, threadId, [file])))
      .rejects.toThrow("seal failed");
    expect(sandbox.commandCalls).toBe(1);
  });

  function createRuntime(webAdapter = true): ModalRuntime {
    return new ModalRuntime({
      config,
      repos,
      provider,
      ...(webAdapter ? { webFileSource: new WebFileSourceAdapter(db.db) } : {}),
      downloadTelegramBytes: async (fileId) => {
        provider.telegramDownloadCalls += 1;
        const bytes = provider.telegramFiles.get(fileId);
        if (!bytes) throw new Error("Telegram file unavailable");
        return bytes;
      },
    });
  }

  async function addTelegramDocument(file: SandboxThreadFile, bytes: Buffer, size: number | null = bytes.length): Promise<void> {
    const telegramFileId = `tg-backup-${file.fileId}`;
    const refs = await repos.files.rememberTelegramFileRefs(file.fileId, {
      direction: "outbound", mediaKind: "document", refs: [{ fileId: telegramFileId, size, primary: true }],
    });
    file.telegramRefs = refs.map(ref => ({
      id: ref.id, telegramFileId: ref.telegram_file_id, telegramSize: ref.telegram_size,
      direction: ref.direction, mediaKind: ref.media_kind, isPrimary: ref.is_primary === 1, lastSeenAt: ref.last_seen_at,
    }));
    provider.telegramFiles.set(telegramFileId, bytes);
  }

  async function storeWebDescriptor(name: string, bytes: Buffer, scope = { userId, threadId }): Promise<SandboxThreadFile> {
    const message = await repos.messages.insert({ threadId: scope.threadId, role: "user", content: [], textPlain: "attachment" });
    const file = await repos.files.insertFile({
      ...scope, messageId: message.id, type: "txt", name, size: bytes.length,
      mimeType: "text/plain", contentSha256: createHash("sha256").update(bytes).digest("hex"), isInline: false,
    });
    await repos.files.rememberSource(file.id, webFileSource(file.id, "text/plain"));
    await db.db.execute(sql`insert into web_file_blobs(file_id, bytes) values (${file.id}, ${bytes})`);
    return {
      fileId: file.id, messageId: file.message_id, name: file.name, mimeType: file.mime_type,
      expectedSize: file.size, expectedSha256: file.content_sha256, telegramRefs: [],
    };
  }
});

function commandRequest(
  userId: number,
  threadId: string,
  threadFiles: SandboxThreadFile[] = [],
): SandboxCommandRequest {
  return {
    userId,
    threadId,
    command: "bash",
    args: ["-c", "printf ok"],
    env: {},
    stdin: "",
    workingDir: SANDBOX_WORKSPACE,
    timeoutMs: 30_000,
    maxOutputChars: 1000,
    threadFiles,
  };
}

function descriptor(
  fileId: string,
  name: string,
  telegramFileId: string,
  refId: number,
  size: number,
): SandboxThreadFile {
  return {
    fileId,
    messageId: null,
    name,
    mimeType: "text/plain",
    expectedSize: size,
    expectedSha256: null,
    telegramRefs: [{
      id: refId,
      telegramFileId,
      telegramSize: size,
      direction: "inbound",
      mediaKind: "document",
      isPrimary: true,
      lastSeenAt: Date.now(),
    }],
  };
}

class FakeProvider {
  machine = new FakeMachine();
  readonly telegramFiles = new Map<string, Buffer>();
  telegramDownloadCalls = 0;
  connectCalls = 0;

  async connect() {
    this.connectCalls++;
    return { machine: this.machine, created: true };
  }

  close() {}
}

class FakeMachine implements Machine {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  workspaceId = "";
  readonly files = new Map<string, Buffer>();
  readonly controlCommands: string[] = [];
  readonly writeFileCalls: Array<{ path: string; requestTimeoutMs: number }> = [];
  commandCalls = 0;
  inventoryCalls = 0;
  failSeal = false;
  failIndexWrite = false;

  async running() { return true; }
  async stop() {}
  detach() {}

  async run(argv: string[], timeoutMs: number, input?: Uint8Array): Promise<RemoteResult> {
    const ok = (stdout = "") => ({ stdout: Buffer.from(stdout), stderr: "", exitCode: 0 });
    if (argv[0] === "sync" || argv[0] === "true") return ok();
    const [, , , operation, , workspaceId, ...args] = argv;
    this.workspaceId = workspaceId!;
    if (operation === "initialize") return ok();
    if (operation === "command") {
      this.commandCalls++;
      return ok(JSON.stringify({ stdout: "", stderr: "", exitCode: 0, timedOut: false }));
    }
    if (operation === "source") return { ...ok(), stdout: this.files.get(`${SANDBOX_FILE_SOURCES}/${args[0]}`)! };
    if (operation !== "control") throw new Error(`Unknown operation ${operation}`);
    if (args[0] === "test") return { ...ok(), exitCode: this.files.has(args[2]!) ? 0 : 1 };
    if (args[0] === "cat") return ok(await this.readText(args[2]!));
    if (args[0] === "rm") {
      this.files.delete(args[3]!);
      return ok();
    }
    if (args[0] !== "bash") throw new Error("Unexpected control command");
    if (args[3] === "stage") {
      await this.writeFile(args[4]!, input!, timeoutMs);
      return ok();
    }
    return ok(await this.control(args[2]!));
  }

  async writeFile(filePath: string, data: Uint8Array, requestTimeoutMs: number) {
    this.writeFileCalls.push({ path: filePath, requestTimeoutMs });
    if (this.failIndexWrite && filePath.includes("/index-")) throw new Error("index write failed");
    this.files.set(filePath, Buffer.from(data));
  }

  async readText(filePath: string) {
    const bytes = this.files.get(filePath);
    if (!bytes) throw new Error("not found");
    return bytes.toString();
  }

  async control(command: string) {
    this.controlCommands.push(command);
    if (this.failSeal && command.includes("find '/home/user/telegram-files' -type f -exec chmod 444")) {
      throw new Error("seal failed");
    }
    if (command.startsWith("'python3' '-c' ")) {
      const candidate = command.match(/ '([^']+)'$/)?.[1];
      if (command.includes("index_path=sys.argv[1]")) {
        this.inventoryCalls += 1;
        const indexBytes = candidate ? this.files.get(candidate) : undefined;
        const index = indexBytes
          ? JSON.parse(indexBytes.toString()) as { files?: Array<{ sandbox_name?: string }> }
          : { files: [] };
        const inventory = (index.files ?? []).flatMap((entry) => {
          if (!entry.sandbox_name) return [];
          const filePath = `${SANDBOX_TELEGRAM_FILES}/${entry.sandbox_name}`;
          const bytes = this.files.get(filePath);
          return [{
            sandbox_name: entry.sandbox_name,
            regular: Boolean(bytes),
            size: bytes?.length ?? null,
            sha256: bytes ? createHash("sha256").update(bytes).digest("hex") : null,
          }];
        });
        return JSON.stringify(inventory);
      }
      const bytes = candidate ? this.files.get(candidate) : undefined;
      if (!bytes) throw new Error("not found");
      return JSON.stringify({ size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    for (const match of command.matchAll(/cp -- ('[^']*'|\S+) ('[^']*'|\S+)/g)) {
      const source = unquote(match[1]!);
      const destination = unquote(match[2]!);
      const bytes = this.files.get(source);
      if (bytes) this.files.set(destination, Buffer.from(bytes));
    }
    for (const match of command.matchAll(/mv -f ('[^']*'|\S+) ('[^']*'|\S+)/g)) {
      const source = unquote(match[1]!);
      const destination = unquote(match[2]!);
      const bytes = this.files.get(source);
      if (bytes) {
        this.files.set(destination, bytes);
        this.files.delete(source);
      }
    }
    for (const match of command.matchAll(/rm -f (?:-- )?('[^']*'|\S+)/g)) {
      const filePath = unquote(match[1]!);
      this.files.delete(filePath);
    }
    return "";
  }
}

function unquote(value: string): string {
  return value.startsWith("'") ? value.slice(1, -1) : value;
}

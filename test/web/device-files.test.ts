import { expect, it, onTestFinished, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { ComputerFiles } from "../../src/web/device-files.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { recordComputerFile, uploadPath, withComputerFiles } from "../../src/devices/files.js";
import { registerComputer, testCapabilities, testConnection } from "../helpers/device.js";

function fixture() {
  const config = loadTestConfig();
  const db = createDatabase(config);
  const repository = new ConversationRepository(db.db, createRepos(db.db, db.search));
  const devices = new DeviceHub(db.db, { isAllowed: async () => true });
  const owner = 42, thread = crypto.randomUUID(), deviceId = crypto.randomUUID();
  vi.spyOn(repository, "computer").mockResolvedValue({ deviceId, mode: "auto", folder: "/home/me/project", platform: "linux", name: "Work" });
  const client = testConnection(deviceId, owner);
  vi.spyOn(devices, "connection").mockReturnValue(client);
  const cancel = vi.spyOn(client, "cancel").mockImplementation(() => {});
  const request = vi.spyOn(client, "request").mockResolvedValue({ id: "", ok: true, data: Buffer.alloc(32).toString("base64") });
  const transfers = new ComputerFiles({ devices, repository, config });
  onTestFinished(async () => {
    transfers.clear();
    vi.useRealTimers();
    devices.close();
    await db.destroy();
  });
  const send = (body: BodyInit, headers?: HeadersInit) =>
    transfers.upload(new Request("http://localhost/", { method: "POST", body, headers }), owner, thread);
  const upload = async (size: number, partial = false) => {
    const response = await send(JSON.stringify({ name: "input.txt", type: "text/plain", size }));
    const { session } = await response.json() as { session: string };
    const chunk = 1024 * 1024;
    for (let offset = 0; offset < size; offset += chunk) {
      await send(new Uint8Array(Math.min(chunk, size - offset) + 28), {
        "X-File-Session": session, "X-File-Offset": String(offset), "X-File-Peer": Buffer.alloc(32).toString("base64"),
      });
      if (partial) break;
    }
    return session;
  };
  const resume = async (session: string, size: number) => {
    const result = await send(JSON.stringify({ name: "input.txt", type: "text/plain", size, resume: session }));
    return await result.json() as { session: string; ready?: boolean };
  };
  return { request, client, cancel, upload, resume, claim: (...ids: string[]) => transfers.claim(owner, thread, ids) };
}

it("releases a rejected claim for retry and forwards the final encrypted frame exactly once", async () => {
  const { request, cancel, upload, claim } = fixture();
  const session = await upload(1024 * 1024 + 9);
  expect(request).toHaveBeenCalledTimes(2); // key and non-final frame
  const initial = await claim(session);
  await expect(claim(session)).rejects.toMatchObject({ status: 409 });
  initial.release(false);
  const retry = await claim(session);
  await Promise.all([retry.publish(), retry.publish()]);
  retry.release(true);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ session, end: true, offset: 1024 * 1024 }));
  expect(cancel).not.toHaveBeenCalled();
  await expect(claim(session)).rejects.toMatchObject({ status: 409 });
});

it("cancels both complete and partial unclaimed transfers without publishing the files", async () => {
  const { request, cancel, upload, claim } = fixture();
  vi.useFakeTimers();
  const complete = await upload(1024 * 1024 + 2);
  const partial = await upload(1024 * 1024 + 3, true);
  await expect(claim(complete, partial)).rejects.toMatchObject({ status: 409 });
  vi.advanceTimersByTime(600_000);
  expect(cancel).toHaveBeenCalledWith(complete);
  expect(cancel).toHaveBeenCalledWith(partial);
  expect(request.mock.calls.some(([op]) => op.action === "upload" && op.end)).toBe(false);
  await expect(claim(complete)).rejects.toMatchObject({ status: 409 });
});

it("rechecks the first confirmed attachment on retry after the second write fails", async () => {
  const { request, upload, resume, claim } = fixture();
  const first = await upload(7), second = await upload(9);
  request.mockClear().mockResolvedValueOnce({ id: "1", ok: true }).mockRejectedValueOnce(new Error("Disk full"));
  const batch = await claim(first, second);
  await expect(batch.publish()).rejects.toThrow("Disk full");
  batch.release(false);

  expect(await resume(first, 7)).toEqual({ ready: true, session: first });
  const retry = await claim(first, second);
  request.mockResolvedValueOnce({ id: "3", ok: true, size: 7 });
  await retry.publish();
  retry.release(true);
  expect(request.mock.calls.map(([op]) => op.action === "upload" ? op.session : op.action)).toEqual([
    first, second, "stat", second,
  ]);
  await expect(claim(first)).rejects.toMatchObject({ status: 409 });
  await expect(claim(second)).rejects.toMatchObject({ status: 409 });
});

const revision = "a".repeat(64);
const capabilities = JSON.stringify({ ...JSON.parse(testCapabilities), uploadRevisions: true });

it("stages the authenticated final frame and keeps its revision even if the publish reply is lost", async () => {
  const { client, request, upload, claim } = fixture();
  client.receive(capabilities);
  request.mockResolvedValueOnce({ id: "1", ok: true, data: Buffer.alloc(32).toString("base64") })
    .mockResolvedValueOnce({ id: "2", ok: true, data: revision });
  const session = await upload(7);
  expect(request.mock.calls[1]![0]).toMatchObject({ action: "upload", stage: true, end: true });
  const pending = await claim(session);
  expect(pending.files[0]).toMatchObject({ session, revision });
  request.mockRejectedValueOnce(new Error("Connection lost"));
  await expect(pending.publish()).rejects.toThrow("Connection lost");
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ action: "publish", data: revision, session }));
  pending.release(false);
});

it("keeps uncertain receipts and serializes recovery with another file ID registering the same path", async () => {
  const config = loadTestConfig();
  const db = createDatabase(config);
  onTestFinished(() => db.destroy());
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const repository = new ConversationRepository(db.db, repos);
  const access = { isAllowed: async () => true };
  const devices = new DeviceHub(db.db, access);
  onTestFinished(() => devices.close());
  const owner = 42;
  await repos.users.ensure({ tgId: owner });
  const { id: deviceId } = await registerComputer(devices, owner, {
    name: "PC", platform: "windows", defaultFolder: "C:\\Work",
  });
  const device = { deviceId, name: "PC", platform: "windows" as const, mode: "auto" as const, folder: "C:\\Work" };
  const client = testConnection(deviceId, owner);
  client.receive(capabilities);
  vi.spyOn(devices, "connection").mockReturnValue(client);
  const request = vi.spyOn(client, "request").mockResolvedValue({ id: "", ok: true, data: "unknown" });
  const a = await repos.threads.create({ userId: owner, title: "A", device, origin: "web", topicId: null });
  const b = await repos.threads.create({ userId: owner, title: "B", device, origin: "web", topicId: null });
  const upload = async (receipt?: string) => {
    const session = crypto.randomUUID();
    const file = { name: "Note.txt", size: 5, type: "text/plain", path: uploadPath(a.id, session, "Note.txt") };
    const row = await recordComputerFile(repos.files, owner, a.id, device, { ...file, session, revision: receipt });
    return { file, session, id: row.id };
  };
  const old = await upload();
  const shared = await upload(revision);
  const orphan = await upload(revision);
  const transfers = new ComputerFiles({ devices, repository, config });
  const recover = () => transfers.recover(access, new AbortController().signal, Date.now() + 610_000);
  await withComputerFiles(deviceId, async () => {
    const copy = await recordComputerFile(repos.files, owner, b.id, { ...device, folder: "c:\\WORK" },
      { ...shared.file, path: shared.file.path.toUpperCase() });
    const message = await repos.messages.insert({ threadId: b.id, role: "assistant", textPlain: "report", content: {} });
    await repos.files.setMessageId(copy.id, message.id);
  });
  await recover();
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]![0]).toMatchObject({ action: "discard-upload", mode: "auto", path: orphan.file.path,
    session: orphan.session, data: revision });
  expect(await repos.files.get(orphan.id)).toBeDefined();
  request.mockResolvedValueOnce({ id: "", ok: true, data: "absent" });
  await recover();
  expect(await repos.files.get(orphan.id)).toBeUndefined();
  expect(await repos.files.get(old.id)).toBeDefined();
  expect(await repos.files.get(shared.id)).toBeDefined();
});

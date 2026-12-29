import { discardUpload } from "../../src/devices/discard-upload.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { ComputerFiles } from "../../src/web/device-files.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { testConnection } from "../helpers/device.js";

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
  return { request, cancel, upload, resume, claim: (...ids: string[]) => transfers.claim(owner, thread, ids) };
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

it("restricts cleanup to one generated filename in the Auto sandbox even for a Full chat", async () => {
  const device = { deviceId: crypto.randomUUID(), folder: "C:\\My PC\\#1", name: "PC",
    platform: "windows" as const, mode: "full" as const };
  const file = { session: crypto.randomUUID(), threadId: crypto.randomUUID(), name: "x#20%.txt", size: 42, createdAt: Date.now() };
  const remove = vi.fn();
  const recover = (dir: Record<string, unknown>, leaf: Record<string, unknown>) => discardUpload(device, "mxc", file, async (method, params) => {
    if (method === "fs/remove") remove(params);
    if (method !== "fs/getMetadata") return {};
    return String((params as { path: string }).path).endsWith(".txt") ? leaf : dir;
  });
  const parent = { isDirectory: true, isSymlink: false };
  const original = { isFile: true, size: file.size, isSymlink: false, modifiedAtMs: file.createdAt };
  await recover({ ...parent, isSymlink: true }, original);
  await recover(parent, { ...original, isSymlink: true });
  await recover(parent, { ...original, size: 99 });
  await recover(parent, { ...original, modifiedAtMs: file.createdAt + 600_000 });
  expect(remove).not.toHaveBeenCalled();
  await recover(parent, original);
  const root = "file:///C:/My%20PC/%231";
  expect(remove).toHaveBeenCalledExactlyOnceWith({
    path: root + "/.karilaa-files/" + file.threadId + "/" + file.session + "-x%2320%25.txt",
    recursive: false, force: false,
    sandbox: expect.objectContaining({ cwd: root, workspaceRoots: [root], windowsSandboxLevel: "mxc",
      permissions: expect.objectContaining({ type: "managed", network: "restricted" }) }),
  });
});

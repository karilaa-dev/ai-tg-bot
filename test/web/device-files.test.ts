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
  return { request, cancel, upload, claim: (...ids: string[]) => transfers.claim(owner, thread, ids) };
}

it("releases a rejected claim for retry and forwards the final encrypted frame exactly once", async () => {
  const { request, cancel, upload, claim } = fixture();
  const session = await upload(1024 * 1024 + 9);
  expect(request).toHaveBeenCalledTimes(2); // key and non-final frame
  const initial = await claim(session);
  await expect(claim(session)).rejects.toMatchObject({ status: 409 });
  initial.release();
  const retry = await claim(session);
  await Promise.all([retry.publish(), retry.publish()]);
  retry.release();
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

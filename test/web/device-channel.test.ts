import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { agree, DeviceChannel, loadDeviceIdentity, publicPart } from "../../src/devices/channel.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { newerVersion } from "../../src/web/device-versions.js";

it("keeps the same private identity after a restart and refuses unsafe identity files", () => {
  const root = mkdtempSync(join(tmpdir(), "pairing-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "identity");
  const first = publicPart(loadDeviceIdentity(path));
  expect(publicPart(loadDeviceIdentity(path))).toBe(first);
  expect(statSync(path).mode & 0o077).toBe(0);
  symlinkSync(path, join(root, "link"));
  expect(() => loadDeviceIdentity(join(root, "link"))).toThrow();
  chmodSync(path, 0o644);
  expect(() => loadDeviceIdentity(path)).toThrow();
});

it("authenticates ciphertext, direction, order and the current challenge", () => {
  const key = randomBytes(32);
  const frame = new DeviceChannel(key, "one", "client").encode("hello");
  const inbound = new DeviceChannel(key, "one");
  expect(inbound.decode(frame)).toBe("hello");
  expect(() => inbound.decode(frame)).toThrow();
  expect(() => new DeviceChannel(key, "two").decode(frame)).toThrow();
  expect(() => new DeviceChannel(key, "one", "client").decode(frame)).toThrow();
  const tampered = Buffer.from(frame, "base64");
  tampered[0] ^= 1;
  expect(() => new DeviceChannel(key, "one").decode(tampered.toString("base64"))).toThrow();
});

it("accepts only newer stable versions", () => {
  expect(newerVersion("0.0.10", "0.0.9")).toBe(true);
  for (const latest of ["0.0.2", "0.0.1", "0.0.3-beta", "1.2.3/evil", "1.2.03", undefined])
    expect(newerVersion(latest, "0.0.2")).toBe(false);
});

it.each(["linux", "macos", "windows"])("keeps the %s owner online during a forged reconnect and gates grants and updates on live capabilities", async platform => {
  const db = createDatabase(loadTestConfig());
  onTestFinished(() => db.destroy());
  await db.initialize();
  const owner = 42;
  await createRepos(db.db, db.search).users.ensure({ tgId: owner });
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  onTestFinished(() => hub.close());
  const [, code, key] = hub.pair(owner).code.split(".");
  const input = { code, name: "test", defaultFolder: platform === "windows" ? "C:\\Chats" : "/home/test", platform };
  const client = generateKeyPairSync("x25519").privateKey;
  const peer = publicPart(client);
  const shared = agree(client, key!);
  const pairing = new DeviceChannel(shared, `pair/${key}/${peer}`, "client");
  const payload = pairing.encode(JSON.stringify(input));
  await expect(hub.secureEnroll({ payload: "invalid", peer })).rejects.toMatchObject({ status: 403 });
  const result = await hub.secureEnroll({ payload, peer });
  expect(pairing.decode(result.payload)).toBe("paired");
  await expect(hub.secureEnroll({ payload, peer })).rejects.toMatchObject({ status: 403 });
  const [{ id }] = await hub.list(owner);
  const nonce = randomBytes(32).toString("base64");
  const request = new Request("https://example.com/api/device/live", { headers: { "x-client-protocol": "2",
    "x-device-nonce": nonce, "x-device-key": peer, "x-device-full": "1" } });
  const caps = { action: "capabilities", full: false, sandbox: platform === "windows" ? "mxc" : "", clientVersion: "0.0.12", codexVersion: "0.180.0",
    clientUpdate: true, codexUpdate: true };
  const sock = await hub.authenticate(request);
  const messages: string[] = [];
  const socket = { sendText: (value: string) => messages.push(value), ping: () => 1, close: vi.fn() };
  hub.attach(sock!, socket);
  expect(hub.status(id).online).toBe(false);
  const channel = new DeviceChannel(shared, `live/${key}/${peer}/${nonce}/${messages.shift()}`, "client");
  const send = (body: object) => sock!.receive(channel.encode(JSON.stringify(body)));
  const hello = channel.encode(JSON.stringify(caps));
  sock!.receive(hello);
  expect(hub.status(id)).toMatchObject({ online: true, fullEnabled: false, verified: true, clientVersion: "0.0.12" });
  const fake = (await hub.authenticate(request))!;
  hub.attach(fake, { ...socket, sendText: () => 1 });
  expect(() => fake.receive(hello)).toThrow();
  fake.close(1008, "protocol");
  expect(hub.status(id)).toMatchObject({ online: true, connectionId: sock!.connectionId });
  const command = async (action: string) => {
    await vi.waitFor(() => expect(messages.length).toBe(1));
    const command = JSON.parse(channel.decode(messages.shift()!));
    expect(command.action).toBe(action);
    return command;
  };
  const review = async (acknowledged = false) => {
    const warning = hub.warn(owner, id, acknowledged);
    const check = await command("refresh");
    send({ ...caps, full: true });
    send({ id: check.id, ok: true });
    return (await warning).confirmation;
  };
  const target = { deviceId: id, mode: "full" as const, folder: input.defaultFolder, confirmation: await review() };
  if (platform !== "linux") {
    await expect(hub.prepare(owner, target)).rejects.toMatchObject({ status: 409 });
    target.confirmation = await review(true);
  }
  const workspace = hub.prepare(owner, target);
  send({ id: (await command("prepare")).id, folder: target.folder, ok: true });
  expect(await workspace).toMatchObject({ mode: "full" });
  await expect(hub.prepare(owner, target)).rejects.toMatchObject({ status: 403 });
  send(caps);
  await expect(hub.prepare(owner, target)).rejects.toMatchObject({ reason: "full" });
  const versions = async () => ({ client: "0.0.13", codex: "0.181.0" });
  const update = { component: "client", connectionId: sock!.connectionId };
  await expect(hub.update(owner + 1, id, update, versions)).rejects.toMatchObject({ status: 404 });
  await expect(hub.update(owner, id, { ...update, connectionId: randomUUID() }, versions)).rejects.toMatchObject({ status: 409 });
  await expect(hub.update(owner, id, { ...update, url: "https://example.com" }, versions)).rejects.toThrow();
  await expect(hub.update(owner, id, update, async () => ({ client: "0.0.12" }))).rejects.toMatchObject({ status: 409 });
  for (const component of ["client", "codex"]) {
    const requested = hub.update(owner, id, { ...update, component }, versions);
    const msg = await command("update-" + component);
    expect(Object.keys(msg).sort()).toEqual(["action", "id"]);
    await expect(hub.update(owner, id, update, versions)).rejects.toMatchObject({ status: 409 });
    send({ id: msg.id, ok: true });
    await expect(requested).resolves.toEqual({ requested: true });
  }
  send({ ...caps, clientVersion: "0.0.11", full: true });
  expect(hub.status(id)).toMatchObject({ online: true, verified: true, autoEnabled: false, fullEnabled: false });
  for (const mode of ["full", "auto"] as const) {
    await expect(hub.prepare(owner, { ...target, mode })).rejects.toMatchObject({ reason: "outdated" });
  }
  await expect(hub.warn(owner, id)).rejects.toMatchObject({ reason: "outdated" });
  await expect(sock!.request({ action: "stat", mode: "auto", folder: target.folder, path: "file" }))
    .rejects.toMatchObject({ reason: "outdated" });
  const upgrade = hub.update(owner, id, update, async () => ({ client: "0.0.12" }));
  send({ id: (await command("update-client")).id, ok: true });
  await expect(upgrade).resolves.toEqual({ requested: true });
  expect(messages).toEqual([]);
  const unlink = (await hub.authenticate(request))!;
  const unlinkMessages: string[] = [];
  hub.attach(unlink, { ...socket, sendText: frame => unlinkMessages.push(frame) });
  expect(hub.status(id)).toMatchObject({ connectionId: sock!.connectionId });
  const remove = new DeviceChannel(shared, `live/${key}/${peer}/${nonce}/${unlinkMessages.shift()}`, "client");
  const encrypted = remove.encode('{"action":"disconnect"}');
  const replay = (await hub.authenticate(request))!;
  hub.attach(replay, { ...socket, sendText: () => 1 });
  expect(() => replay.receive(encrypted)).toThrow();
  replay.close(1008, "protocol");
  expect(hub.status(id).online).toBe(true);
  unlink.receive(encrypted);
  await vi.waitFor(() => expect(unlinkMessages).toHaveLength(1));
  expect(remove.decode(unlinkMessages[0]!)).toBe('{"action":"revoke"}');
  expect(channel.decode(messages.shift()!)).toBe('{"action":"revoke"}');
  expect(await hub.list(owner)).toEqual([]);
  expect(hub.status(id).online).toBe(false);
  const revoked = (await hub.authenticate(request))!;
  hub.attach(revoked, socket);
  const last = new DeviceChannel(shared, `live/${key}/${peer}/${nonce}/${messages.shift()}`, "client");
  revoked.receive(last.encode(JSON.stringify(caps)));
  expect(last.decode(messages.shift()!)).toBe('{"action":"revoke"}');
  expect(hub.status(id).online).toBe(false);
});

it("refuses bearer credentials and plaintext enrollment", async () => {
  const db = createDatabase(loadTestConfig());
  onTestFinished(() => db.destroy());
  await db.initialize();
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  onTestFinished(() => hub.close());
  expect(await hub.authenticate(new Request("https://example.com/api/device/live", {
    headers: { Authorization: "Bearer " + randomBytes(32).toString("base64url"), "X-Client-Protocol": "1" },
  }))).toBeUndefined();
  await expect(hub.secureEnroll({ code: hub.pair(42).code, name: "test", platform: "macos",
    defaultFolder: "/tmp/test" })).rejects.toMatchObject({ status: 403 });
});

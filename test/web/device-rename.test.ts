import { registerComputer } from "../helpers/device.js";
import { randomBytes, randomUUID } from "node:crypto";
import { serve } from "bun";
import { expect, it, onTestFinished } from "vitest";
import { AccessControl } from "../../src/access/control.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { workspace } from "../../src/devices/workspace.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import { WebChatAuth } from "../../src/web/chat-auth.js";
import type { ClientDevice, DeviceWorkspace } from "../../src/web/device-types.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { createWebRoutes } from "../../src/web/server.js";
import { WebSessionStore } from "../../src/web/session-store.js";
import { signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";

const owner = 42, other = 84;

async function fixture() {
  const config = loadTestConfig({ ...telegramLoginConfig, WEB_ENABLED: true });
  const db = createDatabase(config);
  onTestFinished(() => db.destroy());
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const access = new AccessControl(db.db);
  await access.initialize();
  const auth = new WebChatAuth(config, access, new WebSessionStore(db.db));
  const cookies = new Map<number, string>();
  for (const userId of [owner, other]) {
    await repos.users.ensure({ tgId: userId });
    await access.allow(userId);
    const cookie = await auth.establishSession(new Request(telegramLoginConfig.WEB_PUBLIC_URL), userId);
    cookies.set(userId, cookie.split(";")[0]!);
  }
  const devices = new DeviceHub(db.db, access);
  const controller = new AbortController();
  const repository = new ConversationRepository(db.db, repos);
  const api = createWebRoutes({
    config, db: db.db, devices, access, repository,
    logger: createLogger(config), chat: signInOnlyChat(), fileResolver: new FileResolver(repos.files),
  }, controller.signal);
  const server = serve({ hostname: "127.0.0.1", port: 0, routes: api.routes, fetch: api.fetch });
  onTestFinished(async () => { controller.abort(); await server.stop(true); });

  const register = () => registerComputer(devices, owner, { name: "Desktop", platform: "linux", defaultFolder: "/home/me/chats" });
  const { id, peer } = await register();
  const rename = (body: unknown, user = owner, boundUser = user, device: string = id) =>
    fetch(new URL(`/api/chat/devices/${device}/rename`, server.url), {
      method: "POST", body: JSON.stringify(body), headers: {
        Origin: telegramLoginConfig.WEB_PUBLIC_URL, "X-Chat-Request": "1", "Content-Type": "application/json",
        Cookie: cookies.get(user) ?? "", "X-Chat-User": String(boundUser),
      },
    });
  const list = async (user = owner) => {
    const response = await fetch(new URL("/api/chat/devices", server.url), { headers: {
      Cookie: cookies.get(user)!, "X-Chat-User": String(user), "X-Chat-Request": "1",
    } });
    expect(response.status).toBe(200);
    return (await response.json() as { devices: ClientDevice[] }).devices;
  };
  return { devices, id, peer, register, repos, rename, list, repository };
}

it("renames the paired device and only that owner's matching workspace labels", async () => {
  const { devices, id, peer, register, repos, rename } = await fixture();
  const sibling = await register();
  const binding: DeviceWorkspace = { deviceId: id, name: "Desktop", platform: "linux", folder: "/home/me/work", mode: "auto" };
  const create = (userId: number, device?: DeviceWorkspace) =>
    repos.threads.create({ userId, device, origin: "web", title: "Original title", topicId: null });
  const mine = await create(owner, binding);
  const theirs = await create(other, binding);
  const separate = await create(owner, { ...binding, deviceId: sibling.id });
  const cloud = await create(owner);
  const name = 'Рабочий "ПК" 🖥';
  const result = await rename({ name: `  ${name}  ` });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ ok: true });
  const paired = await devices.list(owner);
  expect(paired.find(item => item.id === id)).toMatchObject({ name, defaultFolder: "/home/me/chats", online: false });
  expect(paired.find(item => item.id === sibling.id)?.name).toBe("Desktop");
  expect(workspace((await repos.threads.get(mine.id))!)).toEqual({ ...binding, name });
  for (const row of [theirs, separate, cloud]) expect(await repos.threads.get(row.id)).toEqual(row);
  const client = await devices.authenticate(new Request("https://chat.example/api/device/live", {
    headers: { "X-Device-Key": peer, "X-Device-Nonce": randomBytes(32).toString("base64"), "X-Client-Protocol": "2" },
  }));
  expect(client?.id).toBe(id);
});

it("rejects unbound, cross-account, malformed and revoked computer renames", async () => {
  const { devices, id, rename } = await fixture();
  const input = { name: "Changed" };
  expect((await rename(input, 0)).status).toBe(401);
  expect((await rename(input, other, owner)).status).toBe(401);
  expect((await rename(input, other)).status).toBe(404);
  expect((await rename(input, owner, owner, "invalid-id")).status).toBe(400);
  for (const bad of [{}, { name: "   " }, { name: "a".repeat(81) }, { name: "a\0b" }, { ...input, defaultFolder: "/tmp" }]) {
    expect((await rename(bad)).status).toBe(400);
  }
  expect((await devices.list(owner))[0]?.name).toBe("Desktop");
  await devices.revoke(owner, id);
  expect((await rename(input)).status).toBe(404);
});

it("updates icons for one computer and decorates only its owner's website chats", async () => {
  const { id, register, repos, rename, list, repository } = await fixture();
  const sibling = await register();
  const device: DeviceWorkspace = { deviceId: id, name: "Desktop", platform: "linux", mode: "auto",
    folder: `/home/me/chats/${randomUUID()}` };
  const create = (userId: number, folder: string) =>
    repos.threads.create({ userId, device: { ...device, folder }, origin: "web", title: "Test", topicId: null });
  const mine = await create(owner, device.folder);
  const custom = await create(owner, "/home/me/chats/work");
  const differentRoot = await create(owner, `/home/me/projects/${randomUUID()}`);
  const otherUser = await create(other, device.folder);
  expect((await list()).find(item => item.id === id)).not.toHaveProperty("icon");
  for (const icon of ["laptop", "server", "mini", "desktop", "workstation"]) {
    expect((await rename({ name: "Work", icon })).status).toBe(200);
    expect((await list()).find(item => item.id === id)).toMatchObject({ name: "Work", icon });
  }
  expect((await rename({ name: "Studio" })).status).toBe(200);
  const devices = await list();
  expect(devices.find(item => item.id === id)).toMatchObject({ name: "Studio", icon: "workstation" });
  expect(devices.find(item => item.id === sibling.id)).not.toHaveProperty("icon");
  expect(await list(other)).toEqual([]);
  const row = (await repos.threads.get(mine.id))!;
  expect(workspace(row)).toEqual({ ...device, name: "Studio" });
  const display = { ...device, name: "Studio", icon: "workstation", defaultLocation: true };
  expect(await repository.chatDevice(row)).toEqual(display);
  const threads = (await repository.threads(owner, 0)).items;
  expect(threads.find(item => item.id === mine.id)?.device).toEqual(display);
  for (const thread of [custom, differentRoot]) {
    expect(threads.find(item => item.id === thread.id)?.device).not.toHaveProperty("defaultLocation");
  }
  expect(await repository.chatDevice(otherUser)).toEqual(device);
  expect((await rename({ name: "Studio", icon: null })).status).toBe(200);
  expect((await list()).find(item => item.id === id)).not.toHaveProperty("icon");
  expect(await repository.chatDevice(row)).toEqual({ ...device, name: "Studio", defaultLocation: true });
});

it("rejects unauthorized or invalid icon changes without partially applying the name", async () => {
  const { devices, id, rename, list } = await fixture();
  const input = { name: "My PC", icon: "server" };
  expect((await rename(input)).status).toBe(200);
  expect((await rename({ ...input, icon: null }, other)).status).toBe(404);
  expect((await rename({ ...input, icon: "mini" }, other, owner)).status).toBe(401);
  expect((await rename({ icon: "desktop" })).status).toBe(400);
  for (const icon of ["", "auto", "phone", "Laptop", "../server", true, 42, ["server"], { name: "server" }]) {
    expect((await rename({ name: "Changed", icon })).status).toBe(400);
  }
  expect((await list())[0]).toMatchObject(input);
  await devices.revoke(owner, id);
  expect((await rename(input)).status).toBe(404);
});

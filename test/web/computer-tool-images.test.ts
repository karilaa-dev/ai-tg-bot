import { serve } from "bun";
import { expect, it, onTestFinished, vi } from "vitest";
import { ToolActivityCollector } from "../../src/ai/toolActivity.js";
import { ThreadBridge } from "../../src/codex/threadBridge.js";
import { sha256Hex } from "../../src/files/hash.js";
import { ComputerImageReads } from "../../src/devices/imageReads.js";
import { computerImage } from "../../src/devices/files.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { RoutedRuntime } from "../../src/devices/runtime.js";
import { BotChatService } from "../../src/web/chat-service.js";
import type { ChatHistory } from "../../src/web/chat-types.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { createWebRoutes } from "../../src/web/server.js";
import { testCapabilities, testConnection } from "../helpers/device.js";
import { createGrammyEmulator } from "../helpers/grammy-emulate.js";
import { fakeTelegramLogin, telegramLoginConfig } from "../helpers/telegram-login.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";

const device = { deviceId: crypto.randomUUID(), folder: "C:\\Work", mode: "full", platform: "windows", name: "PC" } as const;
const screenshot = "C:\\Work\\images\\screen.png";

it("only maps native raster paths below the computer's selected folder", () => {
  expect(computerImage(device, screenshot)).toEqual({ path: "images/screen.png", mime: "image/png" });
  expect(computerImage(device, "c:/WORK/Photo.JPG")).toEqual({ path: "Photo.JPG", mime: "image/jpeg" });
  expect(computerImage(device, ".\\x.avif")?.mime).toBe("image/avif");
  for (const path of ["C:/Work2/x.png", "D:/Work/x.png", "C:x.png", "\\\\host\\x.png", "/outside.png",
    "x.png:stream.png", "../x.png", ".git/x.png", ".agents/x.png", ".codex/x.png", "[redacted].png", "image.svg", "a.png.exe"]) {
    expect(computerImage(device, path), path).toBeUndefined();
  }
  for (const platform of ["linux", "macos"] as const) {
    const pc = { ...device, platform, folder: "/project" };
    expect(computerImage(pc, "/project/.karilaa-files/id/photo.webp")?.path).toBe(".karilaa-files/id/photo.webp");
    expect(computerImage(pc, "images/plot.gif")?.path).toBe("images/plot.gif");
    for (const path of ["/etc/secret.png", "/project-other/photo.png", "/project/../project/x.png", "/project/.git/x.png"]) {
      expect(computerImage(pc, path), path).toBeUndefined();
    }
  }
});

async function fixture() {
  const env = await createGrammyEmulator({ config: { ...telegramLoginConfig, WEB_ENABLED: true, WEB_ADMIN_USER_IDS: [1002] } });
  const { db, repos, services, config } = env;
  const { access, fileResolver, logger } = services;
  const repository = new ConversationRepository(db.db, repos);
  const devices = new DeviceHub(db.db, access);
  const client = testConnection(device.deviceId, env.user.id);
  const capabilities = (enabled: boolean) => client.receive(JSON.stringify({ ...JSON.parse(testCapabilities), full: true, verifiedToolImageSnapshots: enabled }));
  capabilities(true);
  vi.spyOn(devices, "connection").mockReturnValue(client);
  const key = Buffer.alloc(32).toString("base64");
  const request = vi.spyOn(client, "request").mockImplementation(async op => ({
    id: "", ok: true, size: 45, end: true, data: op.action === "key" ? key : Buffer.alloc(45 + 28).toString("base64"),
  }));
  const runtime = new RoutedRuntime({ config, repos }, workspaceRuntime(), devices);
  const owner = env.user.id;
  const user = (await repos.users.get(owner))!;
  const thread = await repos.threads.create({ userId: owner, title: "Computer", topicId: null, origin: "web", device });
  const bridge = new ThreadBridge({ config, db, repos, user, thread, device, logger, commandRuntime: runtime });
  await bridge.beginTurn({ api: env.bot.api, chatId: owner, resolveFile: async () => { throw new Error("No server file access"); } });
  onTestFinished(async () => {
    await bridge.endTurn();
    await runtime.dispose();
    await env.dispose();
  });
  return { env, repository, devices, owner, thread, bridge, client, capabilities, request, key, access, fileResolver, logger };
}

it("matches native image reads by session and request and drops ambiguous versions", () => {
  const reads = new ComputerImageReads(device);
  const request = { id: 1, method: "fs/readFile", params: { path: "file:///C%3A/Work/images/screen.png" } };
  const reply = (data: string) => ({ id: 1, result: { dataBase64: Buffer.from(data).toString("base64") } });
  reads.request("one", request);
  reads.reply("two", reply("unrelated"));
  expect(reads.take(screenshot)).toBeUndefined();
  reads.reply("one", reply("first"));
  expect(reads.take("other.png")).toBeUndefined();
  expect(reads.take(screenshot)).toBe(sha256Hex("first"));
  expect(reads.take(screenshot)).toBeUndefined();
  for (const same of [false, true]) {
    reads.request("one", request);
    reads.request("two", request);
    reads.reply("two", reply(same ? "first" : "replacement"));
    reads.reply("one", reply("first"));
    for (let n = 0; n < 2; n++) expect(reads.take(screenshot)).toBe(same ? sha256Hex("first") : undefined);
  }
  reads.request("one", request);
  reads.reply("one", { id: 1, error: { code: 123 } });
  expect(reads.take(screenshot)).toBeUndefined();
  reads.request("one", request);
  reads.reply("one", reply("final"));
  expect(reads.take(screenshot)).toBe(sha256Hex("final"));
});

it("keeps separate local captures when a screenshot is overwritten and bounds the per-turn budget", async () => {
  const { bridge, capabilities, request, env } = await fixture();
  const images = bridge.toolImages!;
  const signal = new AbortController().signal;
  const digest = sha256Hex("first");
  capabilities(false);
  expect(await images.preview(screenshot, signal, digest)).toEqual({});
  capabilities(true);
  expect(await images.preview("D:\\Other\\photo.png", signal)).toEqual({});
  expect(await images.preview(screenshot, AbortSignal.abort())).toEqual({});
  expect(await images.preview(screenshot, signal)).toEqual({});
  expect(request).not.toHaveBeenCalled();
  request.mockRejectedValueOnce(new Error("missing"));
  expect(await images.preview(screenshot, signal, digest)).toEqual({});
  request.mockResolvedValue({ ok: true, id: "", size: 12 * 1024 * 1024 });
  const snapshots = await Promise.all([1, 2, 3].map(n => images.preview(screenshot, signal, sha256Hex(String(n)))));
  expect(snapshots).toEqual([{ computerSnapshot: expect.any(String), computerSnapshotVerified: true }, { computerSnapshot: expect.any(String), computerSnapshotVerified: true }, {}]);
  expect(snapshots[0]).not.toEqual(snapshots[1]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({
    action: "snapshot", snapshotSha256: sha256Hex("2"), folder: device.folder, mode: "full", path: "images/screen.png", limit: 12 * 1024 * 1024,
  }), expect.any(AbortSignal));
  expect(env.repos.messages.liveToolImages.size).toBe(0);
});

it("serves only scoped live and historical computer tool images over the encrypted chat routes", async () => {
  const { env, repository, devices, owner, thread, capabilities, request, key, access, fileResolver, logger } = await fixture();
  const { db, repos, services, config } = env;
  const chat = new BotChatService({ services, repository, api: env.bot.api, devices });
  const collector = new ToolActivityCollector();
  const record = (path: string, snapshot?: string, isError = false) => collector.onEvent({
    type: "tool_execution_end", toolCallId: crypto.randomUUID(), toolName: "view_image", args: { path },
    result: { details: { status: "completed" } }, isError, computerSnapshot: snapshot,
  });
  const snapshot = crypto.randomUUID();
  record(screenshot, snapshot);
  record(screenshot);
  record(screenshot, undefined, true);
  record("D:\\other.png");
  const activity = collector.snapshot()!;
  const draft = vi.spyOn(services.turnCoordinator, "draft").mockReturnValue({ text: "", thinking: "", toolActivity: activity });
  const save = () => repos.messages.insert({ threadId: thread.id, role: "assistant", textPlain: "done", content: { toolActivity: activity } });
  const first = await save();
  const fork = await repos.threads.create({ title: "Child", userId: owner, topicId: null, origin: "web",
    device, parentThreadId: thread.id, forkPointMessageId: first.id });
  await save();
  const login = await fakeTelegramLogin();
  const controller = new AbortController();
  const api = createWebRoutes({ config, db: db.db, access, fileResolver, repository, devices, logger, telegramAuth: login.dependencies,
    chat: { service: chat, botUsername: "test_bot" }, turnDraft: id => services.turnCoordinator.draft(id) }, controller.signal);
  const server = serve({ hostname: "127.0.0.1", port: 0, development: false, routes: api.routes, fetch: api.fetch });
  onTestFinished(async () => { controller.abort(); await server.stop(true); await api.drain(); });
  const headers = { Cookie: await login.signIn(server.url, owner), "X-Chat-User": String(owner) };
  const admin = { Cookie: await login.signIn(server.url, 1002), "X-Chat-User": "1002" };
  await access.allow(1003);
  await repos.users.ensure({ tgId: 1003 });
  const other = { Cookie: await login.signIn(server.url, 1003), "X-Chat-User": "1003" };
  const url = (id: string, threadId = thread.id) => new URL(`/api/chat/threads/${threadId}/tool-images/${id}/thumbnail`, server.url);
  const history = await (await fetch(new URL(`/api/chat/threads/${thread.id}/messages`, server.url), { headers })).json() as ChatHistory;
  const [captured, original, failed, outside] = history.messages[0]!.toolActivity!.calls.map(call => call.imageIds?.[0]);
  const later = history.messages[1]!.toolActivity!.calls[0]!.imageIds![0]!;
  const live = history.draft!.toolActivity!.calls[0]!.imageIds![0]!;
  expect(captured).toMatch(/^pc-snapshot-/);
  expect(original).toMatch(/^pc-file-/);
  expect([failed, outside]).toEqual([undefined, undefined]);
  expect(live).toMatch(/^pc-snapshot-live-/);
  expect(activity.calls[0].imageIds).toBeUndefined();
  expect(JSON.stringify(history)).not.toContain(snapshot);
  expect((await repository.history(thread.id)).messages[0]!.toolActivity!.calls[0]!.imageIds).toBeUndefined();
  expect((await fetch(url(captured!))).status).toBe(401);
  expect((await fetch(url(captured!), { headers: admin })).status).toBe(403);
  expect((await fetch(url(captured!), { headers: other })).status).toBe(404);
  expect((await fetch(url(live), { headers: other })).status).toBe(404);
  expect((await fetch(url(later, fork.id), { headers })).status).toBe(404);
  expect((await fetch(url(captured!.replace("snapshot", "file")), { headers })).status).toBe(404);
  expect((await fetch(url(captured!), { headers, method: "POST" })).status).toBe(403);
  const adminUrl = new URL(url(captured!).href.replace("/api/chat/", "/api/"));
  expect((await fetch(adminUrl, { headers: admin })).status).toBe(400);
  expect(request).not.toHaveBeenCalled();
  const manifest = await fetch(url(captured!, fork.id), { headers });
  expect(manifest.headers.get("X-Karilaa-Computer")).toBe("1");
  expect(manifest.headers.get("Cache-Control")).toContain("no-store");
  const init = await manifest.json() as { session: string };
  expect(init).toEqual({ key, size: 45, mime: "image/png", session: expect.any(String) });
  const chunk = await fetch(url(captured!), { method: "POST", headers: { ...headers,
    "X-Chat-Request": "1", "X-File-Session": init.session, "X-File-Peer": key, "X-File-Size": "45", "X-File-Offset": "0" } });
  expect((await chunk.arrayBuffer()).byteLength).toBe(45 + 28);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ action: "preview", path: "images/screen.png", snapshot }), expect.anything());
  expect((await fetch(url(live), { method: "HEAD", headers })).status).toBe(200);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ action: "stat", snapshot }), expect.anything());
  draft.mockReturnValue(null);
  expect((await fetch(url(live), { headers })).status).toBe(404);
  capabilities(false);
  request.mockClear();
  expect((await fetch(url(captured!), { headers })).status).toBe(404);
  expect(request).not.toHaveBeenCalled();
  expect((await fetch(url(original!), { headers, method: "HEAD" })).status).toBe(200);
  expect(request.mock.calls[0]![0]).toEqual({ action: "stat", path: "images/screen.png", folder: device.folder, mode: "full" });
});

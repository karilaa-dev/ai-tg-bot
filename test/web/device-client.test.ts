import { enrollment } from "../helpers/device.js";
import { TEST_PNG } from "../helpers/codexMedia.js";
import { ToolActivityCollector } from "../../src/ai/toolActivity.js";
import { withComputerImages } from "../../src/web/computer-tool-images.js";
import { previewComputerFile, uploadComputerFile } from "../../src/web/client/chat/device-files.js";
import { recordComputerFile, uploadPath } from "../../src/devices/files.js";
import { ComputerFiles } from "../../src/web/device-files.js";
import { WebNotFound } from "../../src/web/repository.js";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import { responseEvents } from "../../scripts/modal-check/responses.js";
import { AccessControl } from "../../src/access/control.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { RoutedRuntime } from "../../src/devices/runtime.js";
import { raceWithAbort } from "../../src/files/cancel.js";
import { FileResolver } from "../../src/files/resolver.js";
import { createLogger } from "../../src/logger.js";
import { WebChatAuth } from "../../src/web/chat-auth.js";
import type { ChatThread } from "../../src/web/chat-types.js";
import type { ClientDevice } from "../../src/web/device-types.js";
import { ConversationRepository } from "../../src/web/repository.js";
import { startWebServer } from "../../src/web/server.js";
import { WebSessionStore } from "../../src/web/session-store.js";
import { signInOnlyChat, telegramLoginConfig } from "../helpers/telegram-login.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";

const owner = 42;
const other = 84;

// Keep the real website, session middleware, device sockets, SQLite and runtime.
// Only chat creation is reduced to its database operation. No Telegram traffic.
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-client-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const config = loadTestConfig({
    ...telegramLoginConfig, WEB_ENABLED: true, WEB_HOST: "127.0.0.1", WEB_PORT: 0,
    FILE_STORAGE_PATH: path.join(root, "server-files"),
  });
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
  const repository = new ConversationRepository(db.db, repos);
  const chat = signInOnlyChat();
  chat.service.schedules = async id => ({ items: await repos.schedules.list(id) });
  chat.service.createSchedule = (id, input) => repos.schedules.create(id, input);
  chat.service.updateSchedule = (id, key, patch) => repos.schedules.update(id, key, patch);
  chat.service.threads = (id, offset) => repository.threads(id, offset);
  chat.service.createThread = async (userId, title = "Computer", device) => {
    const thread = await repos.threads.create({ userId, title, device, topicId: null, origin: "web" });
    return (await repository.threads(userId, 0)).items.find(item => item.id === thread.id)!;
  };
  chat.service.requireThread = async (userId, threadId) => {
    if ((await repos.threads.get(threadId))?.user_id !== userId) throw new WebNotFound();
  };
  chat.service.send = async (userId, threadId, input) => {
    const device = (await repository.computer(threadId))!;
    const claim = await input.claimUploads?.();
    let accepted = false;
    try {
      const rows = [];
      for (const data of claim?.files ?? []) rows.push(await recordComputerFile(repos.files, userId, threadId, device, data));
      await claim?.publish();
      const message = await repos.messages.insert({ threadId, role: "user", textPlain: input.text, content: { text: input.text } });
      for (const row of rows) await repos.files.setMessageId(row.id, message.id);
      accepted = true;
      return { messageId: message.id, turnId: 1, queued: false };
    } finally { claim?.release(accepted); }
  };
  const hub = new DeviceHub(db.db, access);
  const modal = workspaceRuntime();
  const runtime = new RoutedRuntime({ config, repos }, modal, hub);
  onTestFinished(() => runtime.dispose());
  const assetsDirectory = path.join(root, "assets");
  await fs.mkdir(assetsDirectory);
  await fs.writeFile(path.join(assetsDirectory, "index.html"), "<title>Test</title>");
  const web = (await startWebServer({ config, db: db.db, access, repository, devices: hub,
    chat, logger: createLogger(config), fileResolver: new FileResolver(repos.files), assetsDirectory }))!;
  onTestFinished(() => web.stop());
  const request = (route: string, body?: object, user = owner) => fetch(new URL("/api/chat/" + route, web.url), {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { Cookie: cookies.get(user) ?? "", "X-Chat-User": String(user), Origin: telegramLoginConfig.WEB_PUBLIC_URL,
      "X-Chat-Request": "1", "Content-Type": "application/json" },
  });
  async function pair() {
    const result = await request("devices/pair", { protocol: 2 });
    expect(result.status).toBe(200);
    const body = await result.json() as { code: string; expiresAt: number };
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    return body.code;
  }
  const folder = path.join(root, "Default location");
  const enroll = (code: string, extra?: Record<string, string>) => fetch(new URL("/api/device/pair", web.url), {
    method: "POST", headers: { "X-Chat-Request": "1", "X-Client-Protocol": "2", "Content-Type": "application/json", ...extra },
    body: JSON.stringify(enrollment(code, { name: "Test computer", platform: process.platform === "win32" ? "windows" : "linux", defaultFolder: folder })),
  });
  async function list(userId = owner) {
    const result = await request("devices", undefined, userId);
    expect(result.status).toBe(200);
    return (await result.json() as { devices: ClientDevice[] }).devices;
  }
  const relay = (route: string, options: RequestInit) => fetch(new URL("/api/chat/" + route, web.url), {
    ...options, headers: { ...options.headers, Cookie: cookies.get(owner)!, "X-Chat-User": String(owner),
      Origin: telegramLoginConfig.WEB_PUBLIC_URL, "X-Chat-Request": "1" },
  });
  return { root, folder, origin: web.url.origin, runtime, modal, request, pair, list, enroll, relay, repos, repository, hub, config, access };
}

it("requires a signed-in owner and a fresh single-use desktop enrollment", async () => {
  const f = await fixture();
  expect((await f.request("devices/pair", {}, 0)).status).toBe(401);
  const first = await f.pair();
  const next = await f.pair();
  expect((await f.enroll(first)).status).toBe(403);
  expect((await f.enroll(next, { Origin: telegramLoginConfig.WEB_PUBLIC_URL })).status).toBe(403);
  expect((await f.enroll(next, { "X-Client-Protocol": "1" })).status).toBe(403);
  const response = await f.enroll(next);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  await response.body?.cancel();
  expect((await f.enroll(next)).status).toBe(403);
  const [device] = await f.list();
  expect(device).toMatchObject({ online: false, autoEnabled: false, fullEnabled: false });
  expect(device).not.toHaveProperty("token");
  expect(await f.list(other)).toEqual([]);
  for (const action of ["full-access", "revoke"]) {
    expect((await f.request(`devices/${device!.id}/${action}`, {}, other)).status).toBe(404);
  }
  const input = { device: { deviceId: device!.id } };
  expect((await f.request("threads", input, other)).status).toBe(404);
  expect((await f.request("threads", input)).status).toBe(409);
  expect((await f.request(`devices/${device!.id}/revoke`, {})).status).toBe(200);
  expect(await f.list()).toEqual([]);
  expect((await f.request("threads", input)).status).toBe(404);
});

it("schedules an offline computer from its web chat and pauses the task on unlink", async () => {
  const f = await fixture();
  const paired = await f.enroll(await f.pair());
  expect(paired.status).toBe(200);
  await paired.body?.cancel();
  const [pc] = await f.list();
  const device = { deviceId: pc!.id, name: pc!.name, platform: pc!.platform, mode: "auto" as const, folder: f.folder };
  const thread = await f.repos.threads.create({ userId: owner, topicId: null, origin: "web", device, title: "Tests" });
  const input = { threadId: thread.id, title: "Daily", prompt: "Run tests", nextRunAt: Date.now() + 60_000, intervalMinutes: 1440 };
  expect((await f.request("schedules", input, other)).status).toBe(404);
  expect((await f.request("schedules", { ...input, device: { ...device, mode: "full" } })).status).toBe(400);
  const created = await f.request("schedules", input);
  expect(created.status).toBe(201);
  const schedule = await created.json() as { id: string };
  expect(schedule).toMatchObject({ enabled: true, threadId: thread.id, device: { name: pc!.name, mode: "auto" } });
  expect(await (await f.request("schedules", undefined, other)).json()).toEqual({ items: [] });
  expect((await f.request(`devices/${pc!.id}/revoke`, {})).status).toBe(200);
  expect(await (await f.request("schedules")).json()).toMatchObject({ items: [{ id: schedule.id, enabled: false }] });
  expect((await f.relay(`schedules/${schedule.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }) })).status).toBe(409);
});

// Every turn gets a fresh App Server and an executor on the same paired
// computer. Hold the first model responses until all the turns are in flight.
type NativeTurn = { thread: ChatThread; cmd: string; resume?: string };
async function nativeTurns(runtime: RoutedRuntime, turns: NativeTurn[]) {
  const calls = turns.map(() => 0);
  const barrier = Promise.withResolvers<void>();
  const signal = AbortSignal.timeout(25_000);
  const model = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 426 });
      const i = turns.findIndex(({ thread }) => req.headers.get("authorization") === "Bearer test-" + thread.id);
      if (new URL(req.url).pathname !== "/v1/responses" || i < 0) {
        return new Response(null, { status: 404 });
      }
      const { cmd } = turns[i]!;
      const call = ++calls[i]!;
      if (calls.every(n => n > 0)) barrier.resolve();
      await raceWithAbort(barrier.promise, signal);
      const id = crypto.randomUUID();
      return new Response(responseEvents(call === 1 ? { item: {
        type: "custom_tool_call", namespace: "functions", name: "exec", id, call_id: id,
        input: "text(await tools.exec_command(" + JSON.stringify({ cmd, login: false }) + "))",
      } } : "Done", call), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const write = fs.writeFile;
  let localProvider = false;
  const override = vi.spyOn(fs, "writeFile").mockImplementation(async (file, contents, options) => {
    if (path.basename(String(file)) === "config.toml") {
      contents = `openai_base_url="${model.url.origin}/v1"\nchatgpt_base_url="${model.url.origin}/backend-api"\n` + contents;
      localProvider = true;
    }
    return write(file, contents, options);
  });
  try {
    const ids = await Promise.all(turns.map(({ thread, resume }) =>
      runtime.withCodex({ userId: owner, threadId: thread.id, signal }, async rpc => {
        expect(localProvider).toBe(true);
        const info = await rpc.request("environment/info", { environmentId: "computer" }, signal);
        expect(fileURLToPath(String(info.cwd))).toBe(thread.device!.folder);
        await rpc.request("account/login/start", { type: "apiKey", apiKey: "test-" + thread.id }, signal);
        const started = resume
          ? await rpc.request("thread/resume", { threadId: resume, excludeTurns: true }, signal)
          : await rpc.request("thread/start", { model: "gpt-6.3-astra" }, signal);
        const threadId = (started.thread as { id: string }).id;
        if (resume) expect(threadId).toBe(resume);
        const done = Promise.withResolvers<string>();
        rpc.onNotification = (method, params) => {
          if (method === "turn/completed") done.resolve((params.turn as { status: string }).status);
        };
        await rpc.request("turn/start", { threadId,
          input: [{ type: "text", text: "Test the connected computer." }] }, signal);
        expect(await raceWithAbort(done.promise, signal)).toBe("completed");
        return threadId;
      })));
    expect(calls).toEqual(turns.map(() => 2));
    expect(new Set(ids).size).toBe(turns.length);
    return ids;
  } finally {
    override.mockRestore();
    await model.stop(true);
  }
}

// Select the built client and optionally a specific installed native Codex
// executable. Its settings and sandbox state stay inside the test fixture.
const binary = process.env.KARILAA_TEST_CLIENT;
it.runIf(!!binary && process.platform === "linux" && !!Bun.which("/usr/bin/xdg-open") && !!Bun.which("mkfifo"))(
  "pairs through the Blood client's browser callback only after an authenticated approval", async () => {
    if (!binary || !path.isAbsolute(binary)) throw new Error("KARILAA_TEST_CLIENT must be an absolute path.");
    const f = await fixture();
    const home = path.join(f.root, "browser");
    await fs.mkdir(home, { mode: 0o700 });
    // xdg-open's headless generic handler runs only the fixture browser. Pass the
    // URL through a private pipe so the fragment never reaches disk or test logs.
    const fifo = path.join(home, "link");
    expect(await Bun.spawn(["mkfifo", "-m", "600", fifo]).exited).toBe(0);
    await fs.writeFile(path.join(home, "capture-link"), '#!/bin/sh\nprintf "%s" "$1" > "$HOME/link"\n', { mode: 0o700 });
    const pipe = await fs.open(fifo, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    onTestFinished(() => pipe.close());
    const env = {
      HOME: home, TMPDIR: home, CODEX_HOME: path.join(home, ".codex"), XDG_CONFIG_HOME: path.join(home, ".config"),
      PATH: home + ":/usr/bin:/bin", BROWSER: "capture-link", XDG_CURRENT_DESKTOP: "X-Generic",
      AI_KARILAA_CODEX: process.env.KARILAA_TEST_CODEX,
    };
    for (const tamper of [true, false]) {
      const worker = Bun.spawn([binary, "setup"], {
        cwd: home, env, stdin: Buffer.from([f.origin, "", "Browser PC", f.folder, ""].join("\n")),
        stdout: "ignore", stderr: "ignore", timeout: 12_000,
      });
      try {
        const link = Buffer.alloc(256);
        const length = await vi.waitFor(async () => {
          const { bytesRead } = await pipe.read(link, 0, link.length, null);
          if (!bytesRead) throw new Error("Waiting for the client to open the pairing page.");
          return bytesRead;
        }, { timeout: 6_000, interval: 50 });
        const prefix = f.origin + "/chat/?view=computers#connect=";
        expect(link.toString("utf8", 0, prefix.length) === prefix).toBe(true);
        const fragment = link.toString("utf8", prefix.length, length);
        link.fill(0);
        expect(/^[0-9a-f]{64}$/.test(fragment)).toBe(true);
        const key = Buffer.from(fragment, "hex");
        const id = createHash("sha256").update(key).digest("hex");
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        key.fill(0);
        cipher.setAAD(Buffer.from("ai-karilaa/pair-callback/v1"));
        const code = await f.pair();
        const sealed = Buffer.concat([nonce, cipher.update(code), cipher.final(), cipher.getAuthTag()]);
        if (tamper) sealed[sealed.length - 1] ^= 1;
        const approval = { id, payload: sealed.toString("base64") };
        expect((await f.request("devices/callback", approval, 0)).status).toBe(401);
        expect((await f.request("devices/callback", approval)).status).toBe(200);
        expect((await f.request("devices/callback", approval)).status).toBe(409);
        expect(await worker.exited).toBe(tamper ? 55 : 0);
        expect(await Bun.spawn([binary, "status"], { cwd: home, env, stdout: "ignore", stderr: "ignore" }).exited)
          .toBe(tamper ? 42 : 0);
        if (tamper) expect(await f.list()).toEqual([]);
        else expect((await f.enroll(code)).status).toBe(403);
      } finally {
        if (worker.exitCode === null) { worker.kill(); await worker.exited; }
      }
    }
    expect(await f.list()).toMatchObject([{ name: "Browser PC", defaultFolder: f.folder, fullEnabled: false }]);
    expect(await f.list(other)).toEqual([]);
    // Retain the first test profile for a stale-worker reconnect attempt.
    const stale = path.join(home, "before-disconnect");
    await fs.cp(env.XDG_CONFIG_HOME, stale, { recursive: true });
    const original = (await f.list())[0]!.id;
    const run = (action: string, input = "") => Bun.spawn([binary, action], { cwd: home, env, timeout: 10_000,
      stdin: input ? Buffer.from(input) : "ignore", stderr: "ignore", stdout: "pipe" });
    const input = [f.origin, await f.pair(), "Linux PC", f.folder, ""].join("\n");
    expect(await run("setup", input).exited).toBe(75);
    expect((await f.list()).map(d => d.id)).toEqual([original]);
    const disconnect = run("disconnect");
    expect(await disconnect.exited).toBe(0);
    expect(await new Response(disconnect.stdout).text()).toBe("");
    expect(await run("status").exited).toBe(42);
    expect(await f.list()).toEqual([]);
    expect(await run("setup", input).exited).toBe(0);
    const [replacement] = await f.list();
    expect(replacement?.id).toBeTruthy();
    expect(replacement!.id).not.toBe(original);
    const old = Bun.spawn([binary, "run"], { cwd: home, env: { ...env, XDG_CONFIG_HOME: stale },
      timeout: 8_000, stdout: "ignore", stderr: "ignore" });
    expect(await old.exited).toBe(42);
    expect((await f.list()).map(d => d.id)).toEqual([replacement!.id]);
    expect(await run("status").exited).toBe(0);
    expect(await run("disconnect").exited).toBe(0);
    expect(await f.list()).toEqual([]);
  }, 30_000);

it.runIf(!!binary)("pairs the Blood client, runs parallel chats with isolated folders and permissions, streams files and revokes access", async () => {
  if (!binary || !path.isAbsolute(binary)) throw new Error("KARILAA_TEST_CLIENT must be an absolute path.");
  const f = await fixture();
  const home = path.join(f.root, "desktop");
  const project = path.join(home, "My project");
  const windows = process.platform === "win32";
  const temporary = path.join(home, ".tmp");
  const codexHome = path.join(home, ".codex");
  const codex = process.env.KARILAA_TEST_CODEX;
  if (codex && !path.isAbsolute(codex)) throw new Error("KARILAA_TEST_CODEX must be an absolute path.");
  const platformEnv = windows ? {
    USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: temporary, TEMP: temporary,
    PATH: process.env.PATH, SystemDrive: process.env.SystemDrive, SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
    COMSPEC: process.env.COMSPEC, ProgramFiles: process.env.ProgramFiles, PATHEXT: process.env.PATHEXT,
  } : { PATH: "/usr/bin:/bin", SHELL: "/bin/bash" };
  const run = (args: string[], input = "") => Bun.spawn([binary, ...args], {
    cwd: home, env: {
      HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), TMPDIR: temporary, CODEX_HOME: codexHome,
      ...(codex ? { AI_KARILAA_CODEX: codex } : {}), ...platformEnv,
    },
    stdin: input ? Buffer.from(input) : "ignore", stdout: "ignore", stderr: "ignore",
    timeout: args[0] === "run" ? 85_000 : 5_000,
  });
  let client: ReturnType<typeof run> | undefined;
  try {
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(temporary);
    await fs.mkdir(codexHome, { mode: 0o700 });
    expect(await run(["status"]).exited).toBe(42);
    const code = await f.pair();
    const setup = run(["setup"], [f.origin, code, "Fixture PC", f.folder, ""].join("\n"));
    expect(await setup.exited).toBe(0);
    expect(await run(["status"]).exited).toBe(0);
    // Simulate the saved setup choice. Windows must actually enforce MXC during the turn.
    if (windows) await fs.writeFile(path.join(home, "AI Karilaa", "sandbox.txt"), "mxc");
    expect((await f.enroll(code)).status).toBe(403);
    client = run(["run"]);
    await vi.waitFor(async () => expect((await f.list())[0]?.online).toBe(true), { timeout: 5_000, interval: 75 });
    const registered = await f.list();
    expect(registered).toHaveLength(1);
    const [pc] = registered;
    expect(pc).toMatchObject({ verified: true, connectionId: expect.any(String), codexVersion: expect.stringMatching(/^\d+\./), name: "Fixture PC", online: true, autoEnabled: true, fullEnabled: false, defaultFolder: f.folder });
    const deviceId = pc!.id;
    expect(await f.list(other)).toEqual([]);
    expect((await f.request("threads", { device: { deviceId } }, other)).status).toBe(404);
    expect((await f.request(`devices/${deviceId}/full-access`, {})).status).toBe(409);
    expect((await f.request("threads", { device: { deviceId, mode: "full" } })).status).toBe(409);
    client.kill();
    await client.exited;
    client = run(["run", "--enable-full-access"]);
    await vi.waitFor(async () => expect((await f.list())[0]).toMatchObject({ online: true, autoEnabled: true, fullEnabled: true }),
      { timeout: 5000, interval: 75 });
    expect((await f.request("threads", { device: { deviceId, mode: "full" } })).status).toBe(403);
    f.hub.connection(owner, { deviceId, mode: "full" }).autoEnabled = false;
    const review = await f.request(`devices/${deviceId}/full-access`, {});
    expect(review.status).toBe(200);
    const { confirmation } = await review.json() as { confirmation: string };
    const full = { device: { deviceId, mode: "full", folder: project, confirmation } };
    if (pc!.platform !== "linux") expect((await f.request("threads", full)).status).toBe(409);
    const ready = pc!.platform === "linux" ? undefined : Bun.sleep(5_100);

    const create = async (input: object) => {
      const response = await f.request("threads", input);
      expect(response.status).toBe(201);
      return await response.json() as ChatThread;
    };
    const auto = await create({ device: { deviceId } });
    const folder = auto.device!.folder;
    expect(path.dirname(folder)).toBe(f.folder);
    expect((await fs.stat(folder)).isDirectory()).toBe(true);
    expect(auto.device).toMatchObject({ deviceId, mode: "auto" });
    const custom = await create({ device: { deviceId, folder: project } });
    expect(custom.device).toMatchObject({ deviceId, mode: "auto", folder: project });
    const list = await f.request("threads");
    const { items } = await list.json() as { items: ChatThread[] };
    expect(items.find(item => item.id === custom.id)?.device).toEqual(custom.device);
    expect(items.find(item => item.id === auto.id)?.device).toEqual(auto.device);
    expect((await f.request("threads", { device: { deviceId, folder: "../elsewhere" } })).status).toBe(400);
    const scope = { userId: owner, threadId: custom.id, virtualPath: "/inputs/large.bin" };
    const bytes = randomBytes(2 * 1024 * 1024 + 31);
    await f.runtime.writeWorkspaceFile({ ...scope, bytes: Buffer.from("replace me") });
    await f.runtime.writeWorkspaceFile({ ...scope, bytes });
    expect((await fs.readFile(path.join(project, "inputs/large.bin"))).equals(bytes)).toBe(true);
    expect(await f.runtime.computerFileSize({ ...scope, maxBytes: bytes.length })).toBe(bytes.length);
    await expect(f.runtime.readWorkspaceFile({ ...scope, maxBytes: bytes.length })).rejects.toThrow("only available on the computer");
    await expect(f.runtime.computerFileSize({ ...scope, maxBytes: bytes.length - 1 })).rejects.toThrow("size limit");
    await expect(f.runtime.readWorkspaceFile({ ...scope, userId: other, maxBytes: bytes.length })).rejects.toThrow("owner");
    await fs.symlink(folder, path.join(project, "elsewhere"), windows ? "junction" : "dir");
    await expect(f.runtime.writeWorkspaceFile({ ...scope, virtualPath: "/elsewhere/out.bin", bytes })).rejects.toThrow();
    await expect(fs.stat(path.join(folder, "out.bin"))).rejects.toMatchObject({ code: "ENOENT" });
    // Rejected uploads trigger a one-way cancellation. The same socket must
    // remain usable immediately, even when the client has no open upload.
    const followup = { ...scope, virtualPath: "/inputs/after-cancel.txt" };
    await f.runtime.writeWorkspaceFile({ ...followup, bytes: Buffer.from("still online") });
    expect(await f.runtime.computerFileSize({ ...followup, maxBytes: 32 })).toBe("still online".length);
    // Exercise the browser crypto with the real Blood client, crossing two
    // packet boundaries. No server-side file storage or plaintext download.
    const transfers = `threads/${custom.id}/device-files`;
    const messages = `threads/${custom.id}/messages`;
    const file = new File([bytes], "browser.bin", { type: "application/octet-stream" });
    const multipart = new FormData();
    multipart.append("files", file);
    expect((await f.relay(messages, { method: "POST", body: multipart })).status).toBe(400);
    const init = await f.request(transfers, { name: file.name, type: file.type, size: file.size });
    expect(init.status).toBe(200);
    const ticket = await init.json() as { key: string; session: string };
    const session = await uploadComputerFile(file, ticket, async options => {
      const sealed = Buffer.from(await (options.body as Blob).arrayBuffer());
      expect(sealed.indexOf(bytes.subarray(0, 32))).toBe(-1);
      return f.relay(transfers, options);
    });
    const staged = path.join(project, ".karilaa-files", custom.id);
    expect(await fs.readdir(staged)).toEqual([".karilaa-" + session + ".part"]);
    const payload = { text: "", requestId: crypto.randomUUID(), deviceUploads: [session] };
    expect((await f.request(`threads/${auto.id}/messages`, payload)).status).toBe(409);
    // A directory at the second destination makes the desktop's final rename
    // fail. Retry the same request, reusing the confirmed first file only.
    const secondFile = new File(["second"], "second.txt", { type: "text/plain" });
    const startFile = async (input: File, resume?: string) => {
      const response = await f.request(transfers, { name: input.name, type: input.type, size: input.size, resume });
      expect(response.status).toBe(200);
      return await response.json() as { key: string; session: string; ready?: boolean };
    };
    const extra = await startFile(secondFile);
    const sendChunk = (options: RequestInit) => f.relay(transfers, options);
    await uploadComputerFile(secondFile, extra, sendChunk);
    await fs.mkdir(path.join(project, uploadPath(custom.id, extra.session, secondFile.name)));
    payload.deviceUploads.push(extra.session);
    expect((await f.request(messages, payload)).status).toBe(409);
    expect(await startFile(file, session)).toEqual({ session, ready: true });
    const replacement = await startFile(secondFile, extra.session);
    expect(replacement.session).not.toBe(extra.session);
    payload.deviceUploads[1] = await uploadComputerFile(secondFile, replacement, sendChunk);
    const accepted = await f.request(messages, payload);
    expect(accepted.status).toBe(202);
    const { messageId } = await accepted.json() as { messageId: number };
    const attached = await f.repos.files.listForMessage(messageId);
    expect(attached).toHaveLength(2);
    const stored = attached.find(item => item.name === file.name);
    expect(stored).toMatchObject({ name: file.name, size: bytes.length, content_sha256: null, content_md: null });
    const sources = await f.repos.files.listSources(stored!.id);
    expect(sources.map(s => s.transport)).toEqual(["device"]);
    const target = path.join(project, JSON.parse(sources[0]!.locator_json).path);
    expect((await fs.readFile(target)).equals(bytes)).toBe(true);
    const fileUrl = `threads/${custom.id}/files/${stored!.id}`;
    expect((await f.request(fileUrl, undefined, other)).status).toBe(404);
    const manifest = await f.request(fileUrl);
    expect(manifest.headers.get("Cache-Control")).toContain("no-store");
    expect(manifest.headers.get("X-Karilaa-Computer")).toBe("1");
    const preview = await previewComputerFile(manifest, async options => {
      const response = await f.relay(fileUrl, options);
      expect(response.ok).toBe(true);
      expect(Buffer.from(await response.clone().arrayBuffer()).indexOf(bytes.subarray(0, 32))).toBe(-1);
      return response;
    });
    expect(Buffer.from(await preview.arrayBuffer()).equals(bytes)).toBe(true);
    await fs.rename(target, target + ".moved");
    expect((await f.request(fileUrl)).status).toBe(404);
    await fs.rename(target + ".moved", target);
    await expect(fs.stat(path.join(f.root, "server-files", stored!.id))).rejects.toMatchObject({ code: "ENOENT" });
    // Keep this integration test compatible with the last published desktop.
    // A snapshot-capable client must return the exact frame after replacement.
    const device = custom.device!;
    const imagePath = path.join(project, "screen.png");
    await fs.writeFile(imagePath, TEST_PNG);
    const snapshot = crypto.randomUUID();
    const capable = f.hub.connection(owner, device).verifiedToolImageSnapshots;
    const capture = { ...scope, virtualPath: "screen.png", snapshot, maxBytes: TEST_PNG.length };
    if (capable) {
      await expect(f.runtime.snapshotComputerImage({ ...capture, snapshotSha256: "f".repeat(64) })).rejects.toThrow();
    }
    const size = await f.runtime.snapshotComputerImage({ ...capture, snapshotSha256: createHash("sha256").update(TEST_PNG).digest("hex") });
    expect(size).toBe(capable ? TEST_PNG.length : undefined);
    if (capable) await fs.writeFile(imagePath, "overwritten");
    const collector = new ToolActivityCollector();
    collector.onEvent({ type: "tool_execution_end", toolName: "view_image", toolCallId: "image", args: { path: imagePath },
      result: { details: { status: "completed" } }, isError: false, computerSnapshot: capable ? snapshot : undefined, computerSnapshotVerified: capable });
    const content = { toolActivity: collector.snapshot()! };
    const reply = await f.repos.messages.insert({ threadId: custom.id, role: "assistant", textPlain: "Viewed", content });
    const id = withComputerImages(content, device, reply.id).toolActivity.calls[0]!.imageIds![0]!;
    expect(id).toMatch(capable ? /^pc-verified-/ : /^pc-file-/);
    const route = `threads/${custom.id}/tool-images/${id}/thumbnail`;
    expect((await f.request(route, undefined, other)).status).toBe(404);
    const picture = await previewComputerFile(await f.request(route), options => f.relay(route, options));
    expect(picture.headers.get("Content-Type")).toBe("image/png");
    expect(Buffer.from(await picture.arrayBuffer())).toEqual(TEST_PNG);
    const connection = (await f.list())[0]!.connectionId;
    const [saved] = await nativeTurns(f.runtime, [{ thread: custom, cmd: windows
      ? "Set-Content -NoNewline -Path proof.txt -Value inside; Set-Content -NoNewline -Path ../outside.txt -Value blocked"
      : "printf inside > proof.txt; printf blocked > ../outside.txt" }]);
    expect(await fs.readFile(path.join(project, "proof.txt"), "utf8")).toBe("inside");
    await expect(fs.stat(path.join(home, "outside.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    const [, second] = await nativeTurns(f.runtime, [
      { thread: custom, resume: saved, cmd: windows
        ? "Add-Content -NoNewline -Path proof.txt -Value resumed" : "printf resumed >> proof.txt" },
      { thread: auto, cmd: windows
        ? "Set-Content -NoNewline -Path proof.txt -Value separate" : "printf separate > proof.txt" },
    ]);
    expect(await fs.readFile(path.join(project, "proof.txt"), "utf8")).toBe("insideresumed");
    expect(await fs.readFile(path.join(folder, "proof.txt"), "utf8")).toBe("separate");
    await ready;
    const unrestricted = await create(full);
    expect(unrestricted.device).toMatchObject({ deviceId, mode: "full", folder: project });
    expect((await f.request("threads", full)).status).toBe(403);
    await nativeTurns(f.runtime, [
      { thread: auto, resume: second, cmd: windows
        ? "Add-Content -NoNewline -Path proof.txt -Value again; Set-Content -Path ../forbidden.txt -Value blocked"
        : "printf again >> proof.txt; printf blocked > ../forbidden.txt" },
      { thread: unrestricted, cmd: windows
        ? "Set-Content -NoNewline -Path ../outside.txt -Value allowed" : "printf allowed > ../outside.txt" },
    ]);
    expect(await fs.readFile(path.join(folder, "proof.txt"), "utf8")).toBe("separateagain");
    await expect(fs.stat(path.join(f.folder, "forbidden.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(home, "outside.txt"), "utf8")).toBe("allowed");
    expect((await f.list())[0]!.connectionId).toBe(connection);

    // Both final frames reach the PC before the database fails. A fresh
    // relay has no in-memory tickets and must reconcile from metadata alone.
    const abandoned = await uploadComputerFile(secondFile, await startFile(secondFile), sendChunk);
    const changed = await uploadComputerFile(secondFile, await startFile(secondFile), sendChunk);
    vi.spyOn(f.repos.messages, "insert").mockRejectedValueOnce(new WebNotFound());
    expect((await f.request(messages, { text: "", requestId: crypto.randomUUID(),
      deviceUploads: [abandoned, changed] })).status).toBe(404);
    const rejected = path.join(project, uploadPath(custom.id, abandoned, secondFile.name));
    const edited = path.join(project, uploadPath(custom.id, changed, secondFile.name));
    expect(await fs.readFile(rejected, "utf8")).toBe("second");
    // A same-length edit with a restored mtime must still survive.
    const initialTimes = await fs.stat(edited);
    await fs.writeFile(edited, "SECOND");
    await fs.utimes(edited, initialTimes.atime, initialTimes.mtime);
    const recovery = new ComputerFiles({ config: f.config, repository: f.repository, devices: f.hub });
    const later = Date.now() + 610_000;
    const signal = AbortSignal.timeout(20_000);
    const due = () => f.repository.abandonedComputerUploads(later, "");
    expect((await due()).map(row => row.remote_key).sort()).toEqual([abandoned, changed, extra.session].sort());
    client.kill();
    await client.exited;
    await vi.waitFor(async () => expect((await f.list())[0]?.online).toBe(false));
    await recovery.recover(f.access, signal, later);
    expect(await due()).toHaveLength(3);
    client = run(["run"]);
    await vi.waitFor(async () => expect((await f.list())[0]).toMatchObject({ online: true, fullEnabled: false, autoEnabled: true }),
      { timeout: 5000, interval: 75 });
    await recovery.recover(f.access, signal);
    expect(await fs.readFile(rejected, "utf8")).toBe("second");
    await recovery.recover(f.access, signal, later);
    const blocked = path.join(project, uploadPath(custom.id, extra.session, secondFile.name));
    expect((await fs.stat(blocked)).isDirectory()).toBe(true);
    if (f.hub.connection(owner, { deviceId, mode: "auto" }).uploadRevisions) {
      await expect(fs.stat(rejected)).rejects.toMatchObject({ code: "ENOENT" });
      // Windows can deny opening a directory as a regular file. Keep the
      // uncertain record until the obstruction is gone and absence confirmed.
      const unresolved = await due();
      if (unresolved.length) {
        expect(unresolved.map(row => row.remote_key)).toEqual([extra.session]);
        await fs.rmdir(blocked);
        await recovery.recover(f.access, signal, later);
      }
      expect(await due()).toEqual([]);
    } else {
      expect(await due()).toHaveLength(3);
      expect(await fs.readFile(rejected, "utf8")).toBe("second");
    }
    expect(await fs.readFile(edited, "utf8")).toBe("SECOND");
    expect((await fs.readFile(target)).equals(bytes)).toBe(true);
    await expect(f.runtime.withCodex({ userId: owner, threadId: unrestricted.id }, async () => {}))
      .rejects.toThrow("Enable Full access");
    expect(f.modal.readWorkspaceFile).not.toHaveBeenCalled();
    expect(f.modal.writeWorkspaceFile).not.toHaveBeenCalled();
    expect((await f.request(`devices/${deviceId}/revoke`, {})).status).toBe(200);
    expect(await raceWithAbort(client.exited, AbortSignal.timeout(5_000))).toBe(42);
    expect(await run(["status"]).exited).toBe(42);
    expect(await f.list()).toEqual([]);
    await expect(f.runtime.computerFileSize({ ...scope, maxBytes: bytes.length })).rejects.toThrow("offline");
    const offline = await f.request(fileUrl);
    expect(offline.status).toBe(409);
    expect(await offline.text()).toContain("Start the AI KaRiLaA client on your computer");
  } finally {
    if (client && client.exitCode === null) { client.kill(); await client.exited; }
  }
}, 90_000);

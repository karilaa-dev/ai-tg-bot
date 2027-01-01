import { afterEach, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { SandboxStartupError } from "../../src/application/errors.js";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { sha256Hex } from "../../src/files/hash.js";
import { SandboxConsentRequired } from "../../src/files/source.js";
import { createLogger } from "../../src/logger.js";
import { MAX_LIFETIME_MS, type Machine, type RemoteResult, RUNNER, TemporaryAcquisitionError } from "../../src/modal/client.js";
import { ModalWorkspace } from "../../src/modal/workspace.js";
import { ModalRuntime } from "../../src/modal/runtime.js";
import { ThreadBridge } from "../../src/codex/threadBridge.js";
import { InferenceUsageCollector } from "../../src/codex/usage.js";
import { testTools } from "../helpers/codexTools.js";
import { TEST_PNG } from "../helpers/codexMedia.js";
import { createCommandRuntime } from "../../src/sandbox/runtime.js";
import { SANDBOX_FILE_SOURCES, SANDBOX_TELEGRAM_FILES, SANDBOX_WORKSPACE } from "../../src/sandbox/paths.js";
import { deferred } from "../helpers/async.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const ok = (stdout = ""): RemoteResult => ({ stdout: Buffer.from(stdout), stderr: "", exitCode: 0 });
const output = ok(JSON.stringify({ stdout: Buffer.from("result").toString("base64"), stderr: "", exitCode: 0, timedOut: false }));

async function setup() {
  const config = loadTestConfig({ MODAL_IMAGE_ID: "im-first" });
  const db = createDatabase(config);
  cleanup.push(() => db.destroy());
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 1234, firstName: "Test", lang: "ru" });
  const thread = await repos.threads.activeForUserTopic(user.tg_id, null);
  const second = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Other" });
  const machines: Machine[] = [];
  const run = vi.fn(async (argv: string[]) => argv[RUNNER.length] === "command" ? output : ok());
  const connect = vi.fn(async (_user: number, allow: boolean) => {
    if (!allow) throw new SandboxConsentRequired();
    const machine = {
      id: `sb-${machines.length}`, startedAt: Date.now(), run,
      running: vi.fn(async () => true), stop: vi.fn(async () => {}), detach: vi.fn(),
    };
    machines.push(machine);
    return { machine, created: true };
  });
  const runtime = new ModalRuntime({ config, repos, provider: { connect, close: vi.fn() } });
  cleanup.push(() => runtime.dispose());
  const request = {
    userId: user.tg_id, threadId: thread.id, args: ["-c", "echo result"], command: "bash", env: {},
    stdin: "", workingDir: SANDBOX_WORKSPACE, timeoutMs: 1000, maxOutputChars: 100,
  };
  return { runtime, db, repos, config, request, user, thread, second, run, connect, machines };
}

it("creates only Modal storage and opens the runtime without acquiring compute", async () => {
  const { db, repos, config } = await setup();
  expect(await db.db.query(sql`select name from sqlite_schema where name = 'thread_sandboxes'`)).toEqual([]);
  const runtime = await createCommandRuntime({ config, repos });
  cleanup.push(() => runtime.dispose());
  expect(runtime).toBeInstanceOf(ModalRuntime);
  expect(await db.db.query(sql`select * from modal_user_volumes`)).toEqual([]);
});

it("checks deployment, app, ownership and volume bindings before opening a workspace", async () => {
  const { repos, config, db, request } = await savedWorkspace();
  const { SANDBOX_DEPLOYMENT_ID: deployment, MODAL_APP_NAME: app } = config;
  await repos.modalWorkspaces.assertReady(deployment, app);
  await expect(repos.modalWorkspaces.assertReady("other", app)).rejects.toThrow("SANDBOX_DEPLOYMENT_ID");
  await expect(repos.modalWorkspaces.assertReady(deployment, "other")).rejects.toThrow("MODAL_APP_NAME");
  await db.db.execute(sql`update modal_user_volumes set volume_id = null where user_id = ${request.userId}`);
  await expect(createCommandRuntime({ config, repos })).rejects.toThrow("volume binding");
});

it("opens previously transferred workspaces only when the original binding is verified", async () => {
  const { db, config, repos, request } = await savedWorkspace();
  const deployment = config.SANDBOX_DEPLOYMENT_ID;
  const ready = () => repos.modalWorkspaces.assertReady(deployment, config.MODAL_APP_NAME);
  await db.db.execute(sql`create table thread_sandboxes(deployment_id text, user_id integer, thread_id text, sandbox_id text)`);
  await db.db.execute(sql`insert into thread_sandboxes values (${deployment}, ${request.userId}, ${request.threadId}, 'original')`);
  await expect(ready()).rejects.toThrow("Incomplete Modal workspace transfer");
  await db.db.execute(sql`alter table modal_workspaces add column source_sandbox_id text`);
  await db.db.execute(sql`alter table modal_workspaces add column manifest_sha256 text`);
  await db.db.execute(sql`update modal_workspaces set source_sandbox_id = 'original', manifest_sha256 = 'verified'`);
  await ready();
  await db.db.execute(sql`update thread_sandboxes set sandbox_id = 'different'`);
  await expect(ready()).rejects.toThrow("Incomplete Modal workspace transfer");
  await db.db.execute(sql`update thread_sandboxes set sandbox_id = 'original'`);
  await db.db.execute(sql`update modal_workspaces set verified_at = null`);
  await expect(ready()).rejects.toThrow("Incomplete Modal workspace transfer");
});

it("stages a private read-only tool input without attaching it and revokes it when the turn ends", async () => {
  const { runtime, config, db, repos, user, thread, second, run } = await setup();
  const original = SANDBOX_WORKSPACE + "/converted clip.mp4";
  run.mockImplementation(async argv => argv[RUNNER.length] === "read-workspace"
    ? { ...ok("video bytes"), stderr: JSON.stringify(original) } : ok());
  const makeBridge = async (chat: typeof thread) => {
    const bridge = new ThreadBridge({ config, db, repos, user, thread: chat, logger: createLogger(config), commandRuntime: runtime });
    await bridge.beginTurn({ api: {} as never, chatId: 1, resolveFile: async () => { throw new Error("unexpected"); } });
    return bridge;
  };
  const bridge = await makeBridge(thread);
  const other = await makeBridge(second);
  const stage = testTools(bridge).find(t => t.name === "materialize_chat_files")!;
  const result = await stage.execute("copy", { workspace_path: original });
  const { path } = result.details as { path: string };
  expect(path).toMatch(/^\/home\/user\/telegram-files\/\.tool-[a-f0-9-]+\.mp4$/);
  expect(bridge.attachments).toHaveLength(0);
  expect(bridge.canUseReadOnlyPath(original)).toBe(false);
  expect(bridge.canUseReadOnlyPath(path)).toBe(true);
  expect(bridge.canUseReadOnlyPath(path + "/../something")).toBe(false);
  expect(other.canUseReadOnlyPath(path)).toBe(false);
  expect(run.mock.calls.some(([argv]) => argv.includes("chmod") && argv.includes("0444") && argv.at(-1) === path)).toBe(true);
  await bridge.endTurn();
  expect(bridge.canUseReadOnlyPath(path)).toBe(false);
  expect(run.mock.calls.some(([argv]) => argv.includes("rm") && argv.at(-1) === path)).toBe(true);
  await other.endTurn();
});

it("does not request server-side previews for paths on a paired computer", async () => {
  const { runtime, config, db, repos, user } = await setup();
  const device = { deviceId: crypto.randomUUID(), folder: SANDBOX_WORKSPACE, platform: "linux", name: "PC", mode: "auto" } as const;
  const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Computer", origin: "web", device });
  const read = vi.spyOn(runtime, "readWorkspaceFile");
  const bridge = new ThreadBridge({ config, db, repos, user, thread, device, logger: createLogger(config), commandRuntime: runtime });
  await bridge.beginTurn({ api: {} as never, chatId: 1, resolveFile: async () => { throw new Error("unexpected"); } });
  const signal = new AbortController().signal;
  for (const path of ["plot.png", device.folder + "/plot.png"]) {
    expect(await bridge.toolImages!.fromPath(path, signal)).toEqual([]);
  }
  expect(read).not.toHaveBeenCalled();
  await bridge.endTurn();
});

it("stops waiting for a staged preview when the turn is cancelled and bounds the remote read", async () => {
  const { runtime, user, thread, run } = await setup();
  const original = SANDBOX_WORKSPACE + "/plot.png";
  const started = deferred<void>();
  const pending = deferred<RemoteResult>();
  run.mockImplementation(async argv => {
    if (argv[RUNNER.length] === "read-workspace") return { ...ok(), stdout: TEST_PNG, stderr: JSON.stringify(original) };
    if (argv.includes("head")) {
      started.resolve();
      return pending.promise;
    }
    return ok();
  });
  const copy = await runtime.stageWorkspaceFile({ userId: user.tg_id, threadId: thread.id, virtualPath: original, maxBytes: TEST_PNG.length });
  const controller = new AbortController();
  const preview = copy.read(TEST_PNG.length, controller.signal);
  await started.promise;
  controller.abort();
  try {
    await expect(preview).rejects.toMatchObject({ name: "AbortError" });
    expect(run).toHaveBeenCalledWith(expect.arrayContaining(["head", copy.path]), 5_000, undefined);
  } finally {
    pending.resolve({ ...ok(), stdout: TEST_PNG });
    await copy.dispose();
  }
});

it("previews the exact temporary image copy only while it belongs to this turn", async () => {
  const { runtime, config, db, repos, user, thread, run } = await setup();
  const original = SANDBOX_WORKSPACE + "/plot.png";
  let source = TEST_PNG;
  let staged = TEST_PNG;
  run.mockImplementation(async argv => {
    if (argv[RUNNER.length] === "read-workspace") return { ...ok(), stdout: source, stderr: JSON.stringify(original) };
    if (argv.includes("head")) return { ...ok(), stdout: staged };
    return ok();
  });
  const bridge = new ThreadBridge({ config, db, repos, user, thread, logger: createLogger(config), commandRuntime: runtime });
  await bridge.beginTurn({ api: {} as never, chatId: 1, resolveFile: async () => { throw new Error("unexpected"); } });
  const signal = new AbortController().signal;
  const copy = await bridge.buildInput().stageWorkspaceFile!(original, signal);
  source = Buffer.alloc(0); // The workspace original can disappear after staging.
  const previews = bridge.toolImages!;
  expect(await previews.fromPath(copy + ".png", signal)).toEqual([]);
  const [id] = await previews.fromPath(copy, signal);
  expect(id).toBeDefined();
  expect(run.mock.calls.filter(([argv]) => argv.includes("head")).map(([argv]) => argv.at(-1))).toEqual([copy]);
  expect(bridge.attachments).toHaveLength(0);
  staged = Buffer.from(TEST_PNG);
  staged[staged.length - 1] ^= 1;
  expect(await previews.fromPath(copy, signal)).toEqual([]);
  await bridge.releaseCommandActivity();
  staged = TEST_PNG;
  expect(await previews.fromPath(copy, signal)).toEqual([]);
  expect(repos.messages.liveToolImages.size).toBe(1);
  await bridge.endTurn();
  expect(repos.messages.liveToolImages.size).toBe(0);
});

it("makes files visible to connectors by chat scope, independent of the stored file type", async () => {
  const { runtime, config, db, repos, user, thread } = await setup();
  const bridge = new ThreadBridge({ config, db, repos, user, thread, logger: createLogger(config), commandRuntime: runtime });
  const first = await repos.messages.insert({ threadId: thread.id, role: "user", content: {}, textPlain: "Start" });
  const next = await repos.messages.insert({ threadId: thread.id, role: "assistant", content: {}, textPlain: "Result" });
  const file = await repos.files.insertFile({ userId: user.tg_id, threadId: thread.id, messageId: next.id,
    name: "output.bin", type: "other", size: 3, contentMd: "abc", isInline: true });
  const path = SANDBOX_TELEGRAM_FILES + "/" + file.id + "--output.bin";
  await bridge.beginTurn({ api: {} as never, chatId: 1, userMessageId: first.id, resolveFile: async () => { throw new Error("unexpected"); } });
  expect(bridge.canUseReadOnlyPath(path)).toBe(false);
  await bridge.applySteering(next.id, "telegram");
  expect(bridge.canUseReadOnlyPath(path)).toBe(true);
  expect(bridge.canUseReadOnlyPath(path.replace("output.bin", "wrong.mp4"))).toBe(false);
  await bridge.endTurn();
  expect(bridge.canUseReadOnlyPath(path)).toBe(false);
});

it("prepares host-side delivery without starting a second sandbox operation", async () => {
  const { runtime, connect, config, db, repos, user, thread, request } = await setup();
  const hold = vi.spyOn(runtime, "acquireActivityLease");
  const bridge = new ThreadBridge({
    config, db, repos, user, thread, logger: createLogger(config), commandRuntime: runtime,
  });
  await bridge.beginTurn({ api: {} as never, chatId: 1, resolveFile: async () => { throw new Error("unexpected"); } });
  const tools = testTools(bridge);
  const final = tools.find(t => t.name === "prepare_response")!;
  expect(await final.execute("text", { text: "Привет" }, undefined)).toMatchObject({ details: { completed: true } });
  await bridge.endTurn();
  expect(hold).not.toHaveBeenCalled();
  await runtime.materializeFiles({ ...request, files: [] });
  expect(connect).not.toHaveBeenCalled();
  expect(await repos.modalWorkspaces.getVolume(config.SANDBOX_DEPLOYMENT_ID, user.tg_id)).toBeUndefined();
});

it("tracks only active VM work per turn and attributes a shared start once", async () => {
  const { request, second, runtime, run } = await setup();
  const firstTurn = new InferenceUsageCollector(), secondTurn = new InferenceUsageCollector();
  vi.useFakeTimers({ toFake: ["performance"] });
  run.mockImplementation(async argv => {
    if (argv[3] !== "command") return ok();
    vi.advanceTimersByTime(1200);
    return output;
  });
  await firstTurn.run(async () => {
    await runtime.execute(request);
    vi.advanceTimersByTime(60_000);
    await runtime.execute(request);
  });
  await secondTurn.run(() => runtime.execute({ ...request, threadId: second.id }));
  expect(firstTurn.usage().vm).toEqual({ starts: 1, operations: 2, activeMs: 2400 });
  expect(secondTurn.usage().vm).toEqual({ starts: 0, operations: 1, activeMs: 1200 });
});

it("counts file work nested inside the App Server once in the turn's active time", async () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const usage = new InferenceUsageCollector();
  await usage.run(async () => {
    const server = usage.beginVmOperation(true)!;
    vi.advanceTimersByTime(700);
    const preview = usage.beginVmOperation(false)!;
    vi.advanceTimersByTime(300);
    preview();
    vi.advanceTimersByTime(200);
    server();
  });
  expect(usage.usage().vm).toEqual({ starts: 1, operations: 2, activeMs: 1200 });
});

it("shares one VM across simultaneous chats but serializes work in a single chat", async () => {
  const { request, second, run, runtime, connect, machines } = await setup();
  const entered = deferred<void>();
  const unblock = deferred<void>();
  let calls = 0;
  run.mockImplementation(async argv => {
    if (argv[3] !== "command") return ok();
    calls++;
    if (calls === 1) { entered.resolve(); await unblock.promise; }
    return output;
  });
  const first = runtime.execute(request);
  await entered.promise;
  const queued = runtime.execute(request);
  try {
    expect(await runtime.execute({ ...request, threadId: second.id })).toMatchObject({ stdout: "result" });
    expect(calls).toBe(2);
    expect(connect).toHaveBeenCalledOnce();
  } finally { unblock.resolve(); }
  await Promise.all([first, queued]);
  const commands = run.mock.calls.map(([argv]) => argv).filter(argv => argv[3] === "command");
  expect(commands.map(c => c[4])).toEqual([request.threadId, second.id, request.threadId]);
  expect(commands[0]![5]).not.toBe(commands[1]![5]);
  expect(commands[0]![5]).toBe(commands[2]![5]);
  const unused = runtime.acquireActivityLease(request.userId, request.threadId);
  run.mockClear();
  await unused.release();
  expect(run).not.toHaveBeenCalled();
  machines[0]!.startedAt = Date.now() - MAX_LIFETIME_MS + 100;
  await runtime.execute(request);
  expect(machines[0]!.stop).toHaveBeenCalledOnce();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(run.mock.calls.some(([args]) => args[3] === "initialize")).toBe(false);
});

it("keeps separate user volumes and refuses the wrong owner before VM creation", async () => {
  const { runtime, request, repos, config, connect } = await setup();
  const other = await repos.users.ensure({ tgId: 987, firstName: "Another", lang: "en" });
  await expect(runtime.execute({ ...request, userId: other.tg_id })).rejects.toThrow("does not belong");
  expect(connect).not.toHaveBeenCalled();
  const thread = await repos.threads.activeForUserTopic(other.tg_id, null);
  await Promise.all([runtime.execute(request), runtime.execute({ ...request, threadId: thread.id, userId: other.tg_id })]);
  expect(connect).toHaveBeenCalledTimes(2);
  const deploymentId = config.SANDBOX_DEPLOYMENT_ID;
  expect((await repos.modalWorkspaces.getVolume(deploymentId, other.tg_id))!.volume_name)
    .not.toBe((await repos.modalWorkspaces.getVolume(deploymentId, request.userId))!.volume_name);
});

function expiredSandbox() {
  const path = "/modal.task_command_router.TaskCommandRouter/TaskExecStart";
  const details = "Modal Sandbox with container ID ta-test not found. This means this Sandbox has already shut down.";
  return Object.assign(new Error(`${path} NOT_FOUND: ${details}`), { name: "ClientError", path, code: 5, details });
}

function mockCodexLaunch() {
  const rpc = { initialize: vi.fn(async () => {}), request: vi.fn(async () => ({ exitCode: 0 })), close: vi.fn(async () => {}) };
  const launch = vi.spyOn(ModalWorkspace.prototype, "codex").mockResolvedValue(rpc as never);
  cleanup.push(async () => { launch.mockRestore(); });
  return { launch, rpc };
}

it("reports a disconnect during initialization as a workspace startup failure without replay", async () => {
  const { runtime, request } = await setup();
  const { launch, rpc } = mockCodexLaunch();
  const error = new Error("Codex app-server closed the connection.");
  rpc.initialize.mockRejectedValueOnce(error);
  const operation = vi.fn();
  const result = runtime.withCodex({ ...request, retryStartup: true }, operation);
  await expect(result).rejects.toBeInstanceOf(SandboxStartupError);
  await expect(result).rejects.toMatchObject({ cause: error });
  expect(rpc.request).not.toHaveBeenCalled();
  expect(operation).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledOnce();
  expect(rpc.close).toHaveBeenCalledOnce();
});

it("refuses a Codex session without a private process view before login", async () => {
  const { runtime, request } = await setup();
  const { rpc } = mockCodexLaunch();
  rpc.request.mockResolvedValueOnce({ exitCode: 1 });
  const operation = vi.fn();
  await expect(runtime.withCodex(request, operation)).rejects.toThrow("private process isolation");
  expect(rpc.request).toHaveBeenCalledWith("command/exec", {
    cwd: SANDBOX_WORKSPACE, permissionProfile: "chat",
    command: ["/bin/sh", "-c", expect.stringContaining("/proc/2/comm")],
  }, undefined);
  expect(operation).not.toHaveBeenCalled();
  expect(rpc.close).toHaveBeenCalledOnce();
});

it("reconnects once when an idle VM disappears between poll and Codex launch", async () => {
  const { runtime, request, connect, machines, run } = await setup();
  await runtime.execute(request);
  run.mockClear();
  const { launch, rpc } = mockCodexLaunch();
  launch.mockRejectedValueOnce(expiredSandbox());
  const operation = vi.fn(async () => "answer");
  await expect(runtime.withCodex(request, operation)).resolves.toBe("answer");
  expect(machines[0].running).toHaveBeenCalledOnce();
  expect(machines[0].detach).toHaveBeenCalledOnce();
  expect(machines[0].stop).not.toHaveBeenCalled();
  expect(connect).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenCalledTimes(2);
  const [expired, replacement] = launch.mock.contexts as ModalWorkspace[];
  expect(replacement.id).toBe(expired.id);
  expect(replacement.machine).toBe(machines[1]);
  expect(rpc.initialize).toHaveBeenCalledOnce();
  expect(operation).toHaveBeenCalledOnce();
  expect(rpc.close).toHaveBeenCalledOnce();
  expect(run.mock.calls.map(([args]) => args)).toEqual([["sync", "/workspace"]]);
});

it("keeps a queued request through repeated expiry and a temporary reconnect failure", async () => {
  const { runtime, request, connect, machines, run } = await setup();
  await runtime.execute(request);
  run.mockClear();
  const { launch, rpc } = mockCodexLaunch();
  launch.mockRejectedValueOnce(expiredSandbox()).mockRejectedValueOnce(expiredSandbox());
  connect.mockRejectedValueOnce(new TemporaryAcquisitionError("unavailable"));
  const operation = vi.fn(async () => "original answer");
  await expect(runtime.withCodex({ ...request, retryStartup: true }, operation)).resolves.toBe("original answer");
  expect(connect).toHaveBeenCalledTimes(4);
  expect(launch).toHaveBeenCalledTimes(3);
  expect(machines[0].detach).toHaveBeenCalledOnce();
  expect(machines[1].detach).toHaveBeenCalledOnce();
  expect(rpc.initialize).toHaveBeenCalledOnce();
  expect(operation).toHaveBeenCalledOnce();
  expect(rpc.close).toHaveBeenCalledOnce();
  expect(run.mock.calls.map(([args]) => args)).toEqual([["sync", "/workspace"]]);
});

it("stops retrying promptly when the user cancels during backoff", async () => {
  const { runtime, request, connect } = await setup();
  const { launch } = mockCodexLaunch();
  launch.mockRejectedValue(expiredSandbox());
  const controller = new AbortController();
  const operation = vi.fn();
  const pending = runtime.withCodex({ ...request, retryStartup: true, signal: controller.signal }, operation);
  await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(2));
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(connect).toHaveBeenCalledTimes(2);
  expect(operation).not.toHaveBeenCalled();
});

it("does not retry a permanent volume binding failure after expiry", async () => {
  const { runtime, request, connect } = await setup();
  await runtime.execute(request);
  const { launch } = mockCodexLaunch();
  launch.mockRejectedValueOnce(expiredSandbox());
  connect.mockRejectedValueOnce(new Error("Unexpected Modal volume ID."));
  const operation = vi.fn();
  await expect(runtime.withCodex({ ...request, retryStartup: true }, operation)).rejects.toThrow(SandboxStartupError);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(operation).not.toHaveBeenCalled();
});

it("bounds expired sandbox recovery for background work", async () => {
  const { runtime, request, connect } = await setup();
  const { launch } = mockCodexLaunch();
  launch.mockRejectedValue(expiredSandbox());
  const operation = vi.fn();
  await expect(runtime.withCodex(request, operation)).rejects.toThrow(SandboxStartupError);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenCalledTimes(2);
  expect(operation).not.toHaveBeenCalled();
});

it("recovers an expired VM before initializing a new chat without repeating a commit", async () => {
  const { runtime, request, run, connect } = await setup();
  const { launch } = mockCodexLaunch();
  run.mockRejectedValueOnce(expiredSandbox());
  const operation = vi.fn(async () => "done");
  await expect(runtime.withCodex({ ...request, retryStartup: true }, operation)).resolves.toBe("done");
  expect(connect).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenCalledOnce();
  expect(operation).toHaveBeenCalledOnce();
  expect(run.mock.calls.filter(([args]) => args[0] === "sync")).toHaveLength(2);
});

it("skips the Codex launch when cancelled during workspace setup", async () => {
  const { runtime, request, run } = await setup();
  const { launch } = mockCodexLaunch();
  const controller = new AbortController();
  run.mockImplementationOnce(async () => {
    controller.abort(new Error("cancelled during setup"));
    return ok();
  });
  const operation = vi.fn();
  await expect(runtime.withCodex({ ...request, retryStartup: true, signal: controller.signal }, operation))
    .rejects.toThrow("cancelled during setup");
  expect(launch).not.toHaveBeenCalled();
  expect(operation).not.toHaveBeenCalled();
  expect(run.mock.calls.filter(([args]) => args[0] === "sync")).toHaveLength(1);
});

it("does not reconnect a cancelled launch", async () => {
  const { runtime, request, connect } = await setup();
  const { launch } = mockCodexLaunch();
  const controller = new AbortController();
  launch.mockImplementationOnce(async () => {
    controller.abort(new Error("cancelled"));
    throw expiredSandbox();
  });
  await expect(runtime.withCodex({ ...request, signal: controller.signal }, vi.fn())).rejects.toThrow("cancelled");
  expect(connect).toHaveBeenCalledOnce();
});

it("never retries ambiguous launches, active turns or failed commits", async () => {
  const { runtime, request, connect, run } = await setup();
  const { launch } = mockCodexLaunch();
  const operation = vi.fn(async () => "answer");
  launch.mockRejectedValueOnce(new Error("connection lost"));
  await expect(runtime.withCodex({ ...request, retryStartup: true }, operation)).rejects.toThrow("connection lost");
  expect(operation).not.toHaveBeenCalled();
  operation.mockRejectedValueOnce(expiredSandbox());
  await expect(runtime.withCodex({ ...request, retryStartup: true }, operation)).rejects.toThrow(/already shut down/);
  run.mockRejectedValueOnce(expiredSandbox());
  await expect(runtime.withCodex({ ...request, retryStartup: true }, operation)).rejects.toThrow(/already shut down/);
  expect(operation).toHaveBeenCalledTimes(2);
  expect(launch).toHaveBeenCalledTimes(3);
  expect(connect).toHaveBeenCalledOnce();
});

it("keeps the operation result across RPC cleanup failures but still requires the volume commit", async () => {
  const { runtime, request, run } = await setup();
  const close = vi.fn(async () => { throw new Error("teardown"); });
  const { rpc } = mockCodexLaunch();
  rpc.close.mockImplementation(close);
  await expect(runtime.withCodex(request, async () => "Done")).resolves.toBe("Done");
  const commits = () => run.mock.calls.filter(([argv]) => argv[0] === "sync" && argv[1] === "/workspace").length;
  const beforeFailure = commits();
  await expect(runtime.withCodex(request, async () => { throw new Error("operation"); })).rejects.toThrow("operation");
  expect(commits()).toBe(beforeFailure + 1);
  run.mockImplementation(async argv => argv[0] === "sync" ? { ...ok(), exitCode: 1, stderr: "commit failed" } : ok());
  await expect(runtime.withCodex(request, async () => "Done")).rejects.toThrow("commit failed");
  expect(close).toHaveBeenCalledTimes(3);
});

it("accounts for overlapping VM work still open when the collector closes", async () => {
  const collector = new InferenceUsageCollector();
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  try {
    const release = await collector.run(async () => {
      const first = collector.beginVmOperation(true)!;
      const second = collector.beginVmOperation(false)!;
      now.mockReturnValue(124);
      first();
      return second;
    });
    now.mockReturnValue(500);
    release();
    expect(collector.usage().vm).toEqual({ starts: 1, operations: 2, activeMs: 24 });
  } finally {
    now.mockRestore();
  }
});

it("never replays a command on a failed volume commit", async () => {
  const { run, runtime, request } = await setup();
  await runtime.execute(request);
  run.mockClear().mockImplementation(async argv => {
    if (argv[0] === "sync") return { ...ok(), exitCode: 1, stderr: "sync failure" };
    return output;
  });
  await expect(runtime.execute(request)).rejects.toThrow("sync failure");
  expect(run.mock.calls.filter(([args]) => args[3] === "command")).toHaveLength(1);
});

it("aborts just the requesting process and waits for its cleanup before the next command", async () => {
  const { run, runtime, request, machines } = await setup();
  const started = deferred<void>();
  const cancelled = deferred<void>();
  const controller = new AbortController();
  run.mockImplementation(async args => {
    if (args[3] === "cancel") cancelled.resolve();
    if (args[3] !== "command") return ok();
    started.resolve();
    await cancelled.promise;
    return output;
  });
  const pending = runtime.execute({ ...request, signal: controller.signal });
  await started.promise;
  controller.abort();
  await expect(pending).rejects.toThrow();
  await runtime.execute(request);
  const original = run.mock.calls.find(([args]) => args[3] === "command")![0];
  expect(run.mock.calls.find(([args]) => args[3] === "cancel")![0][4]).toBe(original[6]);
  expect(machines[0]!.stop).not.toHaveBeenCalled();
});

async function savedWorkspace() {
  const test = await setup();
  const { repos, request, config, run } = test;
  const { threadId, userId } = request;
  const deploymentId = config.SANDBOX_DEPLOYMENT_ID;
  const volume = await repos.modalWorkspaces.reserveVolume(deploymentId, userId, config.MODAL_APP_NAME);
  await repos.modalWorkspaces.bindVolume(volume, "vo-test");
  const workspace = await repos.modalWorkspaces.reserve({ deploymentId, userId, threadId });
  await repos.modalWorkspaces.initialized(workspace);
  const data = "stored bytes";
  const source = {
    userId, threadId, sandboxId: workspace.workspace_id, maxBytes: 1000,
    canonicalPath: SANDBOX_FILE_SOURCES + "/" + sha256Hex(data),
    policy: { allowSandboxStart: true, stopAfterRead: true },
  };
  run.mockResolvedValue(ok(data));
  return { ...test, data, source };
}

it("requires download consent before a cold start, validates source identity and stops a retrieval-only VM", async () => {
  const { runtime, source, data, connect, run, machines } = await savedWorkspace();
  await expect(runtime.readSourceFile({ ...source, sandboxId: "wrong" })).rejects.toThrow(/belong/);
  await expect(runtime.readSourceFile({ ...source, policy: { ...source.policy, excludeSandbox: true } }))
    .rejects.toThrow(SandboxConsentRequired);
  expect(connect).not.toHaveBeenCalled();
  await expect(runtime.readSourceFile({ ...source, policy: { ...source.policy, allowSandboxStart: false } }))
    .rejects.toThrow(SandboxConsentRequired);
  expect(machines).toHaveLength(0);
  expect(await runtime.readSourceFile(source)).toEqual(Buffer.from(data));
  expect(machines[0]!.stop).toHaveBeenCalledOnce();
  run.mockResolvedValueOnce(ok("corrupt"));
  await expect(runtime.readSourceFile(source)).rejects.toThrow(/verification/);
  expect(machines[1]!.stop).toHaveBeenCalledOnce();
});

it("keeps a download VM when another chat has started working, even if the download finishes last", async () => {
  const { runtime, source, data, connect, run, machines, second, request } = await savedWorkspace();
  const started = deferred<void>();
  const finish = deferred<void>();
  run.mockImplementation(async args => {
    if (args[3] === "source") { started.resolve(); await finish.promise; return ok(data); }
    return args[3] === "command" ? output : ok();
  });
  const download = runtime.readSourceFile(source);
  await started.promise;
  try {
    await runtime.execute({ ...request, threadId: second.id });
  } finally { finish.resolve(); }
  expect(await download).toEqual(Buffer.from(data));
  expect(connect).toHaveBeenCalledOnce();
  expect(machines[0]!.stop).not.toHaveBeenCalled();
});

it("does not extend the idle window for a text turn and retains a VM through active tool work", async () => {
  const { runtime, run, request, machines } = await setup();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const lease = runtime.acquireActivityLease(request.userId, request.threadId);
  await runtime.execute(request);
  run.mockClear();
  await vi.advanceTimersByTimeAsync(181_000);
  expect(run.mock.calls.map(([argv]) => argv)).toEqual([["true"], ["true"], ["true"]]);
  await lease.release();
  await Promise.resolve();
  run.mockClear();
  await vi.advanceTimersByTimeAsync(120_000);
  await runtime.acquireActivityLease(request.userId, request.threadId).release();
  await vi.advanceTimersByTimeAsync(181_000);
  expect(run).not.toHaveBeenCalled();
  expect(machines[0]!.detach).toHaveBeenCalledOnce();
});

it("reuses one user's VM with an isolated Minecraft folder, offline commands and no regular file reconciliation", async () => {
  const { runtime, config, request, connect, run, db } = await setup();
  const threadId = crypto.randomUUID();
  const id = crypto.randomUUID();
  let ready = false;
  const initialized = vi.fn(async () => { ready = true; });
  const bind = vi.fn(async () => ({ id, ready, initialized }));
  const scope = { userId: request.userId, threadId, signal: new AbortController().signal, bind };
  run.mockImplementation(async argv => argv.includes("command") ? output : ok());
  await runtime.execute(request);
  const first = await runtime.withMinecraftWorkspace(scope, computer => computer.execute("mkdir workshop", 5000, 512));
  const second = await runtime.withMinecraftWorkspace(scope, computer => computer.execute("ls workshop", 5000, 512));
  expect(first.stdout).toBe("result");
  expect(second).not.toHaveProperty("threadFiles");
  expect(bind).toHaveBeenCalledWith(config.SANDBOX_DEPLOYMENT_ID);
  expect(initialized).toHaveBeenCalledOnce();
  expect(connect).toHaveBeenCalledOnce();
  const commands = run.mock.calls.map(([args]) => args).filter(args => args.includes("command"));
  expect(commands[0].slice(0, 5)).toEqual([...RUNNER, "command", request.threadId]);
  for (const cmd of commands.slice(1)) {
    expect(cmd.slice(0, 9)).toEqual(["/usr/bin/unshare", "--net", "--", ...RUNNER, "command", threadId, id]);
    expect(cmd).toContain(SANDBOX_WORKSPACE);
    expect(cmd).not.toContain(request.threadId);
  }
  expect(run.mock.calls.filter(([argv]) => argv[0] === "sync")).toHaveLength(5);
  expect(await db.db.query(sql`select thread_id from modal_workspaces`)).toEqual([{ thread_id: request.threadId }]);
});

it("fails closed if a Minecraft folder is unbound or a command is canceled in the queue", async () => {
  const { runtime, request, connect } = await setup();
  const controller = new AbortController();
  const bind = vi.fn(async () => { throw new Error("wrong thread"); });
  const scope = { userId: request.userId, threadId: crypto.randomUUID(), signal: controller.signal, bind };
  const operate = vi.fn(async () => "unexpected");
  await expect(runtime.withMinecraftWorkspace(scope, operate)).rejects.toThrow("wrong thread");
  controller.abort();
  await expect(runtime.withMinecraftWorkspace(scope, operate)).rejects.toThrow();
  expect(bind).toHaveBeenCalledOnce();
  expect(operate).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

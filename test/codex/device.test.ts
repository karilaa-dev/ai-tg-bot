import { DeviceError } from "../../src/devices/errors.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Api } from "grammy";
import { expect, it, vi } from "vitest";
import { responseEvents } from "../../scripts/modal-check/responses.js";
import { loadTestConfig } from "../../src/config.js";
import { renderDeliveryPrompt, renderSystemPrompt } from "../../src/ai/prompt.js";
import { buildTool, type ToolBuildInput } from "../../src/ai/tools/index.js";
import { DeviceCodexRpc, withDeviceCodex } from "../../src/codex/device.js";
import { runTurn } from "../../src/ai/agentTurnEngine.js";
import { CodexRuntimeManager } from "../../src/codex/runtime.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { deferred } from "../helpers/async.js";
import { testConnection } from "../helpers/device.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { RoutedRuntime } from "../../src/devices/runtime.js";
import { createLogger } from "../../src/logger.js";
import { workspaceRuntime } from "../helpers/workspaceRuntime.js";
import type { DeviceWorkspace } from "../../src/web/device-types.js";
import type { Params } from "../../src/codex/rpc.js";

// Exercise the actual pinned App Server, authenticated loopback environment,
// native sandbox and a fresh App Server on resume. Inference and the desktop
// transport are local fixtures. No provider network connection is required.
it.runIf(process.platform === "linux")("binds native commands to the PC on every turn, isolates rollouts and applies Auto vs Full", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "device-test-"));
  const pc = path.join(root, "User project");
  const controller = path.join(root, "storage");
  await fs.mkdir(pc);
  await fs.writeFile(path.join(root, "private.txt"), "private");
  const signal = AbortSignal.timeout(20_000);
  const config = loadTestConfig({ FILE_STORAGE_PATH: controller, OPENROUTER_API_KEY: undefined,
    CODEX_AUTH_FILE: path.join(root, "missing"), CODEX_AUTH_DIR: path.join(root, "managed"),
  });
  const device: DeviceWorkspace = { deviceId: crypto.randomUUID(), folder: pc, platform: "linux", name: "Computer", mode: "auto" };
  const cli = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
  const payloads: Params[] = [];
  const executorMessages: string[] = [];
  const fullStarted = deferred<void>();
  const finishFull = deferred<void>();
  const histories = async () => (await fs.readdir(controller, { recursive: true }))
    .filter(file => /thread_history_\d+\.sqlite$/.test(file));
  let concurrentHistories: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method !== "POST") return new Response(null, { status: 426 });
      if (new URL(req.url).pathname !== "/v1/responses" || req.headers.get("authorization") !== "Bearer test-openai") {
        return new Response(null, { status: 404 });
      }
      let bytes: Uint8Array = await req.bytes();
      if (req.headers.get("content-encoding") === "zstd") bytes = Bun.zstdDecompressSync(bytes);
      payloads.push(JSON.parse(new TextDecoder().decode(bytes)));
      const n = payloads.length;
      if (n === 7) {
        fullStarted.resolve();
        await finishFull.promise;
      }
      if (n === 8) concurrentHistories = await histories();
      const cmd = n === 1 ? "printf \"$AI_TEST_COMPUTER\" > proof.txt; cat ../private.txt >> proof.txt; printf blocked > ../outside.txt"
        : n === 4 ? "printf resumed >> proof.txt" : "printf allowed > ../outside.txt";
      return new Response(responseEvents(n === 2 ? { name: "create_file", arguments: { path: path.join(pc, "proof.txt") } }
        : [1, 4, 6].includes(n) ? { item: {
        type: "custom_tool_call", name: "exec", namespace: "functions", id: "command_" + n, call_id: "call_" + n,
        input: "text(await tools.exec_command(" + JSON.stringify({ cmd, login: false }) + "))"
          + (n === 4 ? `;
            if (Object.keys(tools).some(name => name.startsWith("audio__"))) throw Error("Unexpected audio namespace");
            text(await tools.search_thread({search_voices:{query:"narrator",language:"en"}}))
          ` : ""),
      } } : "Done", n), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const db = createDatabase(config);
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  const user = await repos.users.ensure({ tgId: 123 });
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  const connection = testConnection(device.deviceId, user.tg_id);
  const children = new Map<string, ReturnType<typeof spawn>>();
  let injectedFailure: "closed" | "sandbox" | undefined = "closed";
  // The only simulated client code is the desktop envelope around exec-server.
  connection.connect({
    sendText(raw) {
      executorMessages.push(raw);
      const { id, action, session, packet, folder, path: requested } = JSON.parse(raw);
      if (action === "open") {
        if (injectedFailure) {
          const executorError = injectedFailure;
          injectedFailure = undefined;
          // The first executor exits after its acknowledgement, before
          // the local WebSocket upgrade completes or inference can start.
          connection.receive(JSON.stringify({ id, ok: true }));
          connection.receive(JSON.stringify({ id: session, executorError }));
          return 1;
        }
        const child = spawn(process.execPath, [cli, "exec-server", "--listen", "stdio"], {
          cwd: folder, env: { HOME: root, CODEX_HOME: root, PATH: process.env.PATH, AI_TEST_COMPUTER: "computer" },
        });
        children.set(session, child);
        child.stderr.resume();
        createInterface({ input: child.stdout }).on("line", line =>
          connection.receive(JSON.stringify({ id: session, packet: JSON.parse(line) })));
        connection.receive(JSON.stringify({ id, ok: true }));
      } else if (action === "packet") children.get(id)!.stdin!.write(JSON.stringify(packet) + "\n");
      else if (action === "close") children.get(session)?.stdin!.end();
      else if (action === "stat" && requested === "proof.txt") {
        void fs.stat(path.join(folder, requested)).then(({ size }) =>
          connection.receive(JSON.stringify({ id, size, ok: true })), () => connection.receive(JSON.stringify({ id, ok: false })));
      } else throw Error("Unexpected device action");
      return 1;
    },
    close() {}, ping: () => 1,
  }, async () => true);
  vi.spyOn(hub, "connection").mockReturnValue(connection);
  const reconnect = vi.spyOn(hub, "reconnected").mockResolvedValue(connection);
  const logger = createLogger(config);
  const modal = workspaceRuntime();
  const commandRuntime = new RoutedRuntime({ config, repos }, modal, hub);
  const codex = new CodexRuntimeManager({ config, repos, db, logger, commandRuntime });
  const write = fs.writeFile;
  vi.spyOn(fs, "writeFile").mockImplementation(async (file, body, options) => {
    if (String(file).endsWith("/config.toml")) body = `openai_base_url="http://127.0.0.1:${server.port}/v1"\nchatgpt_base_url="http://127.0.0.1:${server.port}/backend-api"\n` + body;
    return write(file, body, options);
  });
  const api = new Api(config.BOT_TOKEN);
  const telegram = vi.fn();
  api.config.use(async () => { telegram(); throw new Error("Unexpected Telegram delivery"); });
  const confirmed = vi.fn(async () => {});
  const draft = vi.fn();
  const run = async (threadId: string) => {
    const thread = (await repos.threads.get(threadId))!;
    const text = "Test";
    const message = await repos.messages.insert({ threadId, role: "user", textPlain: text, content: { text } });
    await runTurn({ config, repos, db, logger, codex, user, thread, signal, chatId: user.tg_id, origin: "web",
      api, text, userMessageId: message.id, t: key => key, onDeliveryConfirmed: confirmed, onDraft: draft });
    return (await repos.threads.get(threadId))!.codex_thread_id!;
  };
  try {
    const thread = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Computer", origin: "web", device });
    // Older computer chats without a speech key saved no audio tools at all.
    const request = DeviceCodexRpc.prototype.request;
    const legacy = vi.spyOn(DeviceCodexRpc.prototype, "request").mockImplementation(function (this: DeviceCodexRpc, method, params, ...rest) {
      if (method === "thread/start" && params) {
        params = { ...params, dynamicTools: (params.dynamicTools as Params[]).filter(spec => spec.name !== "audio") };
      }
      return request.call(this, method, params, ...rest);
    });
    const id = await run(thread.id).finally(() => legacy.mockRestore());
    expect(id).toBeTruthy();
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(path.join(pc, "proof.txt"), "utf8")).toBe("computer");
    await expect(fs.access(path.join(root, "outside.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    const voice = "933563129e564b19a115bedd57b7406a";
    const catalog = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({
      items: [{ _id: voice, title: "Narrator", type: "tts", state: "trained", visibility: "public" }],
    }));
    expect(await run(thread.id)).toBe(id);
    expect(catalog).toHaveBeenCalledOnce();
    expect(String(catalog.mock.calls[0]![0])).toContain("https://api.fish.audio/model?");
    catalog.mockRestore();
    expect(JSON.stringify(payloads[3]!.input)).toContain("tools.search_thread({search_voices:");
    expect(JSON.stringify(payloads[4]!.input)).toContain(voice);
    expect(await fs.readFile(path.join(pc, "proof.txt"), "utf8")).toBe("computerresumed");
    const assistant = (await repos.messages.listThread(thread.id)).filter(message => message.role === "assistant");
    expect(assistant.map(message => message.text_plain)).toEqual(["Done", "Done"]);
    const [file] = await repos.files.listForMessage(assistant[0]!.id);
    expect(file?.name).toBe("proof.txt");
    expect((await repos.files.listSources(file!.id)).map(source => source.transport)).toEqual(["device"]);
    expect(file!.content_sha256).toBeNull();
    expect(file!.content_md).toBeNull();
    expect(executorMessages.some(raw => JSON.parse(raw).action === "read")).toBe(false);
    // A guessed native UUID does not authorize another account to replay this rollout.
    await expect(connection.withExecutor(device, signal, endpoint => withDeviceCodex({
      config, userId: 999, threadId: thread.id, ...endpoint, device,
    }, async rpc => {
      await rpc.request("account/login/start", { type: "apiKey", apiKey: "test-openai" }, signal);
      await expect(rpc.request("fs/readFile", { path: "/tmp/proof.txt" }, signal)).rejects.toThrow("disabled");
      return rpc.request("thread/resume", { threadId: id, excludeTurns: true }, signal);
    }))).rejects.toThrow("thread/resume");
    const fork = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Fork", origin: "web", device,
      parentThreadId: thread.id, forkPointMessageId: assistant[0]!.id });
    await codex.fork(thread, fork, user, assistant[0]!.codex_turn_id, signal);
    expect((await repos.threads.get(fork.id))!.codex_thread_id).toBeTruthy();
    const full = await repos.threads.create({ userId: user.tg_id, topicId: null, title: "Full", origin: "web",
      device: { ...device, mode: "full" } });
    // Keep Full access active while reopening Auto on the same computer.
    // Both private history databases must use the bot's storage volume.
    const active = run(full.id);
    try {
      await Promise.race([fullStarted.promise, active.then(() => { throw Error("Full turn ended early"); })]);
      expect(await run(thread.id)).toBe(id);
      expect((await repos.messages.listThread(thread.id)).at(-1)?.text_plain).toBe("Done");
      expect(concurrentHistories).toHaveLength(2);
    } finally {
      finishFull.resolve();
      await active;
    }
    expect(await histories()).toEqual([]);
    expect(await fs.readFile(path.join(root, "outside.txt"), "utf8")).toBe("allowed");
    expect(executorMessages.join("")).not.toContain("test-openai");
    expect(executorMessages.join("")).not.toContain(controller);
    expect(payloads).toHaveLength(8);
    const operation = vi.fn(async () => { throw new DeviceError("closed"); });
    await expect(commandRuntime.withCodex({ userId: user.tg_id, threadId: thread.id, signal, retryStartup: true }, operation))
      .rejects.toMatchObject({ reason: "closed" });
    injectedFailure = "sandbox";
    await expect(commandRuntime.withCodex({ userId: user.tg_id, threadId: thread.id, signal, retryStartup: true }, operation))
      .rejects.toMatchObject({ reason: "sandbox" });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(payloads[0])).toContain("Linux");
    expect(JSON.stringify(payloads[0])).toContain("schedule_chat");
    expect(JSON.stringify(payloads[0])).not.toMatch(/render_pdf_pages|office_files|\/home\/user\/workspace|generate-audio\/SKILL/);
    expect(draft).toHaveBeenCalled();
    expect(confirmed).toHaveBeenCalledTimes(4);
    expect(telegram).not.toHaveBeenCalled();
    for (const fn of [modal.readWorkspaceFile, modal.materializeFiles, modal.writeWorkspaceFile, modal.execute]) {
      expect(fn).not.toHaveBeenCalled();
    }
  } finally {
    vi.restoreAllMocks();
    connection.close();
    for (const child of children.values()) child.stdin?.end();
    await codex.dispose();
    await db.destroy();
    await server.stop(true);
    await fs.rm(root, { recursive: true, force: true });
  }
}, 30_000);

it.each([
  { platform: "macos", label: "macOS", folder: "/Users/test/Code", native: "/Users/test/Code/docs/report.txt" },
  { platform: "windows", label: "Windows", folder: "C:\\Projects", native: "C:\\Projects\\docs\\report.txt" },
] as const)("describes $label, limits file transfers to the project and drops VM tools", async ({ platform, label, folder, native }) => {
  const device: DeviceWorkspace = { name: "ignored-name", folder, platform, mode: "auto", deviceId: crypto.randomUUID() };
  const config = loadTestConfig();
  const input = { config, device, origin: "web" } as ToolBuildInput;
  const prompt = await renderSystemPrompt(config, device) + renderDeliveryPrompt(input);
  expect(prompt).toContain(label);
  expect(prompt).not.toContain(device.name);
  expect(prompt).toContain("Cloud computer tools");
  expect(prompt).not.toMatch(/search_in_file|read_file_section|transcribe_audio|inspect_media/);
  expect(prompt).toContain("schedule_chat");
  expect(prompt).toContain("same folder and access mode");
  expect(buildTool(input, "schedule_chat")).toBeDefined();
  expect(prompt).not.toMatch(/bloodshot|render_office_preview|baku skill|\/home\/user\/|modal-only/i);
  for (const name of ["render_pdf_pages", "inspect_office_file", "render_office_preview", "validate_office_file",
    "search_in_file", "read_file_section", "transcribe_audio", "inspect_media"]) {
    expect(buildTool(input, name)).toBeUndefined();
  }
  const create = buildTool(input, "create_file")!.inputSchema;
  expect(create.parse({ path: native })).toMatchObject({ path: "/docs/report.txt" });
  expect(create.parse({ path: "/report.txt" })).toMatchObject({ path: "/report.txt" });
  for (const bad of ["../escape", "/../escape", "D:\\unrelated\\outside.txt"]) {
    expect(create.safeParse({ path: bad }).success).toBe(false);
  }
  if (platform === "windows") {
    await expect(withDeviceCodex({ config, device, threadId: crypto.randomUUID(), userId: 42,
      execServerUrl: "", authBearerToken: "" }, async () => {})).rejects.toThrow("Windows sandbox");
  }
});

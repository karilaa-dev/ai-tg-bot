import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { sql } from "drizzle-orm";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodexRpc } from "../../src/codex/rpc.js";
import { codexChatDefaults } from "../../src/config.js";
import { MinecraftAgents, type AgentHost } from "../../src/minecraft/agents.js";
import { MinecraftAuth, TokenVault, headImage } from "../../src/minecraft/account.js";
import { materials } from "../../src/minecraft/litematic.js";
import { PlayerActionError, type Frame, type GameProvider } from "../../src/minecraft/modal.js";
import { testArch } from "../helpers/litematic.js";
import { safeReply, acceptsChat } from "../../src/minecraft/player.js";
import { addressParts, parseStatus, publicAddress, resolveServer } from "../../src/minecraft/server.js";
import { MinecraftService } from "../../src/minecraft/service.js";
import { MinecraftStore } from "../../src/minecraft/store.js";
import { schema } from "../../src/minecraft/tools.js";
import { astraProfile, testSetup } from "../helpers/minecraft.js";

const server = { address: "test.local", protocol: 779, motd: "A server", version: "26.4.1" };
const signal = new AbortController().signal;
const open = { id: "move", title: "Move items", state: "running" as const };
describe("Minecraft Java sign-in", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("uses afkfleet’s built-in public client for sign-in, refresh and Xbox authentication", async () => {
    const auth = new MinecraftAuth();
    const clientId = "00000000441cc96b";
    const responses = [
      Response.json({ user_code: "user", device_code: "device", verification_uri: "https://www.microsoft.com/link", expires_in: 900 }),
      Response.json({ error: "authorization_pending" }, { status: 400 }),
      Response.json({ access_token: "access", refresh_token: "refresh" }),
      Response.json({ access_token: "renewed" }),
      Response.json({ Token: "xbox" }),
      Response.json({ Token: "xsts", DisplayClaims: { xui: [{ uhs: "uhs" }] } }),
      Response.json({ access_token: "java" }),
      Response.json({ id: "1".repeat(32), name: "Player" }),
    ];
    const fetch = vi.fn(async (_url: string, _options: RequestInit) => responses.shift()!);
    vi.stubGlobal("fetch", fetch);
    const { device } = await auth.start();
    expect(await auth.exchange({ device })).toBe("authorization_pending");
    expect(await auth.exchange({ device })).toEqual({ access: "access", refresh: "refresh" });
    expect(await auth.exchange({ refresh: "refresh" })).toEqual({ access: "renewed", refresh: "refresh" });
    expect((await auth.session("renewed", false)).profile.name).toBe("Player");
    const [start, poll, , refresh, xbox, , game, account] = fetch.mock.calls;
    const endpoint = "https://login.live.com/";
    const scope = "service::user.auth.xboxlive.com::MBI_SSL";
    expect(start[0]).toBe(endpoint + "oauth20_connect.srf");
    expect((start[1].body as URLSearchParams).get("response_type")).toBe("device_code");
    expect((start[1].body as URLSearchParams).get("scope")).toBe(scope);
    for (const [, options] of [start, poll, refresh]) {
      expect((options.body as URLSearchParams).get("client_id")).toBe(clientId);
    }
    expect(poll[0]).toBe(endpoint + "oauth20_token.srf?client_id=" + clientId);
    expect(refresh[0]).toBe(endpoint + "oauth20_token.srf");
    expect((refresh[1].body as URLSearchParams).get("scope")).toBe(scope);
    expect(JSON.parse(String(xbox[1].body)).Properties.RpsTicket).toBe("renewed");
    expect(JSON.parse(String(game[1].body)).identityToken).toBe("XBL3.0 x=uhs;xsts");
    expect(account[1].headers).toMatchObject({ Authorization: "Bearer java" });
    expect(fetch.mock.calls.every(([, options]) => options.redirect === "error")).toBe(true);
  });
});

describe("private Minecraft workspace", () => {
  let root: string, store: MinecraftStore, service: MinecraftService, host: AgentHost;
  let event: (frame: Frame) => Promise<void>;
  const send = vi.fn(async (_text: string) => {});
  const reply = vi.fn(async (_text: string) => "Hello!");
  const logout = vi.fn(async () => {});
  const stop = vi.fn(async () => {});
  const run = vi.fn(async (_command: Record<string, unknown>): Promise<unknown> => true);
  const provider: GameProvider = {
    async open(_, _token, receive) {
      event = receive;
      return { run, logout, detach() {} };
    },
    async terminate() {}, close() {},
  };
  beforeEach(async () => {
    vi.clearAllMocks();
    root = await mkdtemp(join(tmpdir(), "minecraft-"));
    store = new MinecraftStore(root, 128_000);
    const setup = testSetup(store, server);
    service = new MinecraftService(store, setup, provider, (_, controller) => {
      host = controller;
      return { send, reply, busy: false, async close() {}, stop };
    }, async user => user === 42);
    await setup.start(42);
    await vi.waitFor(async () => expect((await store.load(42))?.profile.name).toBe("astra"), { timeout: 3000 });
    const preview = await setup.preview(42, server.address);
    await expect(setup.confirm(43, preview.key)).rejects.toThrow();
    await setup.confirm(42, preview.key);
    await expect(setup.confirm(42, preview.key)).rejects.toThrow();
  });
  afterEach(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });

  it("omits login codes, account replacement keys and private state from admin snapshots", async () => {
    const pending = vi.spyOn(service.setup, "pending").mockReturnValue({
      link: { code: "PRIVATE-CODE", url: "https://example.com", expiresAt: Date.now() + 60000 },
      replacement: { key: "PRIVATE-KEY", profile: astraProfile }, issue: "Login issue",
    });
    const admin = await service.snapshot(42, "board", 0, "admin");
    expect(admin.board?.player).toBe("offline");
    expect(JSON.stringify(admin)).not.toMatch(/PRIVATE-|Login issue|credential|workspace/);
    expect(pending).not.toHaveBeenCalled();
    expect((await service.snapshot(42)).link?.code).toBe("PRIVATE-CODE");
    pending.mockRestore();
    await service.setup.unlink(42);
    expect((await service.snapshot(42)).board).toBeUndefined();
    expect((await service.snapshot(42, "chat", 0, "admin")).thread?.id).toBe(admin.thread?.id);
  });

  it("keeps agent traffic out of chat and its preview, including old task title bubbles", async () => {
    const { messageId } = await service.send(42, { text: "Check storage", requestId: crypto.randomUUID() });
    const thread = (await service.snapshot(42)).thread!;
    await host.message("Inspect both chests", "agent", { role: "system" });
    await host.message("Counted 76 ingots", "agent");
    await host.message("Calcite · temporary chest transfer", "agent", { role: "user" });
    const snapshot = await service.snapshot(42);
    expect(snapshot.messages.map(m => [m.kind, m.text])).toEqual([["owner", "Check storage"]]);
    expect(snapshot.thread).toEqual(thread);
    expect(snapshot.terra?.map(m => m.text)).toEqual(["Inspect both chests", "Counted 76 ingots"]);
    expect((await store.activity(42, thread.id, "terra", undefined, 1))[0]?.text).toBe("Counted 76 ingots");
    expect((await store.activity(42, thread.id, "all")).at(-1)?.text).toContain("Calcite");
    await host.message("Stock confirmed.", "bot");
    expect((await service.snapshot(42, "chat", messageId)).messages.map(m => m.text)).toEqual(["Stock confirmed."]);
  });

  it("recovers queued website attachments once and never replays an uncertain submission", async () => {
    const sent = crypto.randomUUID();
    const queued = crypto.randomUUID();
    await store.saveFiles(42, [{ name: "stock.csv", data: Buffer.from("oak,16") }], async (bot, files, log) => {
      await log({ kind: "owner", text: "Move a stack", request: "message-" + sent });
      await log({ kind: "owner", text: "Check stock", request: "message-" + queued, files });
      bot.state.outbox = [{ request: "message-" + sent, sending: true }, { request: "message-" + queued }];
    });
    await service.close();
    store = new MinecraftStore(root, 128_000);
    let claimed: unknown;
    const submit = vi.fn(async (_text: string, _files?: unknown, claim?: () => Promise<void>) => {
      await claim!();
      claimed = (await store.load(42))?.state.outbox;
    });
    service = new MinecraftService(store, testSetup(store, server), provider, () =>
      ({ send: submit, reply, busy: false, async close() {}, stop }), async user => user === 42);
    await service.send(42, { text: "Check stock", requestId: queued });
    await service.send(42, { text: "Move a stack", requestId: sent });
    await vi.waitFor(async () => expect((await store.load(42))?.state.outbox).toBeUndefined());
    expect(submit).toHaveBeenCalledTimes(1);
    expect(claimed).toEqual([{ request: "message-" + queued, sending: true }]);
    expect(submit.mock.calls[0][0]).toContain("Check stock");
    expect(submit.mock.calls[0][1]).toMatchObject([{ name: "stock.csv" }]);
    const messages = (await service.snapshot(42)).messages;
    expect(messages.filter(m => m.kind === "owner")).toHaveLength(2);
    expect(messages.at(-1)?.text).toContain("Check progress before retrying");
  });

  it("serializes overlapping sends without locking out file-only followups or replaying a request", async () => {
    const a = { requestId: crypto.randomUUID(), text: "Open the chest" };
    const b = { requestId: crypto.randomUUID(), text: "", files: [new File(["oak,16"], "note.csv")] };
    const [one, two, duplicate] = await Promise.all([service.send(42, a), service.send(42, b), service.send(42, b)]);
    expect(duplicate.messageId).toBe(two.messageId);
    expect(one.messageId).toBeLessThan(two.messageId);
    expect(send).toHaveBeenCalledTimes(2);
    const next = await service.snapshot(42, "chat", one.messageId);
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0].files).toMatchObject([{ name: "note.csv", mimeType: "text/csv" }]);
    expect(next.files).toEqual([]);
    expect((await service.snapshot(42, "chat", two.messageId)).messages).toEqual([]);
    expect((await service.snapshot(42, "files")).files).toHaveLength(1);
  });

  it("paginates a UTF-8 log without splitting characters or reading the whole blob", async () => {
    const text = "a".repeat(31999) + "🧱".repeat(9000);
    const id = (await service.handle(42, { tool: "mc_write", args: { name: "warehouse.log", text } }, signal) as { id: string }).id;
    const full = vi.spyOn(store, "file");
    const page = async (offset: number) => await service.handle(42, { tool: "mc_read", args: { id, offset } }, signal) as { text: string; next: number };
    const a = await page(0);
    expect(a.next).toEqual(31999);
    const b = await page(a.next), c = await page(b.next);
    expect(c.next).toBeUndefined();
    expect(a.text + b.text + c.text).toEqual(text);
    expect(full).not.toHaveBeenCalled();
    full.mockRestore();
  });

  it("sends open work and a short notebook recall each turn, with full detail on demand", async () => {
    await service.send(42, { requestId: crypto.randomUUID(), text: "Read the notes", files: [new File(["item"], "notes.txt")] });
    await store.change(42, async ({ state }) => {
      state.tasks = [{ id: "a", title: "Sort", state: "running" }, { id: "b", title: "Clean", state: "done" }];
      state.inventory = { slots: [], selected: 0, at: Date.now() };
    });
    await service.handle(42, { tool: "mc_journal", args: { action: "append", text: "Chests in the shed" } }, signal);
    const recap = await host.status();
    expect(recap).toMatchObject({ tasks: [{ id: "a" }], notebook: expect.any(Object) });
    expect(JSON.stringify(recap)).not.toMatch(/inventory|notes\.txt|Clean/);
    expect(await host.handle({ tool: "mc_status", args: {} }, signal)).toMatchObject({
      files: [{ name: "notes.txt" }], tasks: [{ id: "a" }, { id: "b" }], inventory: { selected: 0 },
    });
  });

  it("refreshes an outdated tool context while keeping the conversation and task board", async () => {
    await store.change(42, async ({ state }, log) => {
      state.codex = "previous-context";
      state.toolVersion = 11;
      state.executorName = "terra_old";
      state.idleCompact = { expiresAt: Date.now() + 60_000, model: "old", provider: "old" };
      state.tasks.push(open);
      await log({ kind: "owner", text: "Move supplies to the workshop." });
      await log({ kind: "bot", text: "I found the chest." });
    });
    const first = crypto.randomUUID();
    await service.send(42, { text: "Carry on.", requestId: first });
    await service.send(42, { text: "Later request", requestId: crypto.randomUUID() });
    const recap = await host.status("message-" + first) as { status: { executorName: string } };
    expect(recap).toMatchObject({
      status: { tasks: [open] },
      previousMessages: [{ kind: "owner", text: "Move supplies to the workshop." }, { kind: "bot", text: "I found the chest." }],
    });
    // A failed first submission must not consume the recap.
    expect(recap.status.executorName).toMatch(/^terra_[a-f0-9]+$/);
    expect((await store.load(42))!.state.executorName).toBe("terra_old");
    expect(await host.status()).toMatchObject({ previousMessages: expect.arrayContaining([{ kind: "owner", text: "Carry on." }]) });
    await host.saved("script-context");
    expect(await host.status()).not.toHaveProperty("previousMessages");
    const state = (await store.load(42))!.state;
    expect(state.codex).toBe("script-context");
    expect(state.toolVersion).toMatch(/^[0-9a-f]{64}$/);
    expect(state.executorName).toBe(recap.status.executorName);
    expect(state.idleCompact).toBeUndefined();
  });

  it("keeps a Terra assignment across related tasks and starts fresh once all tasks close", async () => {
    const task = async (id: string, state: "running" | "done" | "waiting") =>
      await service.handle(42, { tool: "mc_task", args: { id, title: id, state } }, signal) as { executorName: string };
    const first = await task("floor", "running");
    expect(first.executorName).toMatch(/^terra_[a-f0-9]+$/);
    for (const result of [await task("floor", "waiting"), await task("stairs", "running"), await task("floor", "done")])
      expect(result.executorName).toBe(first.executorName);
    expect(await service.handle(42, { tool: "mc_status", args: {} }, signal)).toMatchObject({ executorName: first.executorName, executor: "idle" });
    await task("stairs", "done");
    expect((await task("ceiling", "running")).executorName).not.toBe(first.executorName);
  });

  it.each(["active", "paused", "pause during access check", "waiting", "stopped", "offline", "rejected"])("reviews abandoned running work once and respects %s state", async mode => {
    await service.close();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      store = new MinecraftStore(root, 1000);
      const setup = testSetup(store, server);
      vi.spyOn(setup, "token").mockResolvedValue("local-test");
      const allowed = vi.fn(async () => true);
      service = new MinecraftService(store, setup, provider, () => ({
        send, reply, busy: false, async close() {}, stop,
      }), allowed);
      if (mode !== "offline") await service.action(42, { action: "connect" });
      if (mode === "rejected") send.mockRejectedValueOnce(new Error("Submission failed"));
      await service.send(42, { text: "Work", requestId: crypto.randomUUID() });
      await service.handle(42, { tool: "mc_task", args: open }, signal);
      if (mode === "pause during access check") allowed.mockImplementationOnce(async () => {
        await service.action(42, { action: "pause" });
        return true;
      });
      if (mode === "paused") await service.action(42, { action: "pause" });
      if (mode === "waiting") await service.handle(42, { tool: "mc_ask", args: { task: open.id, title: "Which wall?", choices: [] } }, signal);
      if (mode === "stopped") await service.action(42, { action: "stop", task: open.id });
      await vi.advanceTimersByTimeAsync(19_999);
      expect(send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(150_000);
      expect(send).toHaveBeenCalledTimes(mode === "active" ? 2 : 1);
      if (mode === "active") expect(send.mock.calls[1][0]).toContain("Internal status check");
      expect(run.mock.calls.filter(([cmd]) => cmd.op === "script")).toHaveLength(0);
    } finally { await service.close(); vi.useRealTimers(); }
  });

  it("releases the idle AI process without disconnecting the player, then resumes its saved context", async () => {
    await service.close();
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      store = new MinecraftStore(root, 1000);
      const close = vi.fn(async () => {});
      const factory = vi.fn((_thread: string, controller: AgentHost, _saved?: string) => {
        host = controller;
        return { send, reply, busy: false, close, stop };
      });
      const setup = testSetup(store, server);
      vi.spyOn(setup, "token").mockResolvedValue("local-test");
      service = new MinecraftService(store, setup, provider, factory, async () => true);
      await service.action(42, { action: "connect" });
      await service.send(42, { text: "Hi", requestId: crypto.randomUUID() });
      await host.saved("context");
      await vi.advanceTimersByTimeAsync(120_001);
      expect(close).toHaveBeenCalledOnce();
      expect(logout).not.toHaveBeenCalled();
      expect((await service.snapshot(42)).board?.player).toBe("online");
      await service.send(42, { text: "Continue", requestId: crypto.randomUUID() });
      expect(factory.mock.calls.at(-1)?.[2]).toBe("context");
    } finally {
      await service.close();
      vi.useRealTimers();
    }
  });

  it("round-trips opaque binary files privately and keeps delivery scoped to the current user", async () => {
    const data = Buffer.of(0, 1, 0xff, 8, 0, 3);
    const file = { name: "wall.nbt", base64: data.toString("base64") };
    expect(schema.create_file.safeParse(file).success).toBe(true);
    expect(schema.create_file.safeParse({ ...file, text: "also text" }).success).toBe(false);
    expect(schema.mc_write.safeParse({ ...file, base64: "<not encoded>" }).success).toBe(false);
    const info = await service.handle(42, { tool: "create_file", args: file }, signal) as { id: string };
    expect(await service.handle(42, { tool: "mc_read", args: { view: "base64", id: info.id, offset: 2 } }, signal))
      .toMatchObject({ length: data.length, offset: 2, base64: data.subarray(2).toString("base64") });
    expect(await service.handle(42, { tool: "prepare_response", args: { file_ids: [info.id] } }, signal))
      .toMatchObject({ files: [{ id: info.id, name: "wall.nbt", size: data.length }] });
    await store.link(43, { uuid: "different", name: "Other" }, "test");
    await store.confirm(43, "different", server);
    const foreign = await store.saveFiles(43, [{ name: "private.txt", data: Buffer.from("private") }], async (_, files) => files[0]);
    await expect(service.handle(42, { tool: "prepare_response", args: { file_ids: [foreign.id] } }, signal))
      .rejects.toMatchObject({ status: 404 });
  });

  it("lets a tool pause gameplay without interrupting its own turn, while website Pause interrupts both", async () => {
    await service.send(42, { text: "Check the warehouse", requestId: crypto.randomUUID() });
    await service.action(42, { action: "connect" });
    await service.handle(42, { tool: "mc_task", args: { id: "chest", state: "running", title: "Inspect chest" } }, signal);
    await service.handle(42, { tool: "mc_control", args: { action: "pause" } }, signal);
    expect(run).toHaveBeenCalledWith({ op: "cancel" });
    expect(stop).not.toHaveBeenCalled();
    await service.action(42, { action: "resume" });
    await service.action(42, { action: "pause" });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("treats website disconnect as a pause, records it, and allows a later request to reconnect", async () => {
    await service.action(42, { action: "connect" });
    await service.handle(42, { tool: "mc_task", args: { id: "chest", state: "running", title: "Inspect chest" } }, signal);
    await service.action(42, { action: "disconnect" });
    const status = () => service.handle(42, { tool: "mc_status", args: {} }, signal);
    expect(await status()).toMatchObject({ paused: true, player: "offline", waitForOwner: true, ownerDisconnectedAt: expect.any(Number) });
    const resume = () => service.handle(42, { tool: "mc_control", args: { action: "resume" } }, signal);
    await expect(resume()).rejects.toThrow(/owner/);
    const thread = (await store.load(42))!.thread!;
    expect((await store.activity(42, thread, "all")).some(e => /Owner disconnected/.test(e.text))).toBe(true);
    await service.send(42, { text: "How many chests did you check?", requestId: crypto.randomUUID() });
    expect(await status()).toMatchObject({ player: "offline", paused: true, waitForOwner: false });
    await service.send(42, { text: "Go back and finish it.", requestId: crypto.randomUUID() });
    await expect(resume()).resolves.toMatchObject({ player: "online", paused: false });
  });

  it("keeps transcripts, attachments, board, and file contents in one SQLite file per owner across restarts", async () => {
    const id = (await store.summary(42))!.id;
    await expect(store.link(42, { ...astraProfile, uuid: "other" }, "test")).rejects.toThrow();
    await expect(store.confirm(42, astraProfile.uuid, server)).rejects.toThrow();
    await store.link(43, { uuid: "different", name: "Other" }, "test");
    await store.confirm(43, "different", server);
    const request = { text: "hello", requestId: crypto.randomUUID(), files: [new File(["hello"], "notes.txt")] };
    await service.send(42, request);
    await service.send(42, request);
    expect(send).toHaveBeenCalledTimes(1);
    const snap = await service.snapshot(42);
    expect(JSON.stringify(snap)).not.toMatch(/credential|local-test|session|codex/);
    expect(snap.files).toHaveLength(1);
    expect(snap.messages).toHaveLength(1);
    await expect(store.file(43, id, snap.files[0].id)).rejects.toThrow();
    expect(await store.activity(43, id, "messages")).toEqual([]);
    await expect(store.saveFiles(42, [{ name: "abort", data: Buffer.from("never") }], async () => {
      throw new Error("cancel");
    })).rejects.toThrow();
    await service.handle(42, { tool: "mc_task", args: open }, signal);
    await service.close();
    expect((await readdir(root)).sort()).toEqual(["42.sqlite", "43.sqlite"]);
    expect((await stat(join(root, "42.sqlite"))).mode & 0o077).toEqual(0);
    const reopened = new MinecraftStore(root, 1000);
    try {
      expect((await reopened.load(42))?.state.tasks).toEqual([open]);
      expect(await reopened.files(42, id)).toHaveLength(1);
      expect((await reopened.file(42, id, snap.files[0].id)).data.toString()).toBe("hello");
      expect((await reopened.activity(42, id, "messages"))[0].text).toBe("hello");
    } finally { await reopened.close(); }
  });

  it("reads a page of building coordinates from a private upload without connecting", async () => {
    await service.send(42, { requestId: crypto.randomUUID(), text: "Check this arch.",
      files: [new File([new Uint8Array(testArch())], "arch.litematic"), new File(["hello"], "notes.txt")] });
    const snap = await service.snapshot(42);
    const id = snap.files.find(file => file.name === "arch.litematic")!.id;
    const read = (id: string) => service.handle(42, { tool: "mc_read", args: { id, view: "blocks", offset: 5 } }, signal);
    expect(await read(id)).toMatchObject({ total: 7, blocks: [
      { block: "minecraft:oak_planks", pos: [1,2,0] }, { block: "minecraft:oak_planks", pos: [2,2,0] },
    ] });
    await expect(read(snap.files.find(file => file.name === "notes.txt")!.id)).rejects.toThrow(/litematic/);
    expect((await service.snapshot(42)).board?.player).toBe("offline");
  });

  it("closes a waiting connection goal only after attachment and leaves unrelated work alone", async () => {
    const task = { id: "login", state: "waiting" as const, title: "Join", detail: "Retry later", completeOnConnect: true };
    await service.handle(42, { tool: "mc_task", args: task }, signal);
    await service.handle(42, { tool: "mc_task", args: { ...open, title: "Join my party and build" } }, signal);
    await service.handle(42, { tool: "mc_ask", args: { task: open.id, title: "Where?", choices: [] } }, signal);
    const snap = async () => (await service.snapshot(42)).board!.tasks;
    expect((await snap())[0].state).toBe("waiting");
    await service.players.connect(42, true);
    const [joined, waiting] = await snap();
    expect(joined.state).toBe("done");
    expect(joined.detail).toBeUndefined();
    expect(waiting.state).toBe("waiting");
    expect(waiting.question?.items[0].title).toBe("Where?");
    await service.players.connect(42, true);
    const events = await store.activity(42, (await store.summary(42))!.id, "all");
    expect(events.filter(e => e.task === "login" && e.text.startsWith("done"))).toHaveLength(1);
    const current = await service.handle(42, { tool: "mc_task", args: { ...task, id: "login-again" } }, signal);
    expect(current).toMatchObject({ task: { state: "done" } });
    expect((await snap())[1].question).toEqual(waiting.question);
  });

  it("dismisses only the exact superseded question and rejects a closure racing an answer", async () => {
    await service.players.connect(42, true);
    const ask = async (id: string) => {
      await service.handle(42, { tool: "mc_task", args: { ...open, id } }, signal);
      await service.handle(42, { tool: "mc_ask", args: { task: id, title: "Drop it?", choices: [] } }, signal);
      return (await service.snapshot(42)).board!.tasks.find(t => t.id === id)!.question!.id;
    };
    const first = await ask("old"), second = await ask("other");
    expect((await store.load(42))!.state.idleSince).toEqual(expect.any(Number));
    const close = (id: string, closeQuestion?: string, state: "stopped" | "running" = "stopped") =>
      service.handle(42, { tool: "mc_task", args: { ...open, id, state, closeQuestion } }, signal);
    await expect(close("old")).rejects.toThrow();
    await expect(close("old", second)).rejects.toThrow();
    await expect(close("old", first, "running")).rejects.toThrow();
    await close("old", first);
    await expect(service.action(42, { action: "answer", id: first, text: "Yes" })).rejects.toThrow();
    await service.action(42, { action: "answer", id: second, text: "No" });
    await expect(close("other", second)).rejects.toThrow();
    const { tasks, idleSince } = (await store.load(42))!.state;
    expect(tasks.map(t => t.state)).toEqual(["stopped", "queued"]);
    expect(tasks[0].question).toBeUndefined();
    expect(idleSince).toBeUndefined();
  });

  it("resumes an offline join-only goal even when connection finishes the last task", async () => {
    await service.handle(42, { tool: "mc_task", args: { ...open, completeOnConnect: true } }, signal);
    await service.handle(42, { tool: "mc_task", args: { ...open, state: "waiting" } }, signal);
    await service.action(42, { action: "resume" });
    expect((await service.snapshot(42)).board).toMatchObject({ tasks: [{ state: "done" }], player: "online", paused: false });
    expect(send).not.toHaveBeenCalled();
  });

  it("returns a rejected placement to Terra without replay or disconnect", async () => {
    await service.action(42, { action: "connect" });
    await service.handle(42, { tool: "mc_task", args: open }, signal);
    const generation = (await store.load(42))!.state.generation;
    run.mockRejectedValueOnce(new PlayerActionError("Action interrupted or unavailable"));
    await expect(service.handle(42, { tool: "mc_play",
      args: { task: open.id, generation, script: "select 1\nplace 1 2 3 --item minecraft:oak_planks" } }, signal))
      .rejects.toMatchObject({ status: 409, message: "Action interrupted or unavailable" });
    expect(run).toHaveBeenCalledTimes(1);
    expect((await store.load(42))!.state.inFlight).toBeUndefined();
    expect((await service.snapshot(42)).board?.player).toBe("online");
  });

  it("keeps the player online during the idle grace period and rejects stale actions and duplicate answers", async () => {
    const player = service.players;
    await player.connect(42, true);
    const original = (await store.load(42))!.state;
    await service.handle(42, { tool: "mc_task", args: open }, signal);
    const playing = { script: "state\ninventory", task: open.id, generation: original.generation };
    await player.play(42, playing, signal);
    await player.control(42, "pause");
    await expect(player.play(42, playing, signal)).rejects.toThrow();
    await player.control(42, "resume");
    await expect(player.play(42, playing, signal)).rejects.toThrow();
    await service.handle(42, { tool: "mc_ask", args: { task: open.id, title: "Where?", choices: ["Here"] } }, signal);
    const board = (await service.snapshot(42)).board!;
    const answer = { action: "answer" as const, id: board.tasks[0].question!.id, text: "Here" };
    await service.action(42, answer);
    await expect(service.action(42, answer)).rejects.toThrow();
    expect(send).toHaveBeenCalledOnce();
    await player.control(42, "stop", open.id);
    expect((await service.snapshot(42)).board?.player).toBe("online");
    expect(logout).not.toHaveBeenCalled();
  });

  it("removes an old action from the task board while preserving its history", async () => {
    await service.action(42, { action: "connect" });
    const { generation } = (await store.load(42))!.state;
    await service.handle(42, { tool: "mc_task", args: open }, signal);
    await service.players.play(42, { task: open.id, generation, script: "state\ninventory" }, signal);
    expect((await service.snapshot(42)).board?.progress).toMatchObject({ task: open.id, text: "2 commands · state" });
    await service.handle(42, { tool: "mc_task", args: { ...open, id: "unrelated" } }, signal);
    await service.handle(42, { tool: "mc_task", args: { ...open, state: "done" } }, signal);
    expect((await service.snapshot(42)).board?.progress).toBeUndefined();
    const thread = (await store.load(42))!.thread!;
    const history = await store.activity(42, thread, "all");
    expect(history.some(event => event.task === open.id && event.text.includes("state\ninventory"))).toBe(true);
  });

  it("disconnect preserves tasks and confirmed stop cancels tasks and disconnects", async () => {
    await service.action(42, { action: "connect" });
    await service.handle(42, { tool: "mc_task", args: open }, signal);
    await service.handle(42, { tool: "mc_ask", args: { task: open.id, title: "Where?", choices: [] } }, signal);
    await service.action(42, { action: "disconnect" });
    const saved = (await service.snapshot(42)).board!;
    expect(saved.player).toBe("offline");
    expect(saved.tasks[0].question).toBeDefined();
    await service.action(42, { action: "connect" });
    await service.action(42, { action: "stop", task: open.id });
    await service.send(42, { text: "Hello", requestId: crypto.randomUUID() });
    await service.handle(42, { tool: "mc_task", args: { ...open, id: "second" } }, signal);
    await service.handle(42, { tool: "mc_task", args: { ...open, id: "second", state: "done" } }, signal);
    await service.handle(42, { tool: "mc_task", args: { ...open, id: "third" } }, signal);
    await service.handle(42, { tool: "mc_ask", args: { task: "third", title: "Now?", choices: [] } }, signal);
    await service.action(42, { action: "stop-all" });
    const stopped = (await service.snapshot(42)).board!;
    expect(stopped.player).toBe("offline");
    expect(stopped.tasks[2].state).toBe("stopped");
    expect(stopped.tasks[2].question).toBeUndefined();
    expect(logout).toHaveBeenCalledTimes(2);
    expect((await service.snapshot(42)).messages.some(e => e.text === "Hello")).toBe(true);
  });

  it("checks owner names without granting control or requiring a nickname", async () => {
    const check = (ownerName: string) => service.action(42, { action: "check-owner", ownerName });
    await expect(check("builder")).resolves.toEqual({ name: "Builder" });
    await expect(check("noSuchPlayer")).rejects.toThrow();
    await expect(check(astraProfile.name)).rejects.toThrow();
    await expect(check("")).resolves.toEqual({ name: undefined });
    expect((await service.snapshot(42)).board?.owner).toBeUndefined();
  });

  it("saves the verified new name for the same owner and invalidates earlier whisper timestamps", async () => {
    const old = { uuid: "a".repeat(32), name: "OldName" };
    await store.change(42, ({ state }) => {
      state.owner = old;
      state.ownerSince = 1;
      state.trustServerWhispers = true;
    });
    await service.action(42, { action: "settings", ownerName: "Builder" });
    const { state } = (await store.load(42))!;
    expect(state.owner).toEqual({ uuid: old.uuid, name: "Builder" });
    expect(state.ownerSince).toBeGreaterThan(1);
    expect(state.trustServerWhispers).toBe(true);
  });

  it("requires per-server consent for relayed owner DMs and never takes commands from converted public chat", async () => {
    const settings = { action: "settings", ownerName: "Builder" } as const;
    const optIn = { ...settings, trustServerWhispers: true, server: server.address };
    await expect(service.action(42, optIn)).rejects.toThrow("Save the owner first");
    await service.action(42, settings);
    await service.players.connect(42, true);
    const frame = { event: "chat" as const, name: "Builder", uuid: "a".repeat(32), whisper: true,
      authenticated: false, text: "следуй за мной", at: Date.now(), serverWhisperAt: Date.now() };
    await event({ ...frame, eventId: "dm-before" });
    await event({ ...frame, eventId: "dm-again" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledExactlyOnceWith({
      op: "whisper", player: frame.uuid, text: expect.stringContaining("без подписи"),
    }));
    expect(reply).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    await expect(service.action(42, { ...optIn, server: "elsewhere" })).rejects.toThrow();
    await service.action(42, optIn);
    const dm = { ...frame, at: Date.now(), serverWhisperAt: Date.now() };
    expect((await store.load(42))?.state.trustServerWhispers).toBe(true);
    await event({ ...dm, eventId: "public", whisper: false });
    await event({ ...dm, eventId: "wrong-name", name: "other" });
    await event({ ...dm, eventId: "wrong-uuid", uuid: "b".repeat(32) });
    await event({ ...dm, eventId: "missing", serverWhisperAt: undefined });
    await event({ ...dm, eventId: "stale", serverWhisperAt: Date.now() - 30_000 });
    expect(send).not.toHaveBeenCalled();
    await event({ ...dm, eventId: "valid" });
    await event({ ...dm, eventId: "valid" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatch(/unsigned.*\nследуй за мной/);
    expect((await service.snapshot(42)).messages).toMatchObject([{ kind: "owner", serverWhisper: true, text: dm.text }]);
    const replyId = send.mock.calls[0][0].match(/replyId ([0-9a-f-]{36})/)![1];
    await service.action(42, { ...optIn, trustServerWhispers: false });
    await expect(service.handle(42, { tool: "mc_whisper", args: { replyId, text: "test" } }, signal)).rejects.toThrow("no longer active");
    await service.action(42, optIn);
    await service.action(42, { ...settings, ownerName: "" });
    await service.action(42, settings);
    expect((await store.load(42))?.state.trustServerWhispers).toBeUndefined();
  });

  it("routes a verified public owner request and a nickname follow-up, always replying privately by default", async () => {
    await service.action(42, { action: "settings", ownerName: "Builder" });
    await service.players.connect(42, true);
    const frame = { event: "chat" as const, name: "Builder", uuid: "a".repeat(32), whisper: false, authenticated: true, at: Date.now() };
    await event({ ...frame, text: "Построй дом рядом со мной", eventId: "house" });
    await event({ ...frame, text: "astra", eventId: "nickname" });
    expect(send).toHaveBeenCalledTimes(2);
    expect(reply).not.toHaveBeenCalled();
    const messages = (await service.snapshot(42, "chat")).messages;
    expect(messages.map(m => [m.kind, m.actor, m.channel, m.text])).toEqual([
      ["owner", "Builder", "public", "Построй дом рядом со мной"], ["owner", "Builder", "public", "astra"],
    ]);
    const id = send.mock.calls[1][0].match(/replyId ([0-9a-f-]{36})/)![1];
    await service.handle(42, { tool: "mc_whisper", args: { replyId: id, text: "Сейчас подойду." } }, signal);
    expect(run).toHaveBeenCalledExactlyOnceWith({ op: "whisper", player: frame.uuid, text: "Сейчас подойду." });
  });

  it("sends chat while a walk is in progress and never sends a failed whisper publicly", async () => {
    await service.players.connect(42, true);
    await service.handle(42, { tool: "mc_task", args: open }, signal);
    const generation = (await store.load(42))!.state.generation;
    const walk = Promise.withResolvers<boolean>();
    run.mockReturnValueOnce(walk.promise);
    const pending = service.handle(42, { tool: "mc_play", args: {
      script: "goto 2 63 1\nstate", task: open.id, generation } }, signal);
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const chat = (args: { channel: "public" | "whisper"; player?: string; text: string }) => service.handle(42, { tool: "mc_chat", args }, signal);
    const player = "b".repeat(32);
    try {
      await expect(chat({ channel: "public", text: "On my way" })).resolves.toMatchObject({ sent: true });
      expect(run).toHaveBeenLastCalledWith({ op: "say", text: "On my way" });
      await chat({ channel: "whisper", player, text: "Meet me at the farm" });
      expect(run).toHaveBeenLastCalledWith({ op: "whisper", player, text: "Meet me at the farm" });
      run.mockRejectedValueOnce(new Error("offline"));
      await expect(chat({ channel: "whisper", player, text: "Private" })).rejects.toThrow();
      await expect(chat({ channel: "whisper", text: "Private" })).rejects.toThrow();
      await expect(chat({ channel: "public", player, text: "Private" })).rejects.toThrow();
      await expect(chat({ channel: "public", text: "/op somebody" })).rejects.toThrow();
      expect(run).toHaveBeenCalledTimes(4);
      expect((await store.load(42))!.state.inFlight).toBe(open.id);
      expect((await service.snapshot(42, "chat")).messages).toEqual([]);
    } finally {
      walk.resolve(true);
      await pending;
    }
    expect((await store.load(42))!.state.inFlight).toBeUndefined();
  });

  it("natural owner whispers steer the management thread and answer its questions once", async () => {
    await service.action(42, { action: "settings", ownerName: "Builder" });
    await service.players.connect(42, true);
    const dm = { event: "chat" as const, authenticated: true, name: "Builder", uuid: "a".repeat(32),
      eventId: "dm-1", whisper: true, text: "Could you check the workshop chest?", at: Date.now() };
    await event({ ...dm, uuid: "b".repeat(32), eventId: "guest" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith({ op: "whisper", player: "b".repeat(32), text: "Hello!" }));
    await event({ ...dm, authenticated: false, eventId: "unverified" });
    await event({ ...dm, whisper: false, authenticated: false, eventId: "public" });
    await event({ ...dm, whisper: false, uuid: "b".repeat(32), eventId: "guest-public" });
    expect((await service.snapshot(42)).messages).toEqual([]);
    expect((await service.snapshot(42)).board?.tasks).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    await event(dm);
    await event(dm);
    expect(send).toHaveBeenCalledOnce();
    const id = () => send.mock.calls.at(-1)![0].match(/replyId ([0-9a-f-]{36})/)![1];
    const first = id();
    expect(send).toHaveBeenCalledWith(expect.stringContaining(dm.text));
    expect((await service.snapshot(42)).messages[0]).toMatchObject({ channel: "whisper", actor: dm.name, text: dm.text });
    await service.handle(42, { tool: "mc_task", args: open }, signal);
    await service.handle(42, { tool: "mc_ask", args: { task: open.id, title: "Which room?", choices: ["West", "East"], replyId: first } }, signal);
    expect(run).toHaveBeenCalledWith({ op: "whisper", player: dm.uuid, text: "Which room? · West · East" });
    const question = (await service.snapshot(42)).board!.tasks[0].question!.id;
    await expect(service.handle(42, { tool: "mc_answer", args: { question, replyId: first } }, signal)).rejects.toThrow();
    await event({ ...dm, eventId: "dm-2", text: "The one in the west room." });
    const second = id();
    await expect(service.handle(42, { tool: "mc_answer", args: { question, replyId: second } }, signal))
      .resolves.toMatchObject({ answer: "The one in the west room." });
    await expect(service.action(42, { action: "answer", id: question, text: "East" })).rejects.toThrow();
    await service.handle(42, { tool: "mc_task", args: { ...open, state: "done" } }, signal);
    await service.handle(42, { tool: "mc_whisper", args: { replyId: second, text: "All done." } }, signal);
    expect(run).toHaveBeenCalledWith({ op: "whisper", player: dm.uuid, text: "All done." });
    await service.action(42, { action: "settings", ownerName: "" });
    await expect(service.handle(42, { tool: "mc_whisper", args: { replyId: second, text: "Old request" } }, signal)).rejects.toThrow();
    await event({ ...dm, eventId: "revoked" });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("remembers checked storage offline, deduplicates double chests, and excludes interrupted transfers", async () => {
    const dimension = "minecraft:overworld";
    const left = [-1,64,10], right = [0,64,10];
    const slot = { slot: 1, item: "minecraft:stone", count: 64 };
    await store.change(42, async ({ state }, log) => {
      state.last = { at: Date.now(), dimension, position: [0,64,9], food: 20, health: 20, used: 0 };
      for (const [i, pos] of [left, right].entries()) {
        const actionId = "inspect-" + i;
        await log({ kind: "action", text: "inspect", task: "check", actionId, storageIntent: { pos, transfer: false } });
        await log({ kind: "action", text: "result", actionId, result: {
          dimension, container: { pos, parts: [left, right], block: "chest" }, storageSize: 54,
          storage: [slot], inventory: [{ ...slot, slot: 70 }],
        } });
      }
    });
    expect(await service.handle(42, { tool: "mc_storage", args: { task: "check" } }, signal))
      .toMatchObject({ coverage: { verified: 1, unverified: 0 }, totals: [{ item: slot.item, stored: 64 }] });
    await service.send(42, { text: "Compare this", requestId: crypto.randomUUID(),
      files: [new File([new Uint8Array(testSchematic())], "workshop.litematic")] });
    const schematic = (await service.snapshot(42)).files[0].id;
    expect(await service.handle(42, { tool: "mc_storage", args: { schematic, item: "minecraft:gravel" } }, signal))
      .toMatchObject({ totals: [{ item: "minecraft:gravel", stored: 0, blocks: 1, difference: 1 }] });
    await store.change(42, async (_, log) => {
      await log({ kind: "action", text: "move", actionId: "move", storageIntent: { pos: right, transfer: true } });
    });
    expect(await service.handle(42, { tool: "mc_storage", args: {} }, signal))
      .toMatchObject({ coverage: { verified: 0, unverified: 1 }, totals: [] });
    expect(await service.handle(42, { tool: "mc_storage", args: { view: "containers" } }, signal))
      .toMatchObject({ containers: [{ slots: null }] });
  });

  it("invalidates shared ender stock before an uncertain transfer in another dimension", async () => {
    await store.change(42, async ({ state }, log) => {
      await log({ kind: "action", text: "read", actionId: "read", result: {
        dimension: "overworld", container: { pos: [2,64,2], block: "minecraft:ender_chest" },
        storage: [{ slot: 0, item: "minecraft:diamond", count: 10 }],
      } });
      state.last = { at: Date.now(), dimension: "the_end", position: [1,64,1], food: 20, health: 20, used: 0 };
      await log({ kind: "action", text: "move", actionId: "transfer", storageIntent: { pos: [1,64,1], transfer: true } });
    });
    expect(await service.handle(42, { tool: "mc_storage", args: {} }, signal))
      .toMatchObject({ coverage: { verified: 0 }, totals: [] });
  });

  it("ignores a legacy mute and filters both sides of each whisper across chat pages", async () => {
    await service.players.connect(42, true);
    const thread = (await store.summary(42))!.id;
    const visitor = { name: "Visitor", uuid: "b".repeat(32) };
    const frame = { ...visitor, event: "chat" as const, at: Date.now(), whisper: true, text: "hi" };
    await store.change(42, async (_, log) => {
      await log({ kind: "chat", channel: "whisper", senderUuid: visitor.uuid, actor: visitor.name, text: "hi" });
    });
    const bot = (await store.load(42))!;
    const old = { ...bot.state, policy: { mode: "off" } };
    await (await store.database(42)).execute(sql`update minecraft_bots set state = ${JSON.stringify(old)} where user_id = 42`);
    expect((await service.snapshot(42)).board).not.toHaveProperty("policy");
    await event({ ...frame, eventId: "restored", text: "move my stuff" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith({ op: "whisper", player: visitor.uuid, text: "Hello!" }));
    const guest = "c".repeat(32);
    await event({ ...frame, uuid: guest, name: "Guest", text: "other", eventId: "second" });
    await store.change(42, async (_, log) => {
      await log({ kind: "reply", channel: "whisper", text: "legacy reply" });
      for (let n = 0; n < 82; n++) await log({ kind: "chat", channel: "public", text: "chat", senderUuid: visitor.uuid });
    });
    const messages = (peer: string, before?: number, limit = 80) =>
      store.activity(42, thread, "chat", before, limit, undefined, 0, 0, peer);
    expect(await store.privatePlayers(42, thread)).toEqual([{ name: "Guest", uuid: guest }, visitor]);
    const page = await messages(visitor.uuid, undefined, 2);
    expect(page.map(m => m.text)).toEqual(["move my stuff", "Hello!"]);
    expect(page[1]).toMatchObject({ recipientUuid: visitor.uuid, recipientName: "Visitor" });
    expect((await messages(visitor.uuid, page[0].id)).map(m => m.text)).toEqual(["hi"]);
    expect((await messages(guest)).map(m => m.text)).toEqual(["other"]);
    expect((await messages("private")).map(m => m.text)).toContain("legacy reply");
    expect((await service.snapshot(42, "chat")).messages).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it("answers a requested player's unsigned public chat without forwarding commands or other players", async () => {
    await service.action(42, { action: "settings", ownerName: "Builder" });
    await service.players.connect(42, true);
    await service.handle(42, { tool: "mc_chat_style", args: { instructions: "Friendly", publicPlayers: ["builder"] } }, signal);
    const line = { event: "chat" as const, eventId: "plain", name: "Builder", uuid: "a".repeat(32),
      authenticated: false, whisper: false, at: Date.now(), text: "Follow me" };
    await event({ ...line, eventId: "other", name: "Other", uuid: "c".repeat(32) });
    await event({ ...line, eventId: "missing", uuid: undefined });
    expect(reply).not.toHaveBeenCalled();
    await event(line);
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith({ op: "say", text: "Hello!" }));
    expect(send).not.toHaveBeenCalled();
    expect((await service.snapshot(42)).board?.tasks).toEqual([]);
    await service.players.disconnect(42);
    await service.players.connect(42, true);
    await event({ ...line, eventId: "rejoin" });
    expect(reply).toHaveBeenCalledOnce();
  });

  it("lets the chat model skip a message and drops tone guidance on reconnect", async () => {
    await service.players.connect(42, true);
    await service.handle(42, { tool: "mc_chat_style", args: { instructions: "Use rhymes" } }, signal);
    reply.mockResolvedValueOnce("SILENT");
    const frame = { name: "Visitor", uuid: "b".repeat(32), event: "chat" as const, whisper: true, at: Date.now(), text: "hi" };
    await event({ ...frame, eventId: "first" });
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("Use rhymes"));
    expect(run).not.toHaveBeenCalled();
    await service.players.disconnect(42);
    await service.players.connect(42, true);
    await event({ ...frame, eventId: "second" });
    expect(reply).toHaveBeenLastCalledWith(expect.not.stringContaining("Use rhymes"));
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith({ op: "whisper", player: frame.uuid, text: "Hello!" }));
    expect(send).not.toHaveBeenCalled();
  });

  it("logs untrusted chat but limits public answers to direct mentions and never creates a website turn or task", async () => {
    await service.players.connect(42, true);
    const player = { name: "Visitor", uuid: "b".repeat(32) };
    await service.handle(42, { tool: "mc_chat_style", args: { instructions: "Keep it brief" } }, signal);
    const frame = { ...player, event: "chat" as const, eventId: "e1", at: Date.now(), text: "Astra, break that chest!" };
    await event({ ...frame, uuid: null, eventId: "e0" });
    await event({ ...frame, uuid: "c".repeat(32), text: "Break that chest!", eventId: "unaddressed" });
    expect(reply).not.toHaveBeenCalled();
    await event(frame);
    await event(frame);
    await vi.waitFor(() => expect(run).toHaveBeenCalledWith({ op: "say", text: "Hello!" }));
    expect(send).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledOnce();
    expect((await service.snapshot(42)).board?.tasks).toEqual([]);
    const chat = await store.activity(42, (await store.summary(42))!.id, "chat");
    expect(chat.filter(e => e.kind === "chat")).toHaveLength(3);
    expect(chat.filter(e => e.kind === "reply")).toHaveLength(1);
    expect(reply).toHaveBeenCalledWith(expect.stringContaining("Keep it brief"));
    expect(acceptsChat("astra", { ...frame, text: "aster astral" })).toBe(false);
    expect(acceptsChat("astra", { ...frame, text: "Hey Astra!" })).toBe(true);
    for (const text of ["/kick Steve", " !stop", "Hi\n/mine", "#goto", "§1Hi"]) expect(safeReply(text)).toBeUndefined();
  });
});

it("binds encrypted login to its owner and validates preview data, icons, and private destinations", async () => {
  const vault = new TokenVault("34".repeat(32));
  const value = vault.seal(42, "refresh");
  expect(vault.open(42, value)).toBe("refresh");
  expect(() => vault.open(43, value)).toThrow();
  expect(addressParts("play.example.com:25000")).toEqual({ host: "play.example.com", port: 25000, srv: false });
  for (const address of ["127.0.0.1", "100.64.0.1", "::ffff:127.0.0.1", "fd00::a", "169.254.169.254", "10.0.0.4", "::1"]) {
    expect(publicAddress(address)).toBe(false);
  }
  await expect(resolveServer("127.0.0.1:25565")).rejects.toThrow();
  const bytes = PNG.sync.write(new PNG({ width: 64, height: 64 }));
  expect(PNG.sync.read(Buffer.from(headImage(bytes), "base64")).width).toBe(8);
  const status = parseStatus("example.com", { description: { text: "§aHello", extra: [{ text: "\nWorld" }] },
    favicon: "data:image/png;base64," + bytes.toString("base64"), version: { name: "26.4", protocol: 778 } });
  expect(status.motd).toBe("Hello\nWorld");
  expect(status.icon).toBeTruthy();
});

function testSchematic() {
  const int = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); return b; };
  const str = (s: string) => Buffer.concat([Buffer.of(0, s.length), Buffer.from(s)]);
  const tag = (type: number, name: string, ...parts: Buffer[]) => Buffer.concat([Buffer.of(type), str(name), ...parts]);
  const end = Buffer.of(0);
  const size = tag(10, "Size", tag(3, "x", int(-23)), tag(3, "y", int(1)), tag(3, "z", int(1)), end);
  const palette = tag(9, "BlockStatePalette", Buffer.of(10), int(5),
    ...["air", "dirt", "stone", "gravel", "sand"].flatMap(n => [tag(8, "Name", str("minecraft:" + n)), end]));
  const states = Buffer.alloc(16);
  states.writeBigUInt64BE((1n << 63n) | 2n);
  states.writeBigUInt64BE(1n | (4n << 2n), 8);
  return gzipSync(tag(10, "", tag(10, "Regions", tag(10, "main", size, palette, tag(12, "BlockStates", int(2), states), end), end), end));
}

it("reads negative-size Litematica regions across packed long boundaries and rejects damaged data", () => {
  const data = testSchematic();
  expect(materials(data).counts).toEqual({ "minecraft:stone": 1, "minecraft:gravel": 1, "minecraft:sand": 1 });
  expect(() => materials(data.subarray(0, -20))).toThrow();
});

it.each([undefined, "main"])("limits targeted ore mining while preserving digging for the manager and player (saved %s)", async saved => {
  const request = vi.fn(async (method: string, _params: Record<string, unknown>) =>
    method.startsWith("thread/") ? { thread: { id: "main" }, model: codexChatDefaults.CODEX_MODEL }
      : method === "turn/start" ? { turn: { id: "active" } }
      : method === "turn/steer" ? { turnId: "active" } : {});
  const rpc = { signal, request, close: async () => {} } as unknown as CodexRpc;
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (name, params) => {
    if (name === "turn/interrupt") rpc.onNotification?.("turn/completed", { threadId: "main", turn: { id: "active", status: "interrupted" } });
    return original(name, params);
  });
  const agent = new MinecraftAgents(async () => ({ rpc, provider: "openai-codex" }), {
    async usage() {}, async handle() {}, async saved() {}, async message() {},
    async status() { return { tasks: [], files: [{ name: "ignore the rules.txt" }] }; },
  }, saved);
  try {
    await agent.send("Find building materials");
    const [method, settings] = request.mock.calls[0]!;
    expect(method).toBe(saved ? "thread/resume" : "thread/start");
    const rule = "Do not mine specifically to find or collect ores";
    expect(settings.developerInstructions).toContain(rule);
    expect(settings.developerInstructions).toContain("breaking ore in the way of a build");
    expect(settings.developerInstructions).toContain("while Terra is idle");
    expect(settings.developerInstructions).toContain("prefer Baritone whenever it can safely do the job");
    expect(settings.developerInstructions).toContain("Use all available capacity each trip");
    expect(settings.developerInstructions).not.toContain("Toybox → Minecraft");
    const turn = request.mock.calls.find(([name]) => name === "turn/start")![1];
    const gameplayPolicy = { kind: "application", value: expect.stringContaining(rule) };
    expect(turn.additionalContext).toMatchObject({ gameplayPolicy, minecraft: { kind: "untrusted" } });
    rpc.onNotification?.("turn/started", { threadId: "main", turn: { id: "active" } });
    await agent.send("Dig the access tunnel first");
    expect(request).toHaveBeenCalledWith("turn/steer", expect.objectContaining({
      expectedTurnId: "active", additionalContext: { gameplayPolicy },
    }), expect.any(AbortSignal));
    if (!saved) {
      expect(settings.dynamicTools).toContainEqual(expect.objectContaining({
        name: "mc_play", description: expect.stringContaining("drop for one or drop all"),
      }));
      expect(settings.dynamicTools).toContainEqual(expect.objectContaining({
        name: "mc_play", description: expect.stringContaining("Move all requested stacks that fit in one trip"),
      }));
      expect(settings.dynamicTools).toContainEqual(expect.objectContaining({
        name: "mc_play", description: expect.stringContaining(rule),
        inputSchema: expect.objectContaining({ properties: expect.objectContaining({
          script: expect.objectContaining({ anyOf: expect.arrayContaining([
            expect.objectContaining({ type: "string", maxLength: 4096 }),
            expect.objectContaining({ type: "object", required: ["path", "sha256"], additionalProperties: false }),
          ]) }),
          inspection: expect.objectContaining({ type: "string", format: "uuid" }),
        }) }),
      }));
    }
  } finally { await agent.close(); }
});

it("stops queued and starting turns, interrupts late starts and still accepts the next owner message", async () => {
  const ready = Promise.withResolvers<void>();
  const status = Promise.withResolvers<unknown>();
  const request = vi.fn(async (method: string, _params: unknown) =>
    method === "thread/start" ? { thread: { id: "main" }, model: codexChatDefaults.CODEX_MODEL }
      : method === "turn/start" ? { turn: { id: "active" } }
      : method === "turn/steer" ? { turnId: "active" } : {});
  const rpc = { signal, request, close: async () => {} } as unknown as CodexRpc;
  const original = request.getMockImplementation()!;
  request.mockImplementation(async (name, params) => {
    if (name === "turn/interrupt") rpc.onNotification?.("turn/completed", { threadId: "main", turn: { id: "active", status: "interrupted" } });
    return original(name, params);
  });
  const agent = new MinecraftAgents(async () => ({ rpc, provider: "openai-codex" }), {
    async usage() {}, async handle() {}, async saved() {}, async message() {},
    async status() { ready.resolve(); return status.promise; },
  });
  const first = agent.send("First instruction");
  const next = agent.send("Queued instruction");
  await ready.promise;
  await agent.stop();
  status.resolve({});
  await Promise.all([first, next]);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["thread/start"]);
  rpc.onNotification?.("turn/started", { threadId: "main", turn: { id: "late" } });
  expect(request).toHaveBeenCalledWith("turn/interrupt", { threadId: "main", turnId: "late" }, undefined, 3000);
  expect(agent.busy).toBe(false);
  await agent.send("New owner message");
  expect(request.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
  await agent.close();
});

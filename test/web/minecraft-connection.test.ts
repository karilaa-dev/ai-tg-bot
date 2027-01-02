import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModalClient, NotFoundError, Sandbox, Volume } from "modal";
import { PNG } from "pngjs";
import { afterEach, expect, it, vi } from "vitest";
import { RUNNER, SdkMachine } from "../../src/modal/client.js";
import { loadTestConfig } from "../../src/config.js";
import { MinecraftAuth, TokenVault } from "../../src/minecraft/account.js";
import { connectPlayer, ModalPlayers, PlayerGone, PlayerNotReady, type Frame } from "../../src/minecraft/modal.js";
import { MinecraftSetup } from "../../src/minecraft/setup.js";
import { MinecraftStore, fresh, type Bot } from "../../src/minecraft/store.js";
import { astraProfile } from "../helpers/minecraft.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const server = { address: "8.8.8.8:25565", motd: "Test", protocol: 779, version: "26.4.1" };
const link = { code: "CODE", device: "device", url: "https://www.microsoft.com/link", expiresAt: Date.now() + 600000, interval: 5 };
async function database() {
  const root = await mkdtemp(join(tmpdir(), "mc-auth-"));
  const store = new MinecraftStore(root, 1024);
  cleanups.push(async () => { await store.close(); await rm(root, { recursive: true, force: true }); });
  return { store, vault: new TokenVault(randomBytes(32).toString("hex")) };
}

it("completes Microsoft device sign-in, exchanges Xbox tokens, then rotates the encrypted refresh token on reconnect", async () => {
  const { store, vault } = await database();
  const auth = new MinecraftAuth();
  const skin = new PNG({ width: 64, height: 64 });
  const profiles = ["astra", "new_name"];
  const hash = "0".repeat(64);
  const requests: [string, RequestInit][] = [];
  let tokenAttempts = 0;
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    requests.push([url, options]);
    switch (url) {
      case "https://login.live.com/oauth20_connect.srf":
        return Response.json({ user_code: link.code, device_code: link.device, verification_uri: link.url, interval: 1, expires_in: 900 });
      case "https://login.live.com/oauth20_token.srf?client_id=00000000441cc96b":
      case "https://login.live.com/oauth20_token.srf":
        if (!tokenAttempts++) return Response.json({ error: "authorization_pending" }, { status: 400 });
        return Response.json({ access_token: "access", refresh_token: "rotated-" + tokenAttempts });
      case "https://user.auth.xboxlive.com/user/authenticate": return Response.json({ Token: "xbox" });
      case "https://xsts.auth.xboxlive.com/xsts/authorize": return Response.json({ Token: "xsts", DisplayClaims: { xui: [{ uhs: "hash" }] } });
      case "https://api.minecraftservices.com/authentication/login_with_xbox": return Response.json({ access_token: "game" });
      case "https://api.minecraftservices.com/minecraft/profile":
        return Response.json({ id: astraProfile.uuid, name: profiles.shift(),
          skins: [{ state: "ACTIVE", url: "http://textures.minecraft.net/texture/" + hash }] });
      case "https://textures.minecraft.net/texture/" + hash: return new Response(new Uint8Array(PNG.sync.write(skin)));
      default: throw new Error("Unexpected request");
    }
  });
  const start = auth.start.bind(auth);
  vi.spyOn(auth, "start").mockImplementation(async signal => {
    const flow = await start(signal);
    expect(flow.interval).toBe(5000);
    return { ...flow, interval: 5 };
  });
  const setup = new MinecraftSetup(store, auth, vault, async () => server);
  cleanups.push(async () => setup.close());
  const publicLink = await setup.start(42);
  expect(publicLink).toEqual({ code: link.code, url: link.url, expiresAt: expect.any(Number) });
  await vi.waitFor(async () => expect((await store.load(42))?.profile.head).toBeTruthy());
  expect((requests[0][1].body as URLSearchParams).get("scope")).toBe("service::user.auth.xboxlive.com::MBI_SSL");
  expect((requests[1][1].body as URLSearchParams).get("device_code")).toBe("device");
  expect(JSON.parse(String(requests[3][1].body)).Properties.RpsTicket).toBe("access");
  expect(JSON.parse(String(requests[4][1].body)).Properties.UserTokens).toEqual(["xbox"]);
  expect(JSON.parse(String(requests[5][1].body)).identityToken).toBe("XBL3.0 x=hash;xsts");
  expect(requests[6][1].headers).toEqual({ Authorization: "Bearer game" });
  await setup.confirm(42, (await setup.preview(42, server.address)).key);
  const bot = (await store.load(42))!;
  expect(vault.open(42, bot.credential)).toBe("rotated-2");
  expect(await setup.token(bot)).toBe("game");
  expect((requests[8][1].body as URLSearchParams).get("refresh_token")).toBe("rotated-2");
  expect(requests.every(([, options]) => options.redirect === "error")).toBe(true);
  const updated = (await store.load(42))!;
  expect(updated.credential).not.toBe("rotated-3");
  expect(vault.open(42, updated.credential)).toBe("rotated-3");
  expect(updated.profile).toMatchObject({ name: "new_name", head: bot.profile.head });
  expect((await store.summary(42))?.title).toBe("new_name");
});

it("ignores late device codes and never returns a game session after unlink", async () => {
  const { store, vault } = await database();
  const flow = Promise.withResolvers<typeof link>();
  const session = Promise.withResolvers<{ profile: typeof astraProfile; token: string }>();
  const auth = {
    start: () => flow.promise,
    exchange: vi.fn(async () => ({ access: "new-access", refresh: "new-refresh" })),
    session: vi.fn(() => session.promise),
  };
  const setup = new MinecraftSetup(store, auth, vault);
  const pending = setup.start(42);
  setup.cancel(42);
  flow.resolve(link);
  await expect(pending).rejects.toThrow("cancelled");
  expect(setup.pending(42).link).toBeUndefined();
  expect(auth.exchange).not.toHaveBeenCalled();
  await store.link(42, astraProfile, vault.seal(42, "refresh"));
  await store.confirm(42, astraProfile.uuid, server);
  const connecting = setup.token((await store.load(42))!);
  await vi.waitFor(() => expect(auth.session).toHaveBeenCalledOnce());
  expect(vault.open(42, (await store.load(42))!.credential)).toBe("new-refresh");
  await setup.unlink(42);
  session.resolve({ profile: astraProfile, token: "game" });
  await expect(connecting).rejects.toThrow("Account changed");
  expect((await store.load(42))!.credential).toBe("");
});

it("verifies the optional Java owner on preview and persists the canonical username and UUID", async () => {
  const { store, vault } = await database();
  await store.link(42, astraProfile, vault.seal(42, "refresh"));
  const owner = { name: "Owner", uuid: "a".repeat(32) };
  const lookup = vi.fn(async (url: string) => {
    const endpoint = "https://api.minecraftservices.com/minecraft/profile/lookup/name/";
    if (url === endpoint + "owner") return Response.json({ name: owner.name, id: owner.uuid.toUpperCase() });
    if (url === endpoint + "alias") return Response.json({ name: "Alias", id: astraProfile.uuid });
    return Response.json({}, { status: 404 });
  });
  vi.stubGlobal("fetch", lookup);
  const ping = vi.fn(async () => server);
  const setup = new MinecraftSetup(store, new MinecraftAuth(), vault, ping);
  await expect(setup.preview(42, server.address, "invalid name")).rejects.toThrow("Java username");
  expect(lookup).not.toHaveBeenCalled();
  await expect(setup.preview(42, server.address, "alias")).rejects.toThrow("different Java account");
  await expect(setup.preview(42, server.address, "unknown")).rejects.toThrow("verify that Java account");
  expect(ping).not.toHaveBeenCalled();
  const preview = await setup.preview(42, server.address, " owner ");
  expect(preview.owner).toEqual(owner);
  await setup.confirm(42, preview.key);
  expect((await store.load(42))!.state.owner).toEqual(owner);
  expect(lookup).toHaveBeenCalledTimes(3);
});

it("accepts a blank or omitted owner without a Minecraft profile lookup", async () => {
  const { store, vault } = await database();
  await store.link(42, astraProfile, vault.seal(42, "refresh"));
  const lookup = vi.fn();
  vi.stubGlobal("fetch", lookup);
  const setup = new MinecraftSetup(store, new MinecraftAuth(), vault, async () => server);
  expect(await setup.resolveOwner(42)).toBeUndefined();
  expect((await setup.preview(42, server.address, "   ")).owner).toBeUndefined();
  const preview = await setup.preview(42, server.address);
  expect(preview.owner).toBeUndefined();
  await setup.confirm(42, preview.key);
  expect((await store.load(42))!.state.owner).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});

function transport() {
  let output!: ReadableStreamDefaultController<Uint8Array>;
  const writes: Record<string, unknown>[] = [];
  const proc = {
    stdin: new WritableStream<Uint8Array>({ write: data => { writes.push(JSON.parse(Buffer.from(data).toString())); } }),
    stdout: new ReadableStream<Uint8Array>({ start: controller => { output = controller; } }),
    stderr: new ReadableStream<Uint8Array>({ start: controller => controller.close() }),
    wait: async () => 0,
  };
  const emit = (frame: Frame) => output.enqueue(Buffer.from(JSON.stringify(frame) + "\n"));
  return { proc, writes, emit, end: () => output.close() };
}

it.each([778, 779])("launches Horizon for protocol %i without login arguments and validates tags on reattach", async protocol => {
  const config = loadTestConfig({ MINECRAFT_IMAGE_ID: "im-test" });
  const sdk = new ModalClient({ tokenId: "ak-synthetic", tokenSecret: "as-synthetic", environment: "test" });
  const { store } = await database();
  const volumes = { getVolume: vi.fn() };
  const provider = new ModalPlayers(config, store, volumes, sdk);
  cleanups.push(async () => provider.close());
  await store.link(42, astraProfile, "encrypted");
  await store.confirm(42, astraProfile.uuid, { ...server, protocol });
  await store.change(42, ({ state }) => { state.session = "session"; state.player = "joining"; });
  const bot = (await store.load(42))!;
  const volume = vi.spyOn(sdk.volumes, "fromName").mockResolvedValue(new Volume("vo-test"));
  const create = vi.fn(async (_request: unknown) => ({ sandboxId: "sb-test", tunnels: [] }));
  Object.assign(sdk.cpClient, { imageFromId: async (req: object) => req, sandboxCreateV2: create });
  vi.spyOn(sdk.apps, "fromName").mockResolvedValue({ appId: "ap-test" } as never);
  const first = transport();
  const second = transport();
  const exec = vi.spyOn(Sandbox.prototype, "exec").mockResolvedValueOnce(first.proc as never).mockResolvedValueOnce(second.proc as never);
  const open = provider.open(bot, "game-token", async () => {}, vi.fn());
  first.emit({ event: "attached", runtime: "horizon-7", login: true });
  first.emit({ event: "ready", uuid: astraProfile.uuid });
  const player = await open;
  await store.change(42, ({ state }) => { state.player = "online"; });
  const saved = (await store.load(42))!;
  const folder = saved.state.workspace!.id;
  expect(create.mock.calls[0][0]).toMatchObject({
    secretSources: [],
    tags: expect.arrayContaining([{ tagName: "runtime", tagValue: "horizon-7" }, { tagName: "bot", tagValue: bot.thread }, { tagName: "session", tagValue: "session" }, { tagName: "volume", tagValue: "mc-" + bot.thread }]),
    definition: { entrypointArgs: ["node", "/opt/horizon/relay.mjs", String(protocol)], runtime: "vm",
      name: "mc-" + astraProfile.uuid, timeoutSecs: 86400, includeOidcIdentityToken: false,
      resources: { milliCpu: 125, milliCpuMax: 2000, memoryMb: 128, memoryMbMax: 1024 },
      volumeMounts: [{ volumeId: "vo-test", mountPath: "/workspace", readOnly: false }] },
  });
  expect(volume).toHaveBeenCalledExactlyOnceWith("mc-" + folder, { version: 2, createIfMissing: true });
  expect(volumes.getVolume).not.toHaveBeenCalled();
  expect(JSON.stringify(create.mock.calls)).not.toContain("game-token");
  expect(first.writes).toEqual([expect.objectContaining({ token: "game-token", socket: server.address, uuid: bot.profile.uuid })]);
  player.detach();
  first.end();
  const vm = exec.mock.contexts[0] as Sandbox;
  const tags = vi.spyOn(vm, "getTags").mockResolvedValue({ session: "session", bot: bot.thread!, runtime: "horizon-7", workspace: folder });
  vi.spyOn(sdk.sandboxes, "fromName").mockResolvedValue(vm);
  const recovery = provider.open(saved, undefined, async () => {}, vi.fn());
  second.emit({ event: "attached", runtime: "horizon-7", login: false });
  second.emit({ event: "ready", uuid: astraProfile.uuid });
  const restored = await recovery;
  expect(second.writes).toEqual([]);
  const until = Date.now() + 30 * 60_000;
  restored.setIdleDeadline!(until);
  restored.setIdleDeadline!(until);
  restored.setIdleDeadline!(null);
  await vi.waitFor(() => expect(second.writes).toEqual([{ idleUntil: until }, { idleUntil: null }]));
  expect(create).toHaveBeenCalledOnce();
  const run = vi.spyOn(SdkMachine.prototype, "run").mockImplementation(async argv => ({
    exitCode: 0, stderr: "", stdout: Buffer.from(argv.includes("command") ?
      JSON.stringify({ exitCode: 0, timedOut: false, stdout: "b2s=", stderr: "" }) : ""),
  }));
  const scope = { userId: 42, threadId: bot.thread!, session: "session", signal: new AbortController().signal };
  for (const command of ["mkdir workshop", "ls workshop"]) {
    const output = await provider.workspace(scope, computer => computer.execute(command, 5_000, 512));
    expect(output.stdout).toBe("ok");
    expect(output).not.toHaveProperty("threadFiles");
  }
  expect(run.mock.calls.filter(([args]) => args.includes("initialize"))).toHaveLength(1);
  expect(run.mock.calls.filter(([args]) => args[0] === "sync")).toHaveLength(3);
  for (const [args] of run.mock.calls.filter(([args]) => args.includes("command")))
    expect(args.slice(0, 9)).toEqual(["/usr/bin/unshare", "--net", "--", ...RUNNER, "command", bot.thread, folder]);
  expect(create).toHaveBeenCalledOnce();
  const operation = vi.fn();
  tags.mockResolvedValueOnce({ session: "session", bot: bot.thread!, runtime: "horizon-7", workspace: "wrong" });
  await expect(provider.workspace(scope, operation)).rejects.toBeInstanceOf(PlayerGone);
  await expect(provider.workspace({ ...scope, session: "other" }, operation)).rejects.toBeInstanceOf(PlayerGone);
  await expect(provider.workspace({ ...scope, signal: AbortSignal.abort() }, operation)).rejects.toThrow();
  expect(operation).not.toHaveBeenCalled();
  restored.detach();
  second.end();
  const stop = vi.spyOn(vm, "terminate").mockResolvedValue(undefined as never);
  tags.mockResolvedValueOnce({ session: "session", bot: "other-thread" });
  await expect(provider.open(bot, undefined, async () => {}, vi.fn())).rejects.toBeInstanceOf(PlayerGone);
  expect(stop).not.toHaveBeenCalled();
  tags.mockResolvedValueOnce({ session: "session", bot: bot.thread!, runtime: "horizon" });
  await expect(provider.open(bot, undefined, async () => {}, vi.fn())).rejects.toBeInstanceOf(PlayerGone);
  expect(stop).toHaveBeenCalledExactlyOnceWith({ wait: true });
  tags.mockRejectedValueOnce(new NotFoundError("gone"));
  await expect(provider.open(bot, undefined, async () => {}, vi.fn())).rejects.toBeInstanceOf(PlayerGone);
  expect(exec.mock.calls.map(([command]) => command)).toEqual(Array(2).fill(["node", "/opt/horizon/relay.mjs", "attach"]));
});

it.each([true, false])("rejects an old relay before login or replay (login %s)", async login => {
  const { proc, emit, writes } = transport();
  const vm = { detach: vi.fn(), terminate: vi.fn(async () => {}) };
  const event = vi.fn();
  const connecting = connectPlayer(vm, proc, astraProfile.uuid, login ? async () => ({ token: "test" }) : undefined, event, vi.fn());
  emit({ event: "attached", login });
  emit({ event: "ready", uuid: astraProfile.uuid });
  await expect(connecting).rejects.toBeInstanceOf(login ? PlayerNotReady : PlayerGone);
  expect(writes).toEqual([]);
  expect(event).not.toHaveBeenCalled();
  if (!login) expect(vm.terminate).toHaveBeenCalledExactlyOnceWith({ wait: true });
});

it("acknowledges only persisted frames and reports control loss before rejecting active commands", async () => {
  const { proc, emit, writes, end } = transport();
  const persist = Promise.withResolvers<void>();
  const actions: string[] = [];
  const vm = { detach: vi.fn(), terminate: vi.fn() };
  const event = vi.fn(async () => persist.promise);
  const connecting = connectPlayer(vm, proc, astraProfile.uuid, undefined, event, () => actions.push("lost"));
  emit({ event: "attached", runtime: "horizon-7", login: false });
  emit({ event: "ready", uuid: astraProfile.uuid });
  const player = await connecting;
  emit({ event: "chat", eventId: "chat", text: "hello", authenticated: true });
  await vi.waitFor(() => expect(event).toHaveBeenCalledWith(expect.objectContaining({ authenticated: true })));
  expect(writes).toEqual([]);
  persist.resolve();
  await vi.waitFor(() => expect(writes).toEqual([{ ack: "chat" }]));
  const script = "goto 8 64 12\ninteract 9 64 12\nscreen";
  const action = player.run({ op: "script", script }).catch(() => actions.push("failed"));
  await vi.waitFor(() => expect(writes).toEqual([{ ack: "chat" }, { id: expect.any(String), op: "script", script }]));
  end();
  await action;
  player.detach();
  expect(vm.detach).toHaveBeenCalledOnce();
  expect(actions).toEqual(["lost", "failed"]);
});

it.each(["acknowledged", "late", "missing", "closed stream"])("waits for Modal termination on logout (%s)", async reply => {
  const { proc, emit, writes, end } = transport();
  const stopped = Promise.withResolvers<void>();
  const vm = { detach: vi.fn(), terminate: vi.fn(() => stopped.promise) };
  const lost = vi.fn();
  const connecting = connectPlayer(vm, proc, astraProfile.uuid, undefined, async () => {}, lost);
  emit({ event: "attached", runtime: "horizon-7", login: false });
  emit({ event: "ready", uuid: astraProfile.uuid });
  const player = await connecting;
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const logout = player.logout();
  await vi.waitFor(() => expect(writes).toEqual([{ op: "logout", id: expect.any(String) }]), { interval: 5 });
  expect(timeout).toHaveBeenCalledWith(5000);
  expect(vm.terminate).not.toHaveBeenCalled();
  const confirm = () => emit({ id: String(writes[0].id), result: { loggedOut: true }, eventId: "bye" });
  if (reply === "acknowledged") confirm();
  else if (reply === "closed stream") end();
  else deadline.abort(new DOMException("Logout timed out", "TimeoutError"));
  await vi.waitFor(() => expect(vm.terminate).toHaveBeenCalledExactlyOnceWith({ wait: true }), { interval: 5 });
  if (reply === "late") confirm();
  expect(vm.detach).not.toHaveBeenCalled();
  stopped.resolve();
  await logout;
  expect(vm.detach).toHaveBeenCalledOnce();
  expect(lost).not.toHaveBeenCalled();
  if (reply === "acknowledged") expect(writes.at(-1)).toEqual({ ack: "bye" });
  else expect(writes).toHaveLength(1);
  if (reply !== "closed stream" && reply !== "late") end();
});

it("terminates a detached VM only when its player session and thread still match", async () => {
  const config = loadTestConfig({});
  const sdk = new ModalClient({ tokenId: "ak-synthetic", tokenSecret: "as-synthetic", environment: "test" });
  const { store } = await database();
  const provider = new ModalPlayers(config, store, { getVolume: vi.fn() }, sdk);
  cleanups.push(async () => provider.close());
  const bot: Bot = { user: 42, profile: astraProfile, server, credential: "encrypted", thread: "thread",
    state: { ...fresh(), player: "disconnecting", session: "expired" } };
  const lookup = vi.spyOn(sdk.sandboxes, "fromName").mockRejectedValue(new Error("Unexpected VM lookup"));
  function sandbox(thread: string, session: string) {
    const vm = { getTags: async () => ({ bot: thread, session }), terminate: vi.fn(async () => {}), detach: vi.fn() };
    lookup.mockResolvedValueOnce(vm as never);
    return vm;
  }
  for (const other of [sandbox("other", "expired"), sandbox("thread", "new")]) {
    await provider.terminate(bot);
    expect(other.terminate).not.toHaveBeenCalled();
    expect(other.detach).toHaveBeenCalledOnce();
  }
  const failed = sandbox("thread", "expired");
  failed.terminate.mockRejectedValueOnce(new Error("Temporary failure"));
  await expect(provider.terminate(bot)).rejects.toThrow("Temporary failure");
  expect(failed.detach).toHaveBeenCalledOnce();

  const retry = sandbox("thread", "expired");
  await provider.terminate(bot);
  expect(lookup).toHaveBeenLastCalledWith(config.MODAL_APP_NAME, "mc-" + astraProfile.uuid);
  expect(retry.terminate).toHaveBeenCalledExactlyOnceWith({ wait: true });
  expect(retry.detach).toHaveBeenCalledOnce();
  lookup.mockRejectedValueOnce(new NotFoundError("already stopped"));
  await expect(provider.terminate(bot)).resolves.toBeUndefined();
});

it("reports a missing runtime before provisioning a player or trying to build one during login", async () => {
  const config = loadTestConfig({ MINECRAFT_IMAGE_ID_FILE: join(tmpdir(), crypto.randomUUID()) });
  const sdk = new ModalClient({ tokenId: "ak-synthetic", tokenSecret: "as-synthetic", environment: "test" });
  const { store } = await database();
  const provider = new ModalPlayers(config, store, { getVolume: vi.fn() }, sdk);
  cleanups.push(async () => provider.close());
  const create = vi.fn();
  Object.assign(sdk.cpClient, { sandboxCreateV2: create });
  await store.link(42, astraProfile, "encrypted");
  await store.confirm(42, astraProfile.uuid, server);
  await store.change(42, ({ state }) => { state.session = "session"; state.player = "joining"; });
  const bot = (await store.load(42))!;
  await expect(provider.open(bot, "test-token", async () => {}, vi.fn())).rejects.toBeInstanceOf(PlayerNotReady);
  expect(create).not.toHaveBeenCalled();
});

async function playerFixture() {
  const { store } = await database();
  const config = loadTestConfig({ MINECRAFT_IMAGE_ID: "im-test" });
  const sdk = new ModalClient({ tokenId: "ak-synthetic", tokenSecret: "as-synthetic", environment: "test" });
  const row = { volume_id: "vo-old", volume_name: "tg-test", app_name: config.MODAL_APP_NAME,
    deployment_id: config.SANDBOX_DEPLOYMENT_ID, user_id: 42 };
  const volumes = { getVolume: vi.fn<() => Promise<typeof row | undefined>>(async () => row) };
  const provider = new ModalPlayers(config, store, volumes, sdk);
  cleanups.push(async () => provider.close());
  await store.link(42, astraProfile, "encrypted");
  await store.confirm(42, astraProfile.uuid, server);
  const threadId = (await store.load(42))!.thread!;
  const create = vi.fn(async (_request: unknown) => ({ sandboxId: "sb-test", tunnels: [] }));
  Object.assign(sdk.cpClient, { imageFromId: async (req: object) => req, sandboxCreateV2: create });
  vi.spyOn(sdk.apps, "fromName").mockResolvedValue({ appId: "ap-test" } as never);
  const volume = vi.spyOn(sdk.volumes, "fromName").mockImplementation(async name => new Volume(name === row.volume_name ? "vo-old" : "vo-new"));
  const terminate = vi.spyOn(Sandbox.prototype, "terminate").mockResolvedValue(undefined as never);
  const run = vi.spyOn(SdkMachine.prototype, "run").mockResolvedValue({ exitCode: 0, stdout: Buffer.alloc(0), stderr: "" });
  const scope = { userId: 42, threadId, signal: new AbortController().signal };
  return { store, sdk, provider, volumes, row, threadId, create, volume, terminate, run, scope };
}

it("mounts only the existing Minecraft subdirectory for offline work and rejects a substituted legacy volume", async () => {
  const { store, volumes, row, threadId, provider, volume, create, run, terminate } = await playerFixture();
  await store.change(42, bot => {
    bot.state.workspace = { id: crypto.randomUUID(), ready: true, deployment: row.deployment_id };
  });
  volume.mockResolvedValueOnce(new Volume("vo-wrong"));
  const use = () => provider.workspace({ userId: 42, threadId, signal: new AbortController().signal }, async computer => {
    expect(computer.program).toBeUndefined();
  });
  await expect(use()).rejects.toBeInstanceOf(PlayerNotReady);
  expect(create).not.toHaveBeenCalled();
  await use();
  expect(volumes.getVolume).toHaveBeenCalledWith(row.deployment_id, 42);
  expect(volume).toHaveBeenCalledWith(row.volume_name, { version: 2 });
  const path = "/workspace/chats/" + threadId;
  expect(create.mock.calls[0][0]).toMatchObject({ definition: {
    entrypointArgs: ["sleep", "300"], volumeMounts: [{ volumeId: "vo-old", mountPath: path, subPath: "/chats/" + threadId }],
  } });
  expect(run).toHaveBeenCalledExactlyOnceWith(["sync", path], 120_000);
  expect(terminate).toHaveBeenCalledExactlyOnceWith({ wait: true });
});

it.each(["no volume", "missing directory", "initialized", "lookup failed"] as const)(
  "recovers an unconfirmed legacy workspace safely (%s)", async scenario => {
    const { store, sdk, provider, volumes, row, scope, create, run } = await playerFixture();
    const id = crypto.randomUUID();
    await store.change(42, bot => {
      bot.state.workspace = { id, deployment: row.deployment_id, ready: false };
    });
    if (scenario === "no volume") volumes.getVolume.mockResolvedValue(undefined);
    const path = "/chats/" + scope.threadId;
    const list = vi.fn(async function* () {
      if (scenario === "lookup failed") throw new Error("temporary failure");
      if (scenario === "missing directory") throw new NotFoundError("directory missing");
      yield { entries: [{ path: path + "/.workspace-id" }] };
    });
    Object.assign(sdk.cpClient, { volumeListFiles2: list });
    const work = provider.workspace(scope, async () => {});
    if (scenario === "lookup failed") {
      await expect(work).rejects.toThrow("temporary failure");
      expect(create).not.toHaveBeenCalled();
      expect((await store.load(42))!.state.workspace).toEqual({ id, deployment: row.deployment_id, ready: false });
      return;
    }
    await work;
    const legacy = scenario === "initialized";
    if (scenario !== "no volume") expect(list).toHaveBeenCalledWith(expect.objectContaining({ volumeId: "vo-old", path, recursive: false }));
    expect(create.mock.calls[0][0]).toMatchObject({ definition: { volumeMounts: [legacy
      ? { volumeId: "vo-old", mountPath: "/workspace" + path, subPath: path }
      : { volumeId: "vo-new", mountPath: "/workspace" }] } });
    expect(run.mock.calls[0][0]).toEqual([...RUNNER, "initialize", scope.threadId, id]);
    expect((await store.load(42))!.state.workspace).toEqual({
      id, deployment: row.deployment_id, ready: true, ...(!legacy && { dedicated: true }),
    });
  });

it.each(["offline work", "creation", "handshake"] as const)("does not send a cancelled login during %s", async stage => {
  const { store, provider, sdk, scope, create } = await playerFixture();
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const offline = stage === "offline work" ? provider.workspace(scope, () => {
    entered.resolve();
    return release.promise;
  }) : undefined;
  if (offline) await entered.promise;
  const bot = await store.change(42, bot => {
    bot.state.session = "joining";
    bot.state.player = "joining";
    return bot;
  });
  const { proc, emit, writes } = transport();
  const exec = vi.spyOn(Sandbox.prototype, "exec").mockResolvedValue(proc as never);
  let provisioned = false;
  create.mockImplementationOnce(async () => {
    if (stage === "creation") await release.promise;
    provisioned = true;
    return { sandboxId: "sb-player", tunnels: [] };
  });
  const stop = vi.fn(async () => {});
  vi.spyOn(sdk.sandboxes, "fromName").mockImplementation(async () => {
    if (!provisioned) throw new NotFoundError("not created");
    return { getTags: async () => ({ session: "joining", bot: scope.threadId }), terminate: stop, detach() {} } as never;
  });
  const opening = provider.open(bot, "test-token", async () => {}, vi.fn()).catch(error => error);
  if (stage === "creation") await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
  if (stage === "handshake") await vi.waitFor(() => expect(exec).toHaveBeenCalledOnce());
  const closing = await store.change(42, bot => { bot.state.player = "disconnecting"; return bot; });
  const logout = provider.terminate(closing);
  release.resolve();
  emit({ event: "attached", runtime: "horizon-7", login: true });
  emit({ event: "ready", uuid: astraProfile.uuid });
  await Promise.all([offline, logout]);
  expect(await opening).toBeInstanceOf(PlayerGone);
  expect(writes).toEqual([]);
  if (offline) expect(create).toHaveBeenCalledOnce(); // Only the offline VM.
  else expect(stop).toHaveBeenCalledOnce();
});

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import { TokenVault } from "../../src/minecraft/account.js";
import { manageSchedule } from "../../src/minecraft/schedule.js";
import { MinecraftSetup } from "../../src/minecraft/setup.js";
import { MinecraftStore } from "../../src/minecraft/store.js";

const original = { uuid: "1".repeat(32), name: "Original" };
const owner = { uuid: "2".repeat(32), name: "Owner" };
const replacement = { uuid: "3".repeat(32), name: "Replacement" };
const server = { address: "play.example.com", version: "26.4.1", protocol: 779, motd: "First world" };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanup.splice(0).map(fn => fn()));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mc-settings-"));
  const store = new MinecraftStore(root, 1024);
  const vault = new TokenVault(randomBytes(32).toString("hex"));
  const auth = {
    start: vi.fn(async () => ({ device: "private-device", code: "code", url: "https://www.microsoft.com/link",
      expiresAt: Date.now() + 60000, interval: 1 })),
    exchange: vi.fn(async () => ({ access: "private-access", refresh: "private-refresh" })),
    session: vi.fn(async () => ({ profile: replacement, token: "private-token" })),
  };
  const ping = vi.fn(async (address: string) => ({ ...server, address, motd: "Second world" }));
  const setup = new MinecraftSetup(store, auth, vault, ping);
  cleanup.push(async () => { setup.close(); await store.close(); await rm(root, { recursive: true, force: true }); });
  await store.link(42, original, vault.seal(42, "saved-login"));
  await store.confirm(42, original.uuid, server, owner);
  const thread = (await store.load(42))!.thread!;
  await store.change(42, async ({ state }, log, tx) => {
    state.tasks.push({ id: "pending", title: "Build a tower", state: "waiting" });
    state.codex = "current-session";
    state.trustServerWhispers = true;
    state.workspace = { id: "kept", deployment: "test", ready: true };
    state.inventory = { slots: [], selected: 0, at: Date.now() };
    state.worldSince = 100;
    await log({ kind: "owner", text: "A message to preserve" });
    for (const block of ["minecraft:chest", "minecraft:ender_chest"]) {
      await tx.execute(sql`insert into minecraft_storage(thread_id,dimension,pos,block,at_ms,action_id)
        values(${thread},'overworld',${block},${block},1,${block})`);
    }
  });
  await store.change(42, bot => manageSchedule(bot, {
    action: "create", title: "Stock", prompt: "Check the chest", nextRunAt: Date.now() + 60_000, intervalMinutes: 15,
  }, Date.now()));
  const [file] = await store.saveFiles(42, [{ name: "notes.txt", data: Buffer.from("a note") }], async (_, files) => files);
  const checkHistory = async () => {
    expect((await store.load(42))?.thread).toBe(thread);
    expect((await store.file(42, thread, file.id)).data.toString()).toBe("a note");
    expect((await store.activity(42, thread, "messages")).map(e => e.text)).toEqual(["A message to preserve"]);
  };
  const checkStorage = async () => (await (await store.database(42)).query<{ block: string }>(
    sql`select block from minecraft_storage order by block`)).map(r => r.block);
  const accountReview = async (replace = true) => {
    await setup.start(42, replace);
    await vi.waitFor(() => expect(setup.pending(42).replacement).toBeDefined());
    return setup.pending(42).replacement!;
  };
  return { setup, auth, vault, store, accountReview, ping, checkHistory, checkStorage };
}

it("stages a new login without exposing secrets, then atomically switches the offline player in the same thread", async () => {
  const { setup, store, vault, accountReview, checkHistory, checkStorage } = await fixture();
  const review = await accountReview();
  expect(review.profile).toEqual(replacement);
  expect(JSON.stringify(setup.pending(42))).not.toMatch(/private-|credential/);
  expect(vault.open(42, (await store.load(42))!.credential)).toBe("saved-login");
  expect(setup.pending(43).replacement).toBeUndefined();
  await expect(setup.replaceAccount(43, review.key)).rejects.toThrow();
  await expect(setup.replaceServer(42, review.key)).rejects.toThrow();
  await expect(setup.replaceAccount(42, crypto.randomUUID())).rejects.toThrow();
  await setup.replaceAccount(42, review.key);
  await expect(setup.replaceAccount(42, review.key)).rejects.toThrow();
  const bot = (await store.load(42))!;
  expect(vault.open(42, bot.credential)).toBe("private-refresh");
  expect(bot).toMatchObject({ profile: replacement, server, state: {
    owner, generation: 1, worldSince: 100, tasks: [], player: "offline",
  } });
  expect(bot.state.inventory).toBeUndefined();
  expect(bot.state.schedule).toBeUndefined();
  expect(bot.state.trustServerWhispers).toBeUndefined();
  expect(bot.state.workspace).toEqual({ id: "kept", deployment: "test", ready: true });
  expect(bot.state.codex).toBeUndefined();
  expect((await store.summary(42))?.title).toBe(replacement.name);
  expect(await checkStorage()).toEqual(["minecraft:chest"]);
  await checkHistory();
});

it("does not give the new bot ownership of itself and supports changing the account after sign-out", async () => {
  const { setup, auth, store, accountReview, checkHistory } = await fixture();
  await setup.unlink(42);
  auth.session.mockResolvedValueOnce({ profile: owner, token: "game" });
  const review = await accountReview(false);
  expect((await store.load(42))?.credential).toBe("");
  await setup.replaceAccount(42, review.key);
  const bot = (await store.load(42))!;
  expect(bot.profile).toEqual(owner);
  expect(bot.state.owner).toBeUndefined();
  await checkHistory();
});

it("keeps controls, tasks, inventory and observations when refreshing the same Java identity", async () => {
  const { setup, auth, store, accountReview, checkStorage } = await fixture();
  auth.session.mockResolvedValueOnce({ profile: { ...original, name: "Renamed" }, token: "game" });
  const { key } = await accountReview();
  const attempts = await Promise.allSettled([setup.replaceAccount(42, key), setup.replaceAccount(42, key)]);
  expect(attempts.map(attempt => attempt.status).sort()).toEqual(["fulfilled", "rejected"]);
  const bot = (await store.load(42))!;
  expect(bot.profile.name).toBe("Renamed");
  expect(bot.state).toMatchObject({ owner, tasks: [{ id: "pending" }], schedule: { enabled: true }, codex: "current-session", inventory: { slots: [] } });
  expect(await checkStorage()).toHaveLength(2);
});

it("checks server identity and version, clears owner access and observations for the new world and retains files", async () => {
  const { setup, store, vault, checkHistory, checkStorage, ping } = await fixture();
  const address = "second.example.net";
  await expect(setup.previewServer(42, server.address)).rejects.toThrow("already selected");
  ping.mockResolvedValueOnce({ ...server, address, protocol: 111 });
  const unsupported = await setup.previewServer(42, address);
  await expect(setup.replaceServer(42, unsupported.key)).rejects.toThrow("Java 26.4");
  const review = await setup.previewServer(42, address);
  expect(review.server.motd).toBe("Second world");
  await expect(setup.confirm(42, review.key)).rejects.toThrow();
  await expect(setup.replaceAccount(42, review.key)).rejects.toThrow();
  await expect(setup.replaceServer(43, review.key)).rejects.toThrow();
  expect((await store.load(42))?.server).toEqual(server);
  const before = Date.now();
  await setup.replaceServer(42, review.key);
  await expect(setup.replaceServer(42, review.key)).rejects.toThrow();
  const bot = (await store.load(42))!;
  expect(bot.server).toEqual(review.server);
  expect(vault.open(42, bot.credential)).toBe("saved-login");
  expect(bot.state).toMatchObject({ player: "offline", generation: 1, tasks: [] });
  expect(bot.state.owner).toBeUndefined();
  expect(bot.state.inventory).toBeUndefined();
  expect(bot.state.schedule).toBeUndefined();
  expect(bot.state.trustServerWhispers).toBeUndefined();
  expect(bot.state.workspace).toEqual({ id: "kept", deployment: "test", ready: true });
  expect(bot.state.worldSince).toBeGreaterThanOrEqual(before);
  expect(await checkStorage()).toHaveLength(0);
  await checkHistory();
});

it("rejects a switch during a connection or after a later connection generation and never signs out that player", async () => {
  const { setup, store, accountReview } = await fixture();
  const review = await accountReview();
  await store.change(42, ({ state }) => { state.player = "joining"; });
  await expect(setup.replaceAccount(42, review.key)).rejects.toThrow("Disconnect");
  await expect(setup.previewServer(42, "new.example.net")).rejects.toThrow("Disconnect");
  await expect(setup.start(42, true)).rejects.toThrow("Disconnect");
  await expect(setup.unlink(42)).rejects.toThrow("Disconnect");
  await store.change(42, ({ state }) => { state.player = "offline"; });
  const preview = await setup.previewServer(42, "new.example.net");
  await store.change(42, ({ state }) => { state.generation++; });
  await expect(setup.replaceServer(42, preview.key)).rejects.toThrow("changed");
  expect(await store.load(42)).toMatchObject({ profile: original, server });
});

it("discards a cancelled device flow, superseded previews and expired reviews", async () => {
  const { setup, store, auth, ping, accountReview } = await fixture();
  const response = Promise.withResolvers<{ profile: typeof replacement; token: string }>();
  auth.session.mockReturnValueOnce(response.promise);
  await setup.start(42, true);
  await vi.waitFor(() => expect(auth.session).toHaveBeenCalledOnce());
  setup.cancel(42);
  response.resolve({ profile: replacement, token: "game" });
  const delayed = Promise.withResolvers<typeof server>();
  ping.mockReturnValueOnce(delayed.promise);
  const first = setup.previewServer(42, "first.example.net");
  await vi.waitFor(() => expect(ping).toHaveBeenCalledOnce());
  const second = await setup.previewServer(42, "second.example.net");
  delayed.resolve({ ...server, address: "first.example.net" });
  await expect(first).rejects.toThrow("changed");
  expect(setup.pending(42).replacement).toBeUndefined();
  setup.cancel(42);
  await expect(setup.replaceServer(42, second.key)).rejects.toThrow();
  const review = await accountReview();
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
  await expect(setup.replaceAccount(42, review.key)).rejects.toThrow("expired");
  expect((await store.load(42))?.profile).toEqual(original);
});

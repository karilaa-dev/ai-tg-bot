import { AlreadyExistsError, ModalClient, NotFoundError, type Sandbox } from "modal";
import { afterEach, expect, it, vi } from "vitest";
import { loadTestConfig, type AppConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { SandboxConsentRequired } from "../../src/files/source.js";
import { IDLE_MS, ModalProvider } from "../../src/modal/client.js";
import { ModalRuntime } from "../../src/modal/runtime.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function setup(overrides: Partial<AppConfig> = {}) {
  const config = loadTestConfig({ MODAL_IMAGE_ID: "im-built", ...overrides });
  const database = createDatabase(config);
  cleanup.push(() => database.destroy());
  await database.initialize();
  const repos = createRepos(database.db, database.search);
  const user = 102;
  await repos.users.ensure({ tgId: user });
  const sdk = new ModalClient({ tokenId: "ak-synthetic", tokenSecret: "as-synthetic", environment: "test" });
  const provider = new ModalProvider(config, repos.modalWorkspaces, sdk);
  cleanup.push(async () => provider.close());
  // Exercise Modal's actual JS serializers while replacing network calls.
  const getVolume = vi.fn(async (req: { version: number }) => ({ volumeId: "vo-test", metadata: { version: req.version } }));
  const create = vi.fn(async (_request: unknown) => ({ sandboxId: "sb-test", tunnels: [] }));
  Object.assign(sdk.cpClient, {
    volumeGetOrCreate: getVolume, imageFromId: async (req: object) => req, sandboxCreateV2: create,
  });
  vi.spyOn(sdk.apps, "fromName").mockResolvedValue({ appId: "ap-test" } as never);
  const find = vi.spyOn(sdk.sandboxes, "fromName").mockRejectedValue(new NotFoundError("not found"));
  return { sdk, provider, config, getVolume, create, find, user, repos };
}

const currentResources = "125m-8000m-128Mi-16384Mi";

function running(image = "im-built", volume = "vo-test", resources: string | null = currentResources) {
  const writes: Buffer[] = [];
  const close = vi.fn();
  const closeStdin = vi.fn(async () => {});
  const stream = new WritableStream<Uint8Array>({ write(bytes) { writes.push(Buffer.from(bytes)); }, close });
  const exec = vi.fn(async () => ({
    wait: async () => 0, stdout: { readBytes: async () => new Uint8Array() },
    stderr: { readText: async () => "" }, stdin: stream, closeStdin,
  }));
  const sandbox = {
    sandboxId: "sb-running",
    getTags: async () => ({ volume, image, started: String(Date.now()), ...(resources ? { resources } : {}) }),
    terminate: vi.fn(async () => {}), detach: vi.fn(), exec,
  };
  return { ...sandbox, writes, close, closeStdin, handle: sandbox as unknown as Sandbox };
}

it("serializes a named network-enabled VM with a single v2 volume, no tunnels, secrets or public ingress", async () => {
  const { provider, getVolume, create, user, config, repos } = await setup();
  const { machine } = await provider.connect(user, true, 5000);
  const row = await repos.modalWorkspaces.getVolume(config.SANDBOX_DEPLOYMENT_ID, user);
  expect(getVolume).toHaveBeenCalledWith(expect.objectContaining({
    deploymentName: row?.volume_name, environmentName: "test", objectCreationType: 1, version: 2,
  }));
  expect(create.mock.calls[0]![0]).toMatchObject({
    appId: "ap-test", secretSources: [],
    tags: expect.arrayContaining([{ tagName: "resources", tagValue: currentResources }]),
    definition: {
      name: row?.volume_name, imageId: "im-built", runtime: "vm",
      resources: { milliCpu: 125, milliCpuMax: 8000, memoryMb: 128, memoryMbMax: 16384 },
      timeoutSecs: 86400, idleTimeoutSecs: IDLE_MS / 1000, blockNetwork: false,
      openPorts: { ports: [] }, secretIds: [], includeOidcIdentityToken: false,
      networkAccess: { allowedCidrs: [], allowedDomains: [] },
      volumeMounts: [{ mountPath: "/workspace", volumeId: "vo-test", readOnly: false }],
    },
  });
  machine.detach();
});

it("provisions and reuses a VM with custom limits and unchanged minimum requests", async () => {
  const { provider, user, create, find } = await setup({ MODAL_CPU_LIMIT: 2.5, MODAL_MEMORY_LIMIT_MIB: 6144 });
  const tag = "125m-2500m-128Mi-6144Mi";
  const { machine } = await provider.connect(user, true, 500);
  expect(create.mock.calls[0]![0]).toMatchObject({
    tags: expect.arrayContaining([{ tagName: "resources", tagValue: tag }]),
    definition: { resources: { milliCpu: 125, milliCpuMax: 2500, memoryMb: 128, memoryMbMax: 6144 } },
  });
  machine.detach();
  find.mockResolvedValue(running("im-built", "vo-test", tag).handle);
  const next = await provider.connect(user, false, 500);
  expect(next.created).toBe(false);
  next.machine.detach();
});

it("does not poll or terminate a detached SDK sandbox after stopping a VM", async () => {
  const { sdk, provider, user, create, getVolume } = await setup();
  const terminate = vi.fn(async () => ({}));
  const wait = vi.fn(async () => ({ result: { status: 3 } }));
  Object.assign(sdk.cpClient, { sandboxTerminateV2: terminate, sandboxWaitV2: wait });
  const { machine } = await provider.connect(user, true, 5000);
  await machine.stop();
  expect(await machine.running()).toBe(false);
  await machine.stop();
  machine.detach();
  expect(terminate).toHaveBeenCalledOnce();
  expect(wait).toHaveBeenCalledOnce();
  await expect(provider.connect(user, false, 5000)).rejects.toThrow(SandboxConsentRequired);
  const next = await provider.connect(user, true, 5000);
  expect(create).toHaveBeenCalledTimes(2);
  expect(getVolume.mock.calls.at(-1)?.[0]).toMatchObject({ objectCreationType: 0 });
  next.machine.detach();
});

it("denies unapproved starts, and refuses silent replacement of persistent storage or ownership", async () => {
  const { provider, user, getVolume, create, find } = await setup();
  await expect(provider.connect(user, false, 500)).rejects.toThrow(SandboxConsentRequired);
  expect(getVolume).not.toHaveBeenCalled();
  await provider.volume(user, true);
  getVolume.mockResolvedValueOnce({ volumeId: "vo-other", metadata: { version: 2 } });
  await expect(provider.connect(user, true, 500)).rejects.toThrow(/substitute/);
  expect(getVolume.mock.calls.at(-1)?.[0]).toMatchObject({ objectCreationType: 0 });
  find.mockResolvedValueOnce(running("im-built", "vo-mismatched").handle);
  await expect(provider.connect(user, true, 500)).rejects.toThrow(/volume/);
  expect(create).not.toHaveBeenCalled();
});

it.each([
  { reason: "outdated image", image: "im-old", resources: currentResources },
  { reason: "missing resource tag", image: "im-built", resources: null },
  { reason: "old CPU limit", image: "im-built", resources: "125m-4000m-128Mi-16384Mi" },
  { reason: "old memory limit", image: "im-built", resources: "125m-8000m-128Mi-8192Mi" },
])("syncs and replaces a VM on the same mount only on authorized use ($reason)", async ({ image, resources }) => {
  const { provider, user, find, create } = await setup();
  const old = running(image, "vo-test", resources);
  await provider.volume(user, true);
  find.mockResolvedValue(old.handle);
  await expect(provider.connect(user, false, 500)).rejects.toThrow(SandboxConsentRequired);
  expect(old.exec).not.toHaveBeenCalled();
  expect(old.terminate).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  const { machine, created } = await provider.connect(user, true, 500);
  expect(created).toBe(true);
  expect(old.exec).toHaveBeenCalledWith(["sync", "/workspace"], expect.anything());
  expect(old.terminate).toHaveBeenCalledWith({ wait: true });
  expect(old.exec).toHaveBeenCalledBefore(old.terminate);
  expect(old.terminate).toHaveBeenCalledBefore(create);
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0]![0]).toMatchObject({
    definition: { volumeMounts: [{ mountPath: "/workspace", volumeId: "vo-test" }] },
  });
  machine.detach();
});

it("keeps the old VM running if its workspace cannot be synced before a resource change", async () => {
  const { provider, user, find, create } = await setup();
  await provider.volume(user, true);
  const old = running("im-built", "vo-test", null);
  old.exec.mockRejectedValueOnce(new Error("sync failed"));
  find.mockResolvedValue(old.handle);
  await expect(provider.connect(user, true, 500)).rejects.toThrow("sync failed");
  expect(old.detach).toHaveBeenCalledOnce();
  expect(old.terminate).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
});

it("retries a temporary name lookup failure but never replays an ambiguous rotation sync", async () => {
  const { provider, user, find, create, repos, config } = await setup();
  const runtime = new ModalRuntime({ config, repos, provider });
  cleanup.push(() => runtime.dispose());
  const thread = await repos.threads.activeForUserTopic(user, null);
  const old = running("im-old");
  const unavailable = () => Object.assign(new Error("unavailable"), { name: "ClientError", code: 14 });
  find.mockRejectedValueOnce(unavailable()).mockResolvedValueOnce(old.handle)
    .mockRejectedValue(new Error("Unexpected retry after sync"));
  const failure = unavailable();
  old.exec.mockRejectedValueOnce(failure);
  const operation = vi.fn();
  await expect(runtime.withCodex({ userId: user, threadId: thread.id, retryStartup: true }, operation))
    .rejects.toMatchObject({ cause: failure });
  expect(find).toHaveBeenCalledTimes(2);
  expect(old.exec).toHaveBeenCalledExactlyOnceWith(["sync", "/workspace"], expect.anything());
  expect(old.detach).toHaveBeenCalledOnce();
  expect(old.terminate).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(operation).not.toHaveBeenCalled();
});

it("reuses a VM with matching limits without requiring start permission", async () => {
  const { provider, user, find, create } = await setup();
  await provider.volume(user, true);
  const live = running();
  find.mockResolvedValue(live.handle);
  const { machine, created } = await provider.connect(user, false, 500);
  expect(created).toBe(false);
  expect(machine.id).toBe(live.sandboxId);
  expect(live.terminate).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  machine.detach();
});

it("looks up the named VM again if it expires before the tag read", async () => {
  const { provider, user, find, create } = await setup();
  const expired = running();
  vi.spyOn(expired.handle, "getTags").mockRejectedValueOnce(Object.assign(new Error("gone"), { name: "ClientError", code: 5 }));
  find.mockResolvedValueOnce(expired.handle);
  const { machine, created } = await provider.connect(user, true, 500);
  expect(expired.detach).toHaveBeenCalledOnce();
  expect(created).toBe(true);
  expect(create).toHaveBeenCalledOnce();
  machine.detach();
});

it("joins the race winner and writes command input in bounded binary chunks", async () => {
  const { provider, user, find, sdk } = await setup();
  const winner = running();
  find.mockRejectedValueOnce(new NotFoundError("gone")).mockResolvedValue(winner.handle);
  vi.spyOn(sdk.sandboxes, "create").mockRejectedValueOnce(new AlreadyExistsError("taken"));
  const { machine, created } = await provider.connect(user, true, 500);
  expect(created).toBe(false);
  expect(machine.id).toBe(winner.sandboxId);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 123);
  bytes[bytes.length - 1] = 0;
  await machine.run(["command"], 515, bytes);
  expect(winner.exec).toHaveBeenCalledWith(["command"], { mode: "binary", timeoutMs: 1000 });
  expect(winner.writes.map(b => b.length)).toEqual([1048576, 1048576, 1]);
  expect(Buffer.concat(winner.writes).equals(bytes)).toBe(true);
  expect(winner.close).toHaveBeenCalledOnce();
  machine.detach();
});

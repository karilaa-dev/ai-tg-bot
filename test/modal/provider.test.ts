import { AlreadyExistsError, ModalClient, NotFoundError, type Sandbox } from "modal";
import { afterEach, expect, it, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { SandboxConsentRequired } from "../../src/files/source.js";
import { IDLE_MS, ModalProvider } from "../../src/modal/client.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function setup() {
  const config = loadTestConfig({ SANDBOX_PROVIDER: "modal", MODAL_IMAGE_ID: "im-built" });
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

function running(image = "im-built", volume = "vo-test") {
  const writes: Buffer[] = [];
  const close = vi.fn();
  const closeStdin = vi.fn(async () => {});
  const stream = new WritableStream<Uint8Array>({ write(bytes) { writes.push(Buffer.from(bytes)); }, close });
  const exec = vi.fn(async () => ({
    wait: async () => 0, stdout: { readBytes: async () => new Uint8Array() },
    stderr: { readText: async () => "" }, stdin: stream, closeStdin,
  }));
  const sandbox = {
    sandboxId: "sb-running", getTags: async () => ({ volume, image, started: String(Date.now()) }),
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
    definition: {
      name: row?.volume_name, imageId: "im-built", runtime: "vm",
      resources: { milliCpu: 125, milliCpuMax: 2000, memoryMb: 128, memoryMbMax: 4096 },
      timeoutSecs: 86400, idleTimeoutSecs: IDLE_MS / 1000, blockNetwork: false,
      openPorts: { ports: [] }, secretIds: [], includeOidcIdentityToken: false,
      networkAccess: { allowedCidrs: [], allowedDomains: [] },
      volumeMounts: [{ mountPath: "/workspace", volumeId: "vo-test", readOnly: false }],
    },
  });
  machine.detach();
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

it("commits and replaces an outdated image with the same mount only on authorized use", async () => {
  const { provider, user, find, create } = await setup();
  const old = running("im-old");
  await provider.volume(user, true);
  find.mockResolvedValue(old.handle);
  await expect(provider.connect(user, false, 500)).rejects.toThrow(SandboxConsentRequired);
  expect(old.terminate).not.toHaveBeenCalled();
  const { machine } = await provider.connect(user, true, 500);
  expect(old.exec).toHaveBeenCalledWith(["sync", "/workspace"], expect.anything());
  expect(old.terminate).toHaveBeenCalledWith({ wait: true });
  expect(create).toHaveBeenCalledTimes(1);
  machine.detach();
});

it("joins the race winner and writes the input stream in bounded binary chunks", async () => {
  const { provider, user, find, sdk } = await setup();
  const winner = running();
  find.mockRejectedValueOnce(new NotFoundError("gone")).mockResolvedValue(winner.handle);
  vi.spyOn(sdk.sandboxes, "create").mockRejectedValueOnce(new AlreadyExistsError("taken"));
  const { machine, created } = await provider.connect(user, true, 500);
  expect(created).toBe(false);
  expect(machine.id).toBe(winner.sandboxId);
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 1, 123);
  bytes[bytes.length - 1] = 0;
  await machine.run(["command"], 515, new ReadableStream({
    start(c) {
      c.enqueue(bytes.subarray(0, 1000));
      c.enqueue(bytes.subarray(1000));
      c.close();
    },
  }));
  expect(winner.exec).toHaveBeenCalledWith(["command"], { mode: "binary", timeoutMs: 1000 });
  expect(winner.writes.map(b => b.length)).toEqual([1048576, 1048576, 1]);
  expect(Buffer.concat(winner.writes).equals(bytes)).toBe(true);
  expect(winner.close).toHaveBeenCalledOnce();
  machine.detach();
});

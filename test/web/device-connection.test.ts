import { registerComputer, testCapabilities, testConnection } from "../helpers/device.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { loadTestConfig } from "../../src/config.js";
import { createDatabase } from "../../src/db/index.js";
import { createRepos } from "../../src/db/repos/index.js";
import { DeviceConnection } from "../../src/devices/connection.js";
import { DeviceError } from "../../src/devices/errors.js";
import { DeviceHub } from "../../src/devices/hub.js";
import { localizeServerError } from "../../src/web/client/i18n.js";
import { liveSockets } from "../../src/web/device-socket.js";
import type { DeviceWorkspace } from "../../src/web/device-types.js";
import { deferred } from "../helpers/async.js";
import { ChatSocket } from "../helpers/telegram-login.js";

const device: DeviceWorkspace = { deviceId: crypto.randomUUID(), folder: "/Users/me/My project", mode: "auto",
  name: "Home Mac", platform: "macos" };
const owner = 42;

function desktop() {
  const logger = { debug: vi.fn(), warn: vi.fn() };
  const client = testConnection(device.deviceId, owner, logger);
  const sessions: string[] = [];
  const sent = deferred<unknown>();
  const close = vi.fn();
  const ping = vi.fn(() => 1);
  client.connect({
    sendText(raw) {
      const { action, session, id } = JSON.parse(raw);
      if (action === "packet") sent.resolve(JSON.parse(raw).packet);
      if (action === "open") {
        sessions.push(session);
        client.receive(JSON.stringify({ id, ok: true }));
      }
      if (action === "stat") client.receive(JSON.stringify({ id, ok: true, size: 17 }));
      return 1;
    }, close, ping,
  }, async () => true);
  onTestFinished(() => client.close());
  return { client, sessions, logger, close, ping, sent };
}

function connect(url: string, bearer: string) {
  const socket = new ChatSocket(url, { headers: { Authorization: "Bearer " + bearer } });
  const ready = deferred<WebSocket>();
  socket.onopen = () => ready.resolve(socket);
  socket.onerror = () => ready.reject(new Error("Unexpected relay failure"));
  return ready.promise;
}

it("removes only the server's read-only shim grant before Auto checks the resumed policy", async () => {
  const { client, sent } = desktop();
  await client.withExecutor(device, undefined, async ({ execServerUrl, authBearerToken }) => {
    const socket = await connect(execServerUrl, authBearerToken);
    const path = { type: "path", path: "file:///tmp/bot-device-codex-rQP7FS/tmp/arg0-linux/codex-arg0JDpT62" };
    const retained = [
      { access: "read", path: { type: "special", value: { kind: "minimal" } } },
      { access: "write", path: { type: "special", value: { kind: "project_roots" } } },
      { access: "write", path },
      { access: "read", path: { type: "path", path: "file:///other" } },
    ];
    const packet = (entries: unknown[]) => ({ method: "process/start", params: { sandbox: {
      permissions: { file_system: { type: "restricted", entries }, network: "restricted" },
    } } });
    socket.send(JSON.stringify(packet([...retained, { access: "read", path }])));
    expect(await sent.promise).toEqual(packet(retained));
  });
});

it.each(["sandbox", "invalid", "closed"] as const)("isolates a %s executor failure from other active sessions and late packets", async reason => {
  const { client, sessions, logger, close } = desktop();
  const first = deferred<WebSocket>();
  const task = client.withExecutor(device, undefined, async ({ execServerUrl, authBearerToken }) => {
    const socket = await connect(execServerUrl, authBearerToken);
    first.resolve(socket);
    const closed = deferred<void>();
    socket.onclose = () => closed.resolve();
    await closed.promise;
  });
  await first.promise;
  const failed = expect(task).rejects.toMatchObject({ reason });
  await client.withExecutor(device, undefined, async ({ execServerUrl, authBearerToken, signal }) => {
    const next = await connect(execServerUrl, authBearerToken);
    const packet = deferred<unknown>();
    next.onmessage = event => packet.resolve(JSON.parse(event.data));
    expect(sessions.length).toBe(2);
    const report = JSON.stringify({ id: sessions[0], executorError: reason });
    client.receive(report);
    await failed;
    client.receive(report);
    client.receive(JSON.stringify({ id: sessions[0], packet: { id: 99 } }));
    client.receive(JSON.stringify({ id: sessions[1], packet: { id: 1, result: "still connected" } }));
    expect(await packet.promise).toEqual({ id: 1, result: "still connected" });
    expect(signal.aborted).toBe(false);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(authBearerToken);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(device.folder);
  });
  expect(close).not.toHaveBeenCalled();
  expect(logger.warn).toHaveBeenCalledTimes(1);
  expect(await client.request({ action: "stat", folder: device.folder, mode: "auto", path: "test" })).toMatchObject({ size: 17 });
  const failure = new DeviceError(reason);
  for (const locale of ["ru", "uk"] as const) {
    expect(localizeServerError(failure.message, locale)).toBe(failure.localized(locale));
    expect(failure.localized(locale)).not.toBe(failure.message);
  }
});

it.each(["windows", "linux"] as const)("keeps a running %s turn offline without reopening the executor or replaying requests", async platform => {
  const { client, sessions } = desktop();
  const cancel = new AbortController();
  const notify = vi.fn();
  const task = client.withExecutor({ ...device, platform }, cancel.signal, async endpoint => {
    const { execServerUrl, authBearerToken, signal } = endpoint;
    const socket = await connect(execServerUrl, authBearerToken);
    const closed = deferred<void>();
    socket.onclose = () => closed.resolve();
    endpoint.turnStarted(notify);
    client.close(1006, "peer");
    await closed.promise;
    expect(notify).toHaveBeenCalledOnce();
    expect(signal.aborted).toBe(false);
    const retry = await connect(execServerUrl, authBearerToken);
    const result = deferred<unknown>();
    retry.onmessage = event => result.resolve(JSON.parse(event.data));
    retry.send(JSON.stringify({ method: "initialize", id: 0 }));
    expect(await result.promise).toMatchObject({ id: 0, error: { code: -32603, message: expect.stringContaining("unknown") } });
    expect(sessions).toHaveLength(1);
    expect(client.busy).toBe(false);
    cancel.abort();
    expect(signal.aborted).toBe(true);
  });
  await expect(task).rejects.toMatchObject({ name: "AbortError" });
});

it.each(["access", "revoked", "shutdown", "protocol", "authorization", "replaced", "peer"] as const)(
  "stops on %s instead of continuing a rejected or unstarted turn", async reason => {
    const { client } = desktop();
    const notify = vi.fn();
    const task = client.withExecutor(device, undefined, async endpoint => {
      await connect(endpoint.execServerUrl, endpoint.authBearerToken);
      if (reason !== "peer") endpoint.turnStarted(notify);
      client.close(1001, reason);
      endpoint.signal.throwIfAborted();
    });
    await expect(task).rejects.toBeInstanceOf(DeviceError);
    expect(notify).not.toHaveBeenCalled();
  });

// Hold inference open independently of the transport, as App Server does.
function runningTurn(client: DeviceConnection) {
  const offline = vi.fn();
  const done = deferred<void>();
  let signal!: AbortSignal;
  const task = client.withExecutor({ ...device, deviceId: client.id }, undefined, async endpoint => {
    signal = endpoint.signal;
    endpoint.turnStarted(offline);
    signal.addEventListener("abort", () => done.resolve(), { once: true });
    await done.promise;
  });
  return { task, signal, offline, finish: done.resolve };
}

it("releases completed offline turns without dropping other cancellation handles", async () => {
  const { client } = desktop();
  const completed = runningTurn(client);
  const pending = runningTurn(client);
  client.close(1011, "transport");
  completed.finish();
  await completed.task;
  client.close(1008, "access");
  expect(completed.signal.aborted).toBe(false);
  await expect(pending.task).rejects.toMatchObject({ reason: "access" });
});

it.each(["access", "revoked", "shutdown", "protocol", "authorization", "replaced"] as const)(
  "honors a late %s cancellation after transport loss", async reason => {
    const { client, close } = desktop();
    const turn = runningTurn(client);
    client.close(1006, "peer");
    expect(turn.offline).toHaveBeenCalledOnce();
    expect(turn.signal.aborted).toBe(false);
    client.close(1001, reason);
    expect(turn.signal.aborted).toBe(true);
    await expect(turn.task).rejects.toBeInstanceOf(DeviceError);
    expect(close).not.toHaveBeenCalled();
  });

async function pairedHub() {
  const db = createDatabase(loadTestConfig());
  onTestFinished(() => db.destroy());
  await db.initialize();
  await createRepos(db.db, db.search).users.ensure({ tgId: owner });
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  onTestFinished(() => hub.close());
  async function attach(id?: string) {
    const deviceId = id ?? (await registerComputer(hub, owner,
      { name: device.name, platform: device.platform, defaultFolder: device.folder })).id;
    const client = testConnection(deviceId, owner);
    hub.attach(client, { sendText: () => 1, close() {}, ping: () => 1 });
    client.receive(testCapabilities);
    return hub.connection(owner, { deviceId, mode: device.mode });
  }
  return { hub, attach };
}

it.each(["replaced", "protocol", "authorization", "shutdown"] as const)(
  "does not cancel an earlier offline turn when the next socket closes for %s", async reason => {
    const { hub, attach } = await pairedHub();
    const first = await attach();
    const offline = runningTurn(first);
    // Observe both promises before closing sockets so an unexpected abort
    // is reported by the assertion rather than as an unhandled rejection.
    const outcome = offline.task.catch(error => error);
    first.close(1006, "peer");
    const second = await attach(first.id);
    const newer = runningTurn(second);
    const stopped = expect(newer.task).rejects.toBeInstanceOf(DeviceError);
    if (reason === "replaced") {
      const third = await attach(first.id);
      expect(third).not.toBe(second);
    } else {
      // An outstanding authorization check can fail after both sockets dropped.
      if (reason === "authorization") second.close(1006, "peer");
      second.close(1008, reason);
    }
    await stopped;
    expect(offline.signal.aborted).toBe(false);
    await hub.revoke(owner, first.id);
    expect(await outcome).toMatchObject({ reason: "revoked" });
  });

it.each([false, true])("revokes all offline turns for only the unpaired computer (reconnected = %s)", async reconnect => {
  const { hub, attach } = await pairedHub();
  const first = await attach();
  const other = await attach();
  const turns = [runningTurn(first), runningTurn(first)];
  const unaffected = runningTurn(other);
  first.close(1006, "peer");
  other.close(1001, "heartbeat");
  expect(hub.status(first.id).online).toBe(false);
  const next = reconnect ? await attach(first.id) : undefined;
  await expect(hub.revoke(owner + 1, first.id)).rejects.toMatchObject({ status: 404 });
  for (const turn of turns) {
    expect(turn.offline).toHaveBeenCalledOnce();
    expect(turn.signal.aborted).toBe(false);
  }
  await hub.revoke(owner, first.id);
  if (next) expect(next.signal.reason).toMatchObject({ reason: "revoked" });
  for (const turn of turns) {
    expect(turn.signal.reason).toMatchObject({ reason: "revoked" });
    await expect(turn.task).rejects.toMatchObject({ reason: "revoked" });
  }
  expect(unaffected.signal.aborted).toBe(false);
  hub.close();
  expect(unaffected.signal.aborted).toBe(true);
  await expect(unaffected.task).rejects.toMatchObject({ reason: "disconnected" });
});

it("requires unanswered heartbeat probes before dropping a connection, even after a timer pause", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const { client, ping, close, logger } = desktop();
  vi.setSystemTime(Date.now() + 90_000);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(ping).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  client.pong();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(close).toHaveBeenCalledOnce();
  expect(logger.warn).toHaveBeenCalledWith("computer connection closed", expect.objectContaining({ reason: "heartbeat" }));
});

it("rebinds only to the same computer and rechecks access after reconnect", async () => {
  const db = createDatabase(loadTestConfig());
  onTestFinished(() => db.destroy());
  await db.initialize();
  const repos = createRepos(db.db, db.search);
  await repos.users.ensure({ tgId: owner });
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  onTestFinished(() => hub.close());
  const { id } = await registerComputer(hub, owner, { name: device.name, platform: "macos", defaultFolder: device.folder });
  const workspace = { ...device, deviceId: id };
  const controller = new AbortController();
  const aborted = expect(hub.reconnected(owner, workspace, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  await aborted;
  const auto = hub.reconnected(owner, workspace);
  const full = expect(hub.reconnected(owner, { ...workspace, mode: "full" })).rejects.toMatchObject({ reason: "full" });
  const next = testConnection(id, owner);
  hub.attach(next, { sendText: () => 1, close() {}, ping: () => 1 });
  next.receive(testCapabilities);
  expect(await auto).toBe(next);
  await full;
  await expect(hub.reconnected(999, workspace)).rejects.toMatchObject({ reason: "offline" });
  await hub.revoke(owner, id);
  expect(next.signal.reason).toMatchObject({ reason: "revoked" });
});

it("does not ask a paired computer to forget its token on a transient database failure", async () => {
  const db = createDatabase(loadTestConfig());
  onTestFinished(() => db.destroy());
  await db.initialize();
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  onTestFinished(() => hub.close());
  const client = testConnection(device.deviceId, owner);
  const close = vi.fn();
  const query = vi.spyOn(db.db, "query").mockRejectedValueOnce(new Error("Temporary failure"));
  try {
    hub.attach(client, { sendText: () => 1, close, ping: () => 1 });
    client.receive(testCapabilities);
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith(1011));
    expect(close).not.toHaveBeenCalledWith(4001);
  } finally { query.mockRestore(); }
});

it("returns a temporary failure when the server stops during a desktop handshake", async () => {
  const db = createDatabase(loadTestConfig());
  onTestFinished(() => db.destroy());
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  const shutdown = new AbortController();
  const data = deferred<DeviceConnection>();
  vi.spyOn(hub, "authenticate").mockReturnValue(data.promise);
  const live = liveSockets({ message() {} }, hub, shutdown.signal);
  const server = { upgrade: vi.fn(), requestIP: () => null } as unknown as Parameters<typeof live.upgrade>[1];
  const response = live.upgrade(new Request("http://127.0.0.1/api/device/live", { headers: { Upgrade: "websocket" } }), server);
  shutdown.abort();
  data.resolve(testConnection(device.deviceId, owner));
  expect((await response)?.status).toBe(503);
  expect(server.upgrade).not.toHaveBeenCalled();
});

it("isolates upgrade limits by peer and honors forwarding only from trusted proxies", async () => {
  const db = createDatabase(loadTestConfig());
  onTestFinished(() => db.destroy());
  const hub = new DeviceHub(db.db, { isAllowed: async () => true });
  const shutdown = new AbortController();
  const live = liveSockets({ message() {} }, hub, shutdown.signal, ["127.0.0.1"]);
  const upgrade = (peer: string, forwarded: string) => live.upgrade(new Request("http://localhost/api/device/live", {
    headers: { Upgrade: "websocket", "X-Forwarded-For": forwarded },
  }), { requestIP: () => ({ address: peer }) } as unknown as Parameters<typeof live.upgrade>[1]);
  for (let i = 1; i <= 60; i++) expect((await upgrade("192.0.2.1", "198.51.100." + i))?.status).toBe(401);
  expect((await upgrade("127.0.0.1", "192.0.2.1"))?.status).toBe(429);
  expect((await upgrade("127.0.0.1", "192.0.2.2"))?.status).toBe(401);
  shutdown.abort();
});

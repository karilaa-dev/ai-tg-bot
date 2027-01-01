import { once } from "node:events";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Frame } from "../../src/minecraft/modal.js";

const uuid = "a".repeat(32);
const ready = { event: "ready", uuid };
let bundle: string;
let root: string;
let relay: Bun.Subprocess;

beforeAll(async () => {
  const result = await Bun.build({
    entrypoints: ["minecraft/runtime/relay.ts"], target: "node", format: "esm",
    plugins: [{ name: "fake-horizon", setup(build) {
      build.onLoad({ filter: /\/runtime\/client\.ts$/ }, () => ({
        loader: "js", contents: `export class Client {
          constructor(bin, emit) { this.emit = emit; }
          async start({ uuid, burst }) { this.burst = burst; return uuid; }
          async run({ script }) { return { script }; }
          async stop() {
            for (let i = 0; i < this.burst; i++) this.emit({ event: "chat", text: "while detached" });
          }
          async close() {}
        }`,
      }));
    } }],
  });
  bundle = await result.outputs[0].text();
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mc-relay-"));
  const path = join(root, "relay.mjs");
  await writeFile(path, bundle);
  relay = Bun.spawn(["node", path, "779", root], { stdout: "ignore", stderr: "inherit" });
  await vi.waitFor(() => access(join(root, "toybox.sock")), { interval: 10, timeout: 2000 });
});

afterEach(async () => {
  relay.kill();
  await relay.exited;
  await rm(root, { recursive: true, force: true });
});

async function worker(login = true, burst = 1) {
  const peer = createConnection(join(root, "toybox.sock"));
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
  const read = async (): Promise<Frame> => {
    const line = await lines.next();
    if (line.done) throw new Error("Relay closed before the next frame.");
    return JSON.parse(line.value);
  };
  const send = (data: object) => peer.write(JSON.stringify(data) + "\n");
  const detach = async () => {
    const closed = once(peer, "close");
    peer.end();
    await closed;
  };
  expect(await read()).toEqual({ event: "attached", runtime: "horizon-2", login });
  if (login) {
    send({ uuid, burst });
    expect(await read()).toEqual(ready);
  }
  return { read, send, detach };
}

it("replays only unacknowledged frames in order before ready without writing a journal", async () => {
  const first = await worker();
  first.send({ id: "seen", op: "script", script: "state" });
  const seen = await first.read();
  expect(seen).toMatchObject({ id: "seen", eventId: expect.any(String) });
  first.send({ ack: seen.eventId });
  first.send({ id: "pending", op: "script", script: "inventory" });
  const pending = await first.read();
  expect(pending).toMatchObject({ id: "pending", result: { script: "inventory" }, eventId: expect.any(String) });
  await first.detach();

  const next = await worker(false);
  expect(await next.read()).toEqual(pending);
  expect(await next.read()).toMatchObject({ event: "chat", text: "while detached" });
  expect(await next.read()).toEqual(ready);
  expect((await readdir(root)).filter(name => name.endsWith(".jsonl"))).toEqual([]);
});

it("ends a disconnected session if its undelivered event queue overflows", async () => {
  const first = await worker(true, 8193);
  first.send({ idleUntil: null });
  await first.detach();
  expect(await relay.exited).toBe(0);
});

it("exits at the existing idle deadline when the controller disconnects", async () => {
  const first = await worker();
  const deadline = Date.now() + 120;
  first.send({ idleUntil: deadline });
  await first.detach();
  expect(await relay.exited).toBe(0);
  expect(Date.now()).toBeGreaterThanOrEqual(deadline - 5);
});

it("preserves the last committed deadline if a replacement worker disconnects during replay", async () => {
  // The relay waits for acknowledgements after 32 frames, before ready.
  const first = await worker(true, 33);
  const deadline = Date.now() + 500;
  first.send({ idleUntil: deadline });
  await first.detach();
  const replacement = await worker(false);
  expect(await replacement.read()).toMatchObject({ event: "chat" });
  await replacement.detach();
  expect(await Promise.race([relay.exited, delay(2000, "timeout")])).toBe(0);
  expect(Date.now()).toBeGreaterThanOrEqual(deadline - 5);
});

it("keeps a detached player available for active work after clearing a prior idle deadline", async () => {
  const first = await worker();
  first.send({ idleUntil: Date.now() - 1 });
  first.send({ idleUntil: null });
  await first.detach();
  await delay(60);
  expect(relay.exitCode).toBeNull();
  const next = await worker(false);
  expect(await next.read()).toMatchObject({ event: "chat", text: "while detached" });
  expect(await next.read()).toEqual(ready);
});

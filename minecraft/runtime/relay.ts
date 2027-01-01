import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { playerIdleMs, playerRuntime } from "../../src/minecraft/horizon.js";
import type { Frame } from "../../src/minecraft/modal.js";
import { Client } from "./client.js";

const [mode, testDir] = process.argv.slice(2);
const bin = fileURLToPath(new URL(".", import.meta.url));
const socket = join(testDir ?? "/tmp", "toybox.sock");

async function attach() {
  for (let i = 0; i < 60; i++) {
    const peer = createConnection(socket);
    const connected = await new Promise<boolean>(resolve => {
      peer.once("connect", () => resolve(true)).on("error", () => resolve(false));
    });
    if (!connected) { await delay(100); continue; }
    process.stdin.pipe(peer).pipe(process.stdout);
    peer.once("close", () => process.stdin.destroy());
    process.stdout.on("error", () => peer.destroy());
    return;
  }
  process.exitCode = 1;
}

// One live player per sandbox. A worker can reattach to this process and
// replay unacknowledged frames. Acknowledged events already live in SQLite.
function serve(protocol: string) {
  process.umask(0o077);
  if (testDir) mkdirSync(testDir, { recursive: true });
  const pending: { id: string; data: Buffer }[] = [];
  let bytes = 0;
  let controller: Socket | undefined;
  let idleUntil: number | null | undefined;
  let detachedTimeout: NodeJS.Timeout | undefined;
  let sent = 0;
  let announced = false;
  let login = true;
  let uuid: string | undefined;
  let ended = false;
  let closing: Promise<void> | undefined;
  let finished = false;
  let stopping: Promise<void> | undefined;
  const client = new Client(bin, emit, lost);
  const server = createServer(connection);
  const timeout = setTimeout(lost, 95_000);

  function pump() {
    if (!controller || controller.destroyed || controller.writableNeedDrain) return;
    while (sent < pending.length && sent < 32) {
      if (!controller.write(pending[sent++].data)) return;
    }
    if (!announced && uuid && !ended && !stopping && sent === pending.length) {
      announced = true;
      controller.write(JSON.stringify({ event: "ready", uuid }) + "\n");
    }
  }

  function emit(frame: Frame) {
    if (ended) return;
    const eventId = randomUUID();
    const data = Buffer.from(JSON.stringify({ ...frame, eventId, at: Date.now() }) + "\n");
    // Bound chat floods and long controller outages. Close the session if
    // delivery falls too far behind to safely preserve the ordered history.
    if (bytes + data.length > 8 * 1024 * 1024 || pending.length >= 8192) return finish();
    pending.push({ id: eventId, data });
    bytes += data.length;
    pump();
  }

  function finish() {
    if (finished) return;
    finished = ended = true;
    controller?.end();
    server.close();
    clearTimeout(timeout);
    clearTimeout(detachedTimeout);
    void (closing ??= client.close()).finally(() => process.exit());
  }

  function endSession(frame: Frame) {
    if (ended) return;
    emit(frame);
    ended = true;
    // Stop movement immediately, even if the worker has disconnected.
    closing = client.close().catch(() => {});
    setTimeout(finish, 15_000).unref();
  }

  function lost() {
    endSession({ event: "left", reason: "Horizon connection ended." });
  }

  function detach() {
    controller?.destroy();
    controller = undefined;
    // If the worker goes away, the sandbox entrypoint must still exit at
    // the idle deadline. A live worker owns the final task and session check.
    if (!ended && idleUntil !== null) {
      idleUntil ??= Date.now() + playerIdleMs;
      detachedTimeout = setTimeout(finish, Math.max(0, idleUntil - Date.now()));
    }
    if (!ended && uuid && !stopping) stopping = client.stop().then(() => {
      stopping = undefined;
      pump();
    }, lost);
  }

  function connection(peer: Socket) {
    if (controller) detach();
    clearTimeout(detachedTimeout);
    // Replay may be interrupted before ready. Keep the last committed
    // deadline or open-task exemption until a worker sends a new snapshot.
    controller = peer;
    announced = false;
    sent = 0;
    peer.on("error", () => peer.destroy()).on("drain", pump);
    peer.once("close", () => { if (controller === peer) detach(); });
    peer.write(JSON.stringify({ event: "attached", runtime: playerRuntime, login: login && !ended }) + "\n");
    pump();
    const reader = createInterface({ input: peer });
    reader.on("error", () => peer.destroy());
    reader.on("line", line => {
      if (controller !== peer) return;
      try {
        const cmd = JSON.parse(line);
        if (typeof cmd.ack === "string") {
          if (!sent || pending[0]?.id !== cmd.ack) return peer.destroy();
          bytes -= pending.shift()!.data.length;
          sent--;
          if (ended && !pending.length) return finish();
          return pump();
        }
        if (ended) return;
        if (login) {
          login = false;
          void client.start(cmd, protocol, !!testDir).then(id => { clearTimeout(timeout); uuid = id; pump(); }, lost);
          return;
        }
        if (!announced) return peer.destroy();
        if (cmd.idleUntil === null || Number.isSafeInteger(cmd.idleUntil)) {
          idleUntil = cmd.idleUntil;
          return;
        }
        if (typeof cmd.id !== "string") return peer.destroy();
        const id: string = cmd.id;
        if (cmd.op === "logout") return endSession({ id, result: { loggedOut: true } });
        void client.run(cmd).then(result => {
          if ("disconnect" in result) endSession({ id, result });
          else emit({ id, result });
        }, () => emit({ id, error: "Action interrupted or unavailable. Check the world before retrying." }));
      } catch { peer.destroy(); }
    });
  }

  process.once("SIGTERM", finish);
  process.once("SIGINT", finish);
  server.listen(socket);
}

if (mode === "attach") await attach();
else if (mode === "778" || mode === "779") serve(mode);
else throw new Error("Unsupported Minecraft protocol.");

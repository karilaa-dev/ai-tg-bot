import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { playerIdleMs } from "../../src/minecraft/horizon.js";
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

// One live player per sandbox. The volume contains only game events and
// responses, never credentials or incoming commands. Delivery is ordered.
// An attach replays the unacknowledged tail before accepting new work.
function serve(protocol: string) {
  process.umask(0o077);
  const volume = testDir ?? "/minecraft";
  mkdirSync(volume, { recursive: true });
  const journal = openSync(join(volume, randomUUID() + ".jsonl"), "wx+");
  const pending: { id: string; offset: number; size: number }[] = [];
  let end = 0;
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
      const row = pending[sent++];
      const data = Buffer.alloc(row.size);
      if (readSync(journal, data, 0, data.length, row.offset) !== data.length) throw new Error("Short journal read.");
      if (!controller.write(data)) return;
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
    writeFileSync(journal, data);
    pending.push({ id: eventId, offset: end, size: data.length });
    end += data.length;
    pump();
  }

  function finish() {
    if (finished) return;
    finished = ended = true;
    controller?.end();
    server.close();
    clearTimeout(timeout);
    clearTimeout(detachedTimeout);
    closeSync(journal);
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
    if (!ended && idleUntil !== null)
      detachedTimeout = setTimeout(finish, idleUntil === undefined ? playerIdleMs : Math.max(0, idleUntil - Date.now()));
    if (!ended && uuid && !stopping) stopping = client.stop().then(() => {
      stopping = undefined;
      pump();
    }, lost);
  }

  function connection(peer: Socket) {
    if (controller) detach();
    clearTimeout(detachedTimeout);
    controller = peer;
    announced = false;
    sent = 0;
    peer.on("error", () => peer.destroy()).on("drain", pump);
    peer.once("close", () => { if (controller === peer) detach(); });
    peer.write(JSON.stringify({ event: "attached", login: login && !ended }) + "\n");
    pump();
    const reader = createInterface({ input: peer });
    reader.on("error", () => peer.destroy());
    reader.on("line", line => {
      if (controller !== peer) return;
      try {
        const cmd = JSON.parse(line);
        if (typeof cmd.ack === "string") {
          if (!sent || pending[0]?.id !== cmd.ack) return peer.destroy();
          pending.shift();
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
        void client.run(cmd).then(result => emit({ id, result }),
          () => emit({ id, error: "Action interrupted or unavailable. Check the world before retrying." }));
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

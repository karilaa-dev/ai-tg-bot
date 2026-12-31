import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { PNG } from "pngjs";
import { TokenVault } from "../../src/minecraft/account.js";
import { connectPlayer, PlayerGone, type GameProvider } from "../../src/minecraft/modal.js";
import { pingServer } from "../../src/minecraft/server.js";
import { MinecraftSetup } from "../../src/minecraft/setup.js";
import type { MinecraftStore } from "../../src/minecraft/store.js";
import type { ServerInfo } from "../../src/minecraft/types.js";


function head() {
  const face = new PNG({ width: 8, height: 8 });
  for (let y = 0; y < 8; ++y) for (let x = 0; x < 8; ++x) {
    const i = (y * 8 + x) * 4;
    const color = y < 2 || y === 2 && x < 4 ? [57,42,65] : y === 4 && [2,5].includes(x) ? [26,81,72] :
      y === 6 && [3,4].includes(x) ? [151,88,76] : [236,183,134];
    face.data.set([...color, 255], i);
  }
  return PNG.sync.write(face).toString("base64");
}
export const astraProfile = { name: "astra", head: head(), uuid: "91f9ab1d66743a86a2f5c4efda3fc91e" };
const port = Number(process.env.CALCITE_TEST_PORT ?? "25565");
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid test port.");
export const calciteAddress = "localhost:" + port;
export const target = { host: "localhost", port, ip: "127.0.0.1", socketPort: port, socket: "127.0.0.1:" + port };
export function testSetup(store: MinecraftStore, status?: ServerInfo) {
  return new MinecraftSetup(store, {
    async start() { return { code: "TEST-ONLY", url: "https://www.microsoft.com/link", expiresAt: Date.now() + 60000, interval: status?.address === "test.local" ? 20 : 1200, device: "fixture" }; },
    async exchange() { return { access: "unused", refresh: "unused" }; },
    async session() { return { profile: astraProfile, token: "local-test" }; },
  }, new TokenVault(randomBytes(32).toString("hex")), async address => {
    if (status && address === "second.example.net") return { ...status, address, motd: "Second world" };
    if (address !== (status?.address ?? calciteAddress)) throw new Error("Test server mismatch");
    return status ?? pingServer(address, target);
  }, async name => {
    if (name.toLowerCase() === astraProfile.name) return astraProfile;
    if (name.toLowerCase() === "builder") return { uuid: "a".repeat(32), name: "Builder" };
    throw new Error("Unknown test owner");
  });
}
// Only the live test uses this transport. It cannot select an arbitrary
// offline identity or destination. The same relay handles both environments.
export function calciteProvider(root: string): GameProvider {
  const child = (mode: "serve" | "attach") => spawn("python3", ["-I", "-c", `
import sys, asyncio
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[3]).parent))
import relay
relay.ROOT = Path(sys.argv[1])
relay.SOCKET = str(relay.ROOT / "player.sock")
asyncio.run(relay.bridge() if sys.argv[2] == "attach" else relay.serve("779", [sys.argv[3], "--offline-test"]))
`, root, mode, resolve(process.env.MINECRAFT_PLAYER_DIR ?? "../toybox-azalea/dist", "player-779")], { env: { PATH: process.env.PATH } });
  let proc: ReturnType<typeof child> | undefined;
  return {
    async open(bot, token, event, lost) {
      if (bot.profile.uuid !== astraProfile.uuid || (token && token !== "local-test")) throw new PlayerGone();
      if (token) {
        proc = child("serve");
        proc.stderr.resume();
      }
      if (!proc || proc.exitCode !== null) throw new PlayerGone();
      const bridge = child("attach");
      const exit = new Promise<number>(resolve => bridge.once("exit", code => resolve(code ?? -1)));
      const player = proc;
      const ended = new Promise<void>(resolve => player.once("exit", () => resolve()));
      return connectPlayer({ detach() { bridge.kill(); },
        async terminate() { if (player.exitCode === null) await ended; } }, {
        stdin: Writable.toWeb(bridge.stdin) as WritableStream<Uint8Array>,
        stdout: Readable.toWeb(bridge.stdout) as unknown as ReadableStream<Uint8Array>,
        stderr: Readable.toWeb(bridge.stderr) as unknown as ReadableStream<Uint8Array>,
        wait: () => exit,
      }, astraProfile.uuid, token ? { ...target, name: astraProfile.name, uuid: astraProfile.uuid, token: "" } : undefined, event, lost);
    },
    async terminate() { proc?.kill(); },
    close() { proc?.kill(); },
  };
}

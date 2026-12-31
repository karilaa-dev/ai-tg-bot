import { generateKeyPairSync } from "node:crypto";
import { agree, DeviceChannel, publicPart } from "../../src/devices/channel.js";
import { DeviceConnection } from "../../src/devices/connection.js";
import type { DeviceHub } from "../../src/devices/hub.js";

export function enrollment(invitation: string, machine: { name: string; platform: string; defaultFolder: string }) {
  const [, code, key] = invitation.split(".");
  const secret = generateKeyPairSync("x25519").privateKey;
  const peer = publicPart(secret);
  const channel = new DeviceChannel(agree(secret, key!), `pair/${key}/${peer}`, "client");
  return { peer, payload: channel.encode(JSON.stringify({ code, ...machine })) };
}

export async function registerComputer(hub: DeviceHub, owner: number, machine: Parameters<typeof enrollment>[1]) {
  const before = new Set((await hub.list(owner)).map(row => row.id));
  const request = enrollment(hub.pair(owner).code, machine);
  await hub.secureEnroll(request);
  return { id: (await hub.list(owner)).find(row => !before.has(row.id))!.id, peer: request.peer };
}

// Only in-memory executor and socket tests stub the encrypted transport.
class InMemoryChannel extends DeviceChannel {
  override encode(value: string) { return value; }
  override decode(value: string) { return value; }
}
export function testConnection(id: string, owner: number, logger?: ConstructorParameters<typeof DeviceConnection>[3]) {
  const client = new DeviceConnection(id, owner, { challenge: "test", channel: new InMemoryChannel(Buffer.alloc(32), "test") }, logger);
  client.autoEnabled = true;
  return client;
}

export const testCapabilities = JSON.stringify({ action: "capabilities", full: false, sandbox: "", clientVersion: "0.0.12",
  codexVersion: "0.180.0", clientUpdate: false, codexUpdate: false });

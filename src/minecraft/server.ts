import { lookup, resolveSrv } from "node:dns/promises";
import { createConnection, isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { PNG } from "pngjs";
import { z } from "zod";
import { WebHttpError } from "../web/auth.js";
import { png } from "./account.js";
import { protocol, type ServerInfo } from "./types.js";

const invalid = () => new WebHttpError(400, "Enter a public Java server address, with an optional port.");
const failure = () => new WebHttpError(422, "Couldn’t get this server’s status. Check its address and port.");
export function addressParts(value: string) {
  const match = /^(?:\[([0-9a-f:]+)\]|([a-z0-9.-]+))(?::(\d{1,5}))?$/i.exec(value.trim());
  if (!match) throw invalid();
  const host = (match[1] || match[2]).toLowerCase();
  const port = Number(match[3] ?? "25565");
  if (!port || port > 65535 || host.length > 253 || (match[1] && isIP(host) !== 6)
    || (!isIP(host) && (!host.includes(".") || host.split(".").some(part =>
      !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))))) throw invalid();
  return { host, port, srv: !match[3] && !isIP(host) };
}
export function publicAddress(address: string) {
  return isIP(address) !== 0 && ipaddr.parse(address).range() === "unicast";
}

// Pin the validated numeric destination for both the status query and game
// handshake. Never hand a hostname to a second resolver in the game client.
export async function resolveServer(address: string) {
  const { host, port, srv } = addressParts(address);
  const record = srv ? await resolveSrv("_minecraft._tcp." + host).then(records =>
    records.sort((a, b) => a.priority - b.priority)[0], () => undefined) : undefined;
  const target = record?.name ?? host;
  const socketPort = record?.port ?? port;
  if (!target || !socketPort) throw invalid();
  const ips = await lookup(target, { all: true });
  if (!ips.length || !ips.every(ip => publicAddress(ip.address))) throw invalid();
  const ip = (ips.find(ip => ip.family === 4) ?? ips[0]).address;
  return { host, port, ip, socketPort, socket: (isIP(ip) === 6 ? "[" + ip + "]" : ip) + ":" + socketPort };
}
function encode(n: number) {
  const bytes: number[] = [];
  do { bytes.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n);
  return Buffer.from(bytes);
}
function size(buffer: Buffer, start = 0) {
  let result = 0;
  for (let i = start; i < start + 3; i++) {
    if (i === buffer.length) return;
    const next = buffer[i];
    result |= (next & 127) << ((i - start) * 7);
    if (!(next & 128)) return { length: result, start: i + 1 };
  }
  throw failure();
}
function description(value: unknown, depth = 0): string {
  if (depth > 12) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(item => description(item, depth + 1)).join("");
  if (!value || typeof value !== "object") return "";
  const o = value as Record<string, unknown>;
  return description(o.text ?? o.translate, depth + 1) + description(o.extra, depth + 1);
}
const count = z.number().int().nonnegative().optional();
export function parseStatus(address: string, input: unknown): ServerInfo {
  const info = z.object({ description: z.unknown(), version: z.object({ name: z.string(), protocol: z.number().int() }),
    favicon: z.string().optional(), players: z.object({ online: count, max: count }).optional() }).parse(input);
  const clean = (s: string) => s.replace(/§[0-9a-fk-orx]|[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gi, "");
  let icon: string | undefined;
  if (info.favicon?.startsWith("data:image/png;base64,")) {
    try {
      const image = png(Buffer.from(info.favicon.slice(22), "base64"));
      if (image.height === 64) icon = PNG.sync.write(image).toString("base64");
    } catch { /* A server can omit its icon or send a broken one. */ }
  }
  return { address, motd: clean(description(info.description)).slice(0, 512), icon, version: clean(info.version.name).slice(0, 80),
    protocol: info.version.protocol, online: info.players?.online, max: info.players?.max };
}
export async function serverStatus(address: string): Promise<ServerInfo> {
  const target = await resolveServer(address).catch(e => { throw e instanceof WebHttpError ? e : failure(); });
  return pingServer(address, target);
}
export function pingServer(address: string, target: Awaited<ReturnType<typeof resolveServer>>): Promise<ServerInfo> {
  const handshake = Buffer.concat([Buffer.of(0), encode(protocol), encode(target.host.length), Buffer.from(target.host),
    Buffer.of(target.port >>> 8, target.port & 255, 1)]);
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: target.ip, port: target.socketPort });
    const response = Buffer.alloc(131072);
    let used = 0;
    const stop = () => { socket.destroy(); reject(failure()); };
    const timer = setTimeout(stop, 5000);
    socket.once("error", stop).once("close", () => { clearTimeout(timer); reject(failure()); });
    socket.once("connect", () => socket.write(Buffer.concat([encode(handshake.length), handshake, Buffer.of(1, 0)])));
    socket.on("data", data => {
      try {
        if (used + data.length > response.length) return stop();
        used += Buffer.from(data).copy(response, used);
        const packet = response.subarray(0, used);
        const frame = size(packet);
        if (!frame || frame.length + frame.start > used) return;
        const body = size(packet, frame.start + 1);
        if (packet[frame.start] !== 0 || !body || body.start + body.length !== frame.start + frame.length) return stop();
        resolve(parseStatus(address, JSON.parse(packet.toString("utf8", body.start, body.start + body.length))));
        socket.destroy();
      } catch { stop(); }
    });
  });
}

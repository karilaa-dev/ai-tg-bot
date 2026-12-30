import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync,
  hkdfSync, randomBytes, type KeyObject } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";

// One stable key per site, outside of the user file store. Never regenerate a
// damaged identity or follow a symlink. Test hubs use ephemeral keys.
export function loadDeviceIdentity(file: string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, generateKeyPairSync("x25519").privateKey.export({ format: "pem", type: "pkcs8" }),
      { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1024 || (stat.mode & 0o077)) throw new Error("Unsafe device key permissions");
    return createPrivateKey(readFileSync(fd));
  } finally { closeSync(fd); }
}

export const keyText = z.string().length(44).refine(value => {
  const bytes = Buffer.from(value, "base64");
  return bytes.length === 32 && bytes.toString("base64") === value;
});
export function publicPart(privateKey: KeyObject) {
  if (privateKey.asymmetricKeyType !== "x25519") throw new Error("Invalid device identity");
  return Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x!, "base64url").toString("base64");
}

export function agree(privateKey: KeyObject, peer: string) {
  const x = Buffer.from(keyText.parse(peer), "base64").toString("base64url");
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "X25519", x } });
  const shared = diffieHellman({ privateKey, publicKey });
  if (shared.equals(Buffer.alloc(32))) throw new Error("Invalid peer");
  return shared;
}

const aad = Buffer.from("ai-karilaa/v2");
export class DeviceChannel {
  private sent = 0;
  private received = 0;
  private readonly outbound: Buffer;
  private readonly inbound: Buffer;

  // Bind both identities, purpose and challenges. Each direction gets an
  // independent key and strictly ordered 96-bit nonces. No resynchronization.
  constructor(shared: Buffer, context: string, role: "client" | "server" = "server") {
    const derive = (direction: string) => Buffer.from(hkdfSync("sha256", shared, context, "ai-karilaa/v2/" + direction, 32));
    this.outbound = derive(role);
    this.inbound = derive(role === "server" ? "client" : "server");
  }

  private nonce(index: number) {
    if (index >= 2 ** 32) throw new Error("Reconnect required");
    return Buffer.from(String(index).padStart(12, "0"));
  }

  encode(plain: string) {
    const cipher = createCipheriv("aes-256-gcm", this.outbound, this.nonce(this.sent++));
    cipher.setAAD(aad);
    return Buffer.concat([cipher.update(plain, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  }

  decode(frame: string) {
    const data = Buffer.from(frame, "base64");
    if (data.length < 16 || data.toString("base64") !== frame) throw new Error("Invalid frame");
    const cipher = createDecipheriv("aes-256-gcm", this.inbound, this.nonce(this.received++));
    cipher.setAAD(aad);
    cipher.setAuthTag(data.subarray(-16));
    return Buffer.concat([cipher.update(data.subarray(0, -16)), cipher.final()]).toString("utf8");
  }
}

export function pairingChannel(identity: KeyObject, peer: string) {
  return new DeviceChannel(agree(identity, peer), `pair/${publicPart(identity)}/${peer}`);
}

export function liveChannel(identity: KeyObject, peer: string, nonce: string) {
  const challenge = randomBytes(32).toString("base64");
  const context = `live/${publicPart(identity)}/${peer}/${keyText.parse(nonce)}/${challenge}`;
  return { challenge, channel: new DeviceChannel(agree(identity, peer), context) };
}

const version = z.string().max(20).regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/);
export const Capabilities = z.object({
  action: z.literal("capabilities"), full: z.boolean(), sandbox: z.enum(["", "mxc", "elevated"]),
  uploadRevisions: z.boolean().optional(), verifiedToolImageSnapshots: z.boolean().optional(),
  clientVersion: version, codexVersion: version.or(z.literal("")), clientUpdate: z.boolean(), codexUpdate: z.boolean(),
});

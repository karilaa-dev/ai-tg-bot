import type { WebPasskeyStore } from "../../src/web/passkey-store.js";
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

/** Just enough CBOR for attestation objects and COSE keys: integers, byte and text strings, and maps. */
function cbor(value: unknown): Buffer {
  const head = (major: number, length: number) => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 256) return Buffer.from([(major << 5) | 24, length]);
    if (length < 65_536) return Buffer.from([(major << 5) | 25, length >> 8, length & 255]);
    const bytes = Buffer.alloc(5); bytes[0] = (major << 5) | 26; bytes.writeUInt32BE(length, 1); return bytes;
  };
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (value instanceof Uint8Array) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === "string") { const text = Buffer.from(value, "utf8"); return Buffer.concat([head(3, text.length), text]); }
  const entries = value instanceof Map ? [...value] : Object.entries(value as object);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest();
const b64 = (data: Buffer | Uint8Array) => Buffer.from(data).toString("base64url");

interface Credential { id: Buffer; key: KeyObject; userHandle: string; counter: number }
type Options = { challenge: string; rp?: { id?: string }; rpId?: string; user?: { id: string } };

/** A discoverable ES256 authenticator in memory, producing the JSON a browser would send after `toJSON()`. */
export class SoftAuthenticator {
  readonly credentials: Credential[] = [];
  /** `roaming` imitates a security key: a cross-platform USB authenticator instead of this device's own. */
  constructor(private readonly origin: string, readonly aaguid = Buffer.from("ea9b8d664d011d213ce4b6b48cb575d4", "hex"), private readonly roaming = false) {}

  private get attachment() { return this.roaming ? "cross-platform" : "platform"; }

  private authData(rpId: string, flags: number, counter: number, attested?: Buffer) {
    const count = Buffer.alloc(4); count.writeUInt32BE(counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), count, ...(attested ? [attested] : [])]);
  }

  /** `origin` overrides the origin written into the client data, to imitate a phishing page. */
  register(options: Options, { origin = this.origin } = {}) {
    const rpId = options.rp?.id ?? new URL(origin).hostname;
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" });
    const id = randomBytes(16);
    const cose = cbor(new Map<number, number | Buffer>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]));
    const length = Buffer.alloc(2); length.writeUInt16BE(id.length);
    // UP, UV, backup eligible, backed up, attested credential data.
    const authData = this.authData(rpId, 0x01 | 0x04 | 0x08 | 0x10 | 0x40, 0, Buffer.concat([this.aaguid, length, id, cose]));
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin, crossOrigin: false }));
    this.credentials.push({ id, key: privateKey, userHandle: options.user!.id, counter: 0 });
    return {
      id: b64(id), rawId: b64(id), type: "public-key", authenticatorAttachment: this.attachment, clientExtensionResults: {},
      response: { clientDataJSON: b64(clientData), attestationObject: b64(cbor({ fmt: "none", attStmt: {}, authData })), transports: this.roaming ? ["usb"] : ["internal"] },
    };
  }

  /** Signs with the newest credential unless another is chosen; `counter` replays an older signature count. */
  authenticate(options: Options, { credential = this.credentials.at(-1)!, origin = this.origin, counter }: { credential?: Credential; origin?: string; counter?: number } = {}) {
    const rpId = options.rpId ?? new URL(origin).hostname;
    const signCount = counter ?? ++credential.counter;
    const authData = this.authData(rpId, 0x01 | 0x04 | 0x08 | 0x10, signCount);
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin, crossOrigin: false }));
    const signature = sign("sha256", Buffer.concat([authData, sha256(clientData)]), credential.key);
    return {
      id: b64(credential.id), rawId: b64(credential.id), type: "public-key", authenticatorAttachment: this.attachment, clientExtensionResults: {},
      response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature), userHandle: credential.userHandle },
    };
  }
}

/** Saves `count` placeholder passkeys for an account straight into the store, to reach the limit quickly. */
export async function fillPasskeys(store: WebPasskeyStore, userId: number, count: number): Promise<void> {
  await store.ensureAccount(userId);
  for (let index = 0; index < count; index++) {
    await store.add({
      id: randomBytes(16).toString("base64url"), userId, publicKey: randomBytes(77), counter: 0, transports: ["internal"],
      deviceType: "multiDevice", backedUp: true, aaguid: "00000000-0000-0000-0000-000000000000", name: "",
    }, Number.MAX_SAFE_INTEGER);
  }
}

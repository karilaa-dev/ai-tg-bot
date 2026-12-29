import { imageMimeTypes, isAudioMime, isVideoMime } from "../../media.js";

const chunk = 1024 * 1024;
const utf8 = new TextEncoder();
type Exchange = { key: string; session: string };
type Relay = (init: RequestInit) => Promise<Response>;

// The PC publishes an ephemeral X25519 public key per connection. Each
// browser transfer gets a new key pair. Neither private key enters the relay.
async function exchange({ key, session }: Exchange, action: "upload" | "preview") {
  const subtle = crypto.subtle;
  if (!subtle) throw new Error("Use a current browser over HTTPS to open computer files.");
  const own = await subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
  const remote = await subtle.importKey("raw", Uint8Array.from(atob(key), c => c.charCodeAt(0)), "X25519", false, []);
  const shared = await subtle.deriveBits({ name: "X25519", public: remote }, own.privateKey, 256);
  const input = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const aes = await subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: utf8.encode(session),
    info: utf8.encode("ai-karilaa-file-v1/" + action) }, input, { name: "AES-GCM", length: 256 }, false,
      [action === "upload" ? "encrypt" : "decrypt"]);
  const raw = await subtle.exportKey("raw", own.publicKey);
  const peer = btoa(String.fromCharCode(...new Uint8Array(raw)));
  return { aes, headers: { "X-File-Peer": peer, "X-File-Session": session } };
}

function algorithm(iv: Uint8Array<ArrayBuffer>, offset: number, end: boolean) {
  return { name: "AES-GCM", iv, additionalData: utf8.encode(offset + "/" + (end ? 1 : 0)) };
}

export async function uploadComputerFile(file: File, init: Exchange, send: Relay) {
  const { aes, headers } = await exchange(init, "upload");
  for (let offset = 0; offset < file.size; offset += chunk) {
    const data = await file.slice(offset, offset + chunk).arrayBuffer();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = await crypto.subtle.encrypt(algorithm(iv, offset, offset + chunk >= file.size), aes, data);
    const response = await send({ method: "POST", body: new Blob([iv, sealed], { type: "application/octet-stream" }),
      headers: { ...headers, "X-File-Offset": String(offset) } });
    if (!response.ok) throw new Error((await response.json() as { error?: string }).error ?? "Could not upload this file.");
  }
  return init.session;
}

export async function previewComputerFile(manifest: Response, send: Relay) {
  const init = await manifest.json() as Exchange & { size: number; mime?: string };
  const { aes, headers } = await exchange(init, "preview");
  const pieces: ArrayBuffer[] = [];
  for (let offset = 0; offset < init.size || offset === 0; offset += chunk) {
    const response = await send({ method: "POST", headers: { ...headers, "X-File-Size": String(init.size), "X-File-Offset": String(offset) } });
    if (!response.ok) return response;
    const sealed = new Uint8Array(await response.arrayBuffer());
    const plaintext = await crypto.subtle.decrypt(algorithm(sealed.subarray(0, 12), offset, offset + chunk >= init.size), aes, sealed.subarray(12));
    if (plaintext.byteLength !== Math.min(chunk, init.size - offset)) throw new Error("The file changed. Please try again.");
    pieces.push(plaintext);
  }
  const mime = (init.mime ?? "").split(";")[0]!.trim().toLowerCase();
  const type = imageMimeTypes.includes(mime) || isAudioMime(mime) || isVideoMime(mime) ? mime
    : /^(text\/(plain|csv|markdown)|application\/json)$/.test(mime) ? "text/plain" : "application/octet-stream";
  return new Response(new Blob(pieces, { type }), { headers: { "Cache-Control": "no-store", "X-Karilaa-Computer": "1" } });
}

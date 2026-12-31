import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PNG } from "pngjs";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { Profile } from "./types.js";
import { WebHttpError } from "../web/auth.js";

// afkfleet's public application ID is tied to the Live endpoints, scope and Xbox ticket format.
// User credentials come only from the device-code exchange.
// https://github.com/noah-gabel/afkfleet/tree/bcf56398750129ecc426eade5547526b367578c2/crates/fleet-server/src/infra/msauth
const afkfleetClientId = "00000000441cc96b";
const microsoft = "https://login.microsoftonline.com/consumers/oauth2/v2.0/";
const minecraft = "https://api.minecraftservices.com/";
const live = "https://login.live.com/";
const token = z.string().min(1).max(32768);
const id = z.string().regex(/^[a-f0-9]{32}$/i).transform(v => v.toLowerCase());
const nickname = z.string().regex(/^[a-zA-Z0-9_]{1,16}$/);
const profile = z.object({ id, name: nickname });
const authError = () => new WebHttpError(422, "Could not verify a Minecraft Java profile. Check your account and sign in again.");

export class TokenVault {
  private readonly key: Buffer;
  constructor(hex: string) {
    this.key = Buffer.from(hex, "hex");
    if (this.key.length !== 32) throw new Error("Invalid Minecraft token key");
  }
  seal(owner: number, value: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from("minecraft:" + owner));
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64");
  }
  open(owner: number, envelope: string) {
    const bytes = Buffer.from(envelope, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from("minecraft:" + owner));
    cipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString();
  }
}

async function bounded(response: Response, limit = 128 * 1024) {
  const reader = response.body?.getReader();
  if (!reader) throw authError();
  const parts: Buffer[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      if ((size += next.value.length) > limit) throw authError();
      parts.push(Buffer.from(next.value));
    }
    return Buffer.concat(parts);
  } finally { await reader.cancel().catch(() => {}); }
}
async function request(url: string, options: RequestInit = {}, poll = false) {
  const timeout = AbortSignal.timeout(15000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const res = await fetch(url, { ...options, redirect: "error", signal });
  if (!res.ok && !(poll && res.status === 400)) { await res.body?.cancel(); throw authError(); }
  const bytes = await bounded(res);
  // A parser error can include response bytes. Never propagate token fragments.
  try { return JSON.parse(bytes.toString()) as unknown; }
  catch { throw authError(); }
}
function post(url: string, body: object, signal?: AbortSignal) {
  return request(url, { method: "POST", signal, headers: { "Content-Type": "application/json", "x-xbl-contract-version": "1" }, body: JSON.stringify(body) });
}

export function png(bytes: Buffer) {
  if (bytes.length > 65536 || bytes.length < 33 || bytes.readUInt32BE(16) !== 64 || ![32, 64].includes(bytes.readUInt32BE(20))) {
    throw new Error("Unexpected texture dimensions");
  }
  return PNG.sync.read(bytes, { checkCRC: true });
}
export function headImage(bytes: Buffer) {
  const skin = png(bytes);
  const head = new PNG({ width: 8, height: 8 });
  PNG.bitblt(skin, head, 8, 8, 8, 8, 0, 0);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
    const from = ((8 + y) * 64 + x + 40) * 4;
    const to = (y * 8 + x) * 4;
    const alpha = skin.data[from + 3] / 255;
    for (let c = 0; c < 3; c++) head.data[to + c] = Math.round(head.data[to + c] * (1 - alpha) + skin.data[from + c] * alpha);
    head.data[to + 3] = 255;
  }
  return PNG.sync.write(head).toString("base64");
}
async function skin(url?: string, signal?: AbortSignal) {
  const hash = url?.match(/^https?:\/\/textures\.minecraft\.net\/texture\/([a-f0-9]{32,64})$/i)?.[1];
  if (!hash) return;
  const timeout = AbortSignal.timeout(5000);
  const res = await fetch("https://textures.minecraft.net/texture/" + hash, {
    redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) { await res.body?.cancel(); return; }
  return headImage(await bounded(res, 65536));
}
export async function resolvePlayer(name: string) {
  const account = profile.parse(await request(minecraft + "minecraft/profile/lookup/name/" + nickname.parse(name)));
  if (account.name.toLowerCase() !== name.toLowerCase()) throw authError();
  return { name: account.name, uuid: account.id };
}

export class MinecraftAuth {
  private readonly clientId: string;
  readonly flow: AppConfig["MINECRAFT_AUTH_FLOW"];

  constructor(clientId?: string, flow: AppConfig["MINECRAFT_AUTH_FLOW"] = "microsoft") {
    this.clientId = clientId || afkfleetClientId;
    this.flow = clientId ? flow : "afkfleet";
  }
  private get scope() {
    return this.flow === "afkfleet" ? "service::user.auth.xboxlive.com::MBI_SSL" : "XboxLive.signin offline_access";
  }
  async start(signal?: AbortSignal) {
    const body = new URLSearchParams({ client_id: this.clientId, scope: this.scope });
    const legacy = this.flow === "afkfleet";
    if (legacy) body.set("response_type", "device_code");
    const data = z.object({ user_code: z.string().min(1), device_code: token, verification_uri: z.url(),
      interval: z.number().optional(), expires_in: z.number().positive() }).parse(await request(legacy ? live + "oauth20_connect.srf" : microsoft + "devicecode", {
      method: "POST", signal, body,
    }));
    const url = new URL(data.verification_uri);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !["www.microsoft.com", "microsoft.com", "login.microsoftonline.com", "aka.ms"].includes(url.hostname)) throw authError();
    return { code: data.user_code, device: data.device_code, url: url.href, interval: Math.max(data.interval ?? 5, 5) * 1000,
      expiresAt: Date.now() + Math.min(1800, data.expires_in) * 1000 };
  }
  async exchange(input: { device: string } | { refresh: string }, signal?: AbortSignal) {
    const body = new URLSearchParams({ client_id: this.clientId });
    const url = new URL(this.flow === "afkfleet" ? live + "oauth20_token.srf" : microsoft + "token");
    if ("device" in input) {
      if (this.flow === "afkfleet") url.searchParams.set("client_id", this.clientId);
      body.set("grant_type", "urn:ietf:params:oauth:grant-type:device_code");
      body.set("device_code", input.device);
    } else {
      body.set("grant_type", "refresh_token");
      body.set("refresh_token", input.refresh);
      body.set("scope", this.scope);
    }
    const value = await request(url.href, { method: "POST", signal, body }, true);
    const error = z.object({ error: z.enum(["authorization_pending", "slow_down"]) }).safeParse(value);
    if ("device" in input && error.success) return error.data.error;
    const result = z.object({ access_token: token, refresh_token: token.optional() }).parse(value);
    return { access: result.access_token, refresh: token.parse(result.refresh_token ?? ("refresh" in input && input.refresh)) };
  }
  async session(access: string, loadHead: boolean, signal?: AbortSignal) {
    const xbox = z.object({ Token: token }).parse(await post("https://user.auth.xboxlive.com/user/authenticate", {
      Properties: { AuthMethod: "RPS", SiteName: "user.auth.xboxlive.com", RpsTicket: this.flow === "afkfleet" ? access : "d=" + access },
      RelyingParty: "http://auth.xboxlive.com", TokenType: "JWT",
    }, signal));
    const xsts = z.object({ Token: token, DisplayClaims: z.object({ xui: z.array(z.object({ uhs: token })).min(1) }) })
      .parse(await post("https://xsts.auth.xboxlive.com/xsts/authorize", {
        Properties: { SandboxId: "RETAIL", UserTokens: [xbox.Token] },
        RelyingParty: "rp://api.minecraftservices.com/", TokenType: "JWT",
      }, signal));
    const game = z.object({ access_token: token }).parse(await post(minecraft + "authentication/login_with_xbox", {
      identityToken: "XBL3.0 x=" + xsts.DisplayClaims.xui[0].uhs + ";" + xsts.Token,
    }, signal));
    const headers = { Authorization: "Bearer " + game.access_token };
    const data = profile.extend({ skins: z.array(z.object({ url: z.string(), state: z.string() })).optional() })
      .parse(await request(minecraft + "minecraft/profile", { headers, signal }));
    const result: Profile = { uuid: data.id, name: data.name };
    if (loadHead) result.head = await skin(data.skins?.find(s => s.state === "ACTIVE")?.url, signal).catch(() => undefined);
    return { profile: result, token: game.access_token };
  }
}

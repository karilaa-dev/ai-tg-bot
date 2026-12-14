import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { AppConfig } from "../config.js";
import type { ChatPasskey, ChatPasskeys, ChatProfile } from "./chat-types.js";
import { WebHttpError } from "./auth.js";
import { passkeyProvider } from "./passkey-providers.js";
import type { StoredPasskey, WebPasskeyStore } from "./passkey-store.js";

export const MAX_PASSKEYS = 20;
export const MAX_PASSKEY_NAME = 64;
const CEREMONY_MS = 5 * 60_000;
const MAX_CEREMONIES = 4_096;
const RP_NAME = "AI KaRiLaA";
// Ed25519, P-256 and RSA cover platform passkeys, password managers and security keys.
const ALGORITHMS = [-8, -7, -257];

const base64url = z.string().min(1).max(16_384).regex(/^[A-Za-z0-9_-]+$/);
const transports = z.array(z.enum(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"])).max(8);
// Some password managers omit clientExtensionResults when there are no extension outputs.
const extensions = z.record(z.string(), z.unknown()).default({});
const RegistrationSchema = z.object({
  id: base64url, rawId: base64url, type: z.literal("public-key"),
  response: z.object({
    clientDataJSON: base64url, attestationObject: base64url,
    authenticatorData: base64url.optional(), transports: transports.optional(),
    publicKeyAlgorithm: z.number().int().optional(), publicKey: base64url.optional(),
  }),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: extensions,
});
const AuthenticationSchema = z.object({
  id: base64url, rawId: base64url, type: z.literal("public-key"),
  response: z.object({
    clientDataJSON: base64url, authenticatorData: base64url, signature: base64url,
    userHandle: base64url.optional(),
  }),
  authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
  clientExtensionResults: extensions,
});
export const PasskeyNameSchema = z.string().trim().max(256).refine(value => Array.from(value).length <= MAX_PASSKEY_NAME);
// Request bodies shared by the chat and admin passkey routes.
export const PasskeyOptionsSchema = z.object({}).strict();
export const PasskeyCredentialSchema = z.object({ credential: z.unknown() }).strict();
export const PasskeyRenameSchema = z.object({ name: PasskeyNameSchema }).strict();
export const PasskeyIdSchema = z.string().min(1).max(1_400).regex(/^[A-Za-z0-9_-]+$/);

type Ceremony = { purpose: "login"; expires: number } | { purpose: "register"; userId: number; expires: number };
type PasskeyConfig = Pick<AppConfig, "WEB_PUBLIC_URL">;

/** The website's canonical origin decides the relying party; requests can never choose it. */
export function passkeyRelyingParty(publicUrl: string | undefined): { rpId: string; origin: string } | undefined {
  if (!publicUrl) return undefined;
  const url = new URL(publicUrl);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  // WebAuthn needs a domain; browsers treat only HTTPS and localhost as secure enough for it.
  if (isIP(hostname) !== 0 || (url.protocol !== "https:" && hostname !== "localhost")) return undefined;
  return { rpId: hostname, origin: url.origin };
}

/** Reads the challenge the browser signed, so the ceremony it answers can be looked up and consumed. */
function signedChallenge(clientDataJSON: string): string {
  try {
    const data: unknown = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8"));
    if (typeof data === "object" && data !== null && "challenge" in data && typeof data.challenge === "string") return data.challenge;
  } catch { /* Reported below. */ }
  throw new WebHttpError(400, "The passkey response is invalid. Try again.");
}

/** Server-side WebAuthn for the website: challenges, verification and the account's credentials. */
export class WebPasskeys {
  private readonly ceremonies = new Map<string, Ceremony>();

  constructor(private readonly config: PasskeyConfig, private readonly store: WebPasskeyStore, private readonly now: () => number = Date.now) {}

  get available() { return passkeyRelyingParty(this.config.WEB_PUBLIC_URL) !== undefined; }

  private relyingParty() {
    const party = passkeyRelyingParty(this.config.WEB_PUBLIC_URL);
    if (!party) throw new WebHttpError(503, "Passkeys are not available on this website.");
    return party;
  }

  /** Returns the challenge bytes; the browser echoes them back Base64URL-encoded, which keys the ceremony. */
  private begin(ceremony: Ceremony): Uint8Array<ArrayBuffer> {
    const now = this.now();
    for (const [challenge, entry] of this.ceremonies) if (entry.expires <= now) this.ceremonies.delete(challenge);
    if (this.ceremonies.size >= MAX_CEREMONIES) throw new WebHttpError(503, "Sign-in is busy. Try again shortly.");
    const challenge = new Uint8Array(randomBytes(32));
    this.ceremonies.set(Buffer.from(challenge).toString("base64url"), ceremony);
    return challenge;
  }

  /** Each challenge answers exactly one ceremony, even when verification later fails. */
  private finish(challenge: string): Ceremony {
    const ceremony = this.ceremonies.get(challenge);
    this.ceremonies.delete(challenge);
    if (!ceremony || ceremony.expires <= this.now()) throw new WebHttpError(400, "The passkey request expired. Try again.");
    return ceremony;
  }

  async loginOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const { rpId } = this.relyingParty();
    const challenge = this.begin({ purpose: "login", expires: this.now() + CEREMONY_MS });
    // An empty allow list asks for a discoverable passkey, so nobody has to type an account name.
    return generateAuthenticationOptions({ rpID: rpId, challenge, allowCredentials: [], userVerification: "preferred", timeout: CEREMONY_MS });
  }

  /** Returns the Telegram user ID that owns the verified passkey. */
  async authenticate(input: unknown): Promise<number> {
    const { rpId, origin } = this.relyingParty();
    const response = AuthenticationSchema.parse(input) as AuthenticationResponseJSON;
    const challenge = signedChallenge(response.response.clientDataJSON);
    if (this.finish(challenge).purpose !== "login") throw new WebHttpError(400, "The passkey request expired. Try again.");
    const stored = await this.store.get(response.id);
    if (!stored) throw new WebHttpError(404, "This passkey is not registered here. Sign in with Telegram, then add a new passkey in Settings.");
    const account = await this.store.account(stored.userId);
    if (!account || (response.response.userHandle !== undefined && response.response.userHandle !== account.userHandle)) {
      throw new WebHttpError(401, "This passkey could not be verified. Try again.");
    }
    let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      verification = await verifyAuthenticationResponse({
        response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpId,
        credential: { id: stored.id, publicKey: new Uint8Array(stored.publicKey), counter: stored.counter, transports: stored.transports },
        // The options asked for verification as preferred, so authenticators without a screen lock still work.
        requireUserVerification: false,
      });
    } catch { throw new WebHttpError(401, "This passkey could not be verified. Try again."); }
    const { verified, authenticationInfo } = verification;
    if (!verified || !await this.store.used(stored.id, stored.counter, authenticationInfo.newCounter, authenticationInfo.credentialBackedUp)) {
      throw new WebHttpError(401, "This passkey could not be verified. Try again.");
    }
    return stored.userId;
  }

  /**
   * Any authenticator may answer: this device, a phone, a password manager or a security key.
   * `profile` only labels the passkey; an admin without a bot profile is named by Telegram ID.
   */
  async registrationOptions(userId: number, profile?: Pick<ChatProfile, "name" | "username">): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const { rpId } = this.relyingParty();
    const existing = await this.store.list(userId);
    if (existing.length >= MAX_PASSKEYS) throw new WebHttpError(409, `You can add up to ${MAX_PASSKEYS} passkeys. Remove one first.`);
    const account = await this.store.ensureAccount(userId);
    const challenge = this.begin({ purpose: "register", userId, expires: this.now() + CEREMONY_MS });
    const userName = profile?.username ? `@${profile.username}` : `Telegram ${userId}`;
    return generateRegistrationOptions({
      rpName: RP_NAME, rpID: rpId, userID: Buffer.from(account.userHandle, "base64url"), userName,
      userDisplayName: profile?.name ?? userName, challenge, timeout: CEREMONY_MS, attestationType: "none",
      // Excluding saved credentials stops a provider from creating a duplicate for this account.
      excludeCredentials: existing.map(passkey => ({ id: passkey.id, transports: passkey.transports })),
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "preferred" },
      supportedAlgorithmIDs: ALGORITHMS,
    });
  }

  async register(userId: number, input: unknown): Promise<ChatPasskey> {
    const { rpId, origin } = this.relyingParty();
    const response = RegistrationSchema.parse(input) as RegistrationResponseJSON;
    const challenge = signedChallenge(response.response.clientDataJSON);
    const ceremony = this.finish(challenge);
    if (ceremony.purpose !== "register" || ceremony.userId !== userId) throw new WebHttpError(400, "The passkey request expired. Try again.");
    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verification = await verifyRegistrationResponse({
        response, expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpId,
        requireUserPresence: true, requireUserVerification: false, supportedAlgorithmIDs: ALGORITHMS,
      });
    } catch { throw new WebHttpError(400, "This passkey could not be verified. Try again."); }
    if (!verification.verified) throw new WebHttpError(400, "This passkey could not be verified. Try again.");
    const info = verification.registrationInfo;
    if (await this.store.get(info.credential.id)) throw new WebHttpError(409, "This passkey is already saved.");
    const tooMany = () => new WebHttpError(409, `You can add up to ${MAX_PASSKEYS} passkeys. Remove one first.`);
    if (await this.store.count(userId) >= MAX_PASSKEYS) throw tooMany();
    // The store checks the limit again while it holds the account, so parallel registrations cannot pass it.
    const saved = await this.store.add({
      id: info.credential.id, userId, publicKey: info.credential.publicKey, counter: info.credential.counter,
      transports: info.credential.transports ?? [], deviceType: info.credentialDeviceType, backedUp: info.credentialBackedUp,
      aaguid: info.aaguid, name: "",
    }, MAX_PASSKEYS);
    if (!saved) throw tooMany();
    return view(saved);
  }

  async list(userId: number): Promise<ChatPasskeys> {
    const { rpId } = this.relyingParty();
    const [account, passkeys] = await Promise.all([this.store.ensureAccount(userId), this.store.list(userId)]);
    return { rpId, userId: account.userHandle, passkeys: passkeys.map(view), prompt: account.prompt === "pending" && !passkeys.length, limit: MAX_PASSKEYS };
  }

  async rename(userId: number, id: string, name: string): Promise<void> {
    if (!await this.store.rename(userId, id, name)) throw new WebHttpError(404, "This passkey was already removed.");
  }

  async delete(userId: number, id: string): Promise<void> {
    if (!await this.store.delete(userId, id)) throw new WebHttpError(404, "This passkey was already removed.");
  }

  /** True once per account: the browser that gets it shows the offer, and no other browser does. */
  async claimPrompt(userId: number): Promise<boolean> { return this.available && await this.store.claimPrompt(userId); }

  clear() { this.ceremonies.clear(); }
}

const view = (passkey: StoredPasskey): ChatPasskey => ({
  id: passkey.id, name: passkey.name, provider: passkeyProvider(passkey.aaguid), synced: passkey.backedUp,
  createdAt: passkey.createdAt, lastUsedAt: passkey.lastUsedAt,
});

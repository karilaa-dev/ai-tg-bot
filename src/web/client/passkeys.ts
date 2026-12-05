/**
 * Browser side of passkeys: feature detection, the native WebAuthn ceremonies and Signal API sync.
 * Credentials go through navigator.credentials directly; the server verifies every response.
 */

import type { ChatPasskeyPrompt, ChatPasskeys } from "../chat-types.js";

/**
 * The account-bound passkey calls of one surface, the chat or the admin dashboard. Each instance
 * belongs to one account and names it on every request, so the server refuses the call instead of
 * acting on a different account that signed in meanwhile.
 */
export interface PasskeyApi {
  list(signal?: AbortSignal): Promise<ChatPasskeys>;
  options(): Promise<Record<string, unknown>>;
  save(credential: unknown): Promise<ChatPasskeys>;
  rename(id: string, name: string): Promise<ChatPasskeys>;
  remove(id: string): Promise<ChatPasskeys>;
  /** Claims the account's one-time enrollment offer; true for the first browser to ask only. */
  claimOffer(): Promise<ChatPasskeyPrompt>;
}

export type PasskeyFailure =
  /** The person closed the browser's passkey dialog or it timed out; nothing to report. */
  | "cancelled"
  /** The authenticator already holds a passkey for this account (excludeCredentials matched). */
  | "exists"
  /** The page is not on the website's canonical address, or the context is not secure. */
  | "wrong-site"
  /** The server no longer knows this passkey. */
  | "unknown"
  /** The server refused or could not verify the passkey; `message` is its explanation. */
  | "rejected"
  | "failed";

export class PasskeyError extends Error {
  constructor(readonly reason: PasskeyFailure, message: string = reason, readonly status?: number) { super(message); }
}

type JsonOptions = Record<string, unknown>;
type ParseStatics = {
  parseCreationOptionsFromJSON?: (options: JsonOptions) => PublicKeyCredentialCreationOptions;
  parseRequestOptionsFromJSON?: (options: JsonOptions) => PublicKeyCredentialRequestOptions;
  signalUnknownCredential?: (options: { rpId: string; credentialId: string }) => Promise<void>;
  signalAllAcceptedCredentials?: (options: { rpId: string; userId: string; allAcceptedCredentialIds: string[] }) => Promise<void>;
};
const statics = () => PublicKeyCredential as unknown as ParseStatics;

let polyfill: Promise<unknown> | undefined;
/** The JSON helpers are recent; older browsers load the polyfill only when needed. */
async function webAuthnJson(): Promise<void> {
  const api = statics();
  if (api.parseCreationOptionsFromJSON && api.parseRequestOptionsFromJSON
    && typeof (PublicKeyCredential.prototype as { toJSON?: unknown }).toJSON === "function") return;
  await (polyfill ??= import("webauthn-polyfills"));
}

export interface PasskeySupport {
  /** WebAuthn works here: this device, a phone, a password manager or a security key can keep a passkey. */
  any: boolean;
}

let support: Promise<PasskeySupport> | undefined;
export function passkeySupport(): Promise<PasskeySupport> {
  return support ??= (async () => {
    if (typeof window === "undefined" || !window.isSecureContext || typeof PublicKeyCredential === "undefined" || !navigator.credentials) {
      return { any: false };
    }
    // Loading the JSON helpers now keeps the later ceremony inside the click's user activation.
    try { await webAuthnJson(); } catch { /* The ceremony reports a failed load. */ }
    return { any: true };
  })();
}

const validId = (value: string) => value.length > 0 && value.length % 4 !== 1 && /^[A-Za-z0-9_-]+$/.test(value);

async function signal(name: "signalUnknownCredential" | "signalAllAcceptedCredentials", options: never) {
  const method = typeof PublicKeyCredential === "undefined" ? undefined : statics()[name];
  if (!method) return;
  // Password manager sync is a background courtesy; it must never interrupt the page.
  try { await method.call(PublicKeyCredential, options); }
  catch (error) { console.warn(`${name} sync warning:`, error); }
}

/** Tells the password manager which passkeys this account still accepts, so removed ones disappear. */
export function syncAcceptedPasskeys(rpId: string, userId: string, credentialIds: string[]) {
  if (!rpId || !validId(userId) || !credentialIds.every(validId)) return;
  void signal("signalAllAcceptedCredentials", { rpId, userId, allAcceptedCredentialIds: credentialIds } as never);
}

function forgetPasskey(rpId: string | undefined, credentialId: string) {
  if (rpId && validId(credentialId)) void signal("signalUnknownCredential", { rpId, credentialId } as never);
}

function browserFailure(error: unknown): PasskeyError {
  const name = error instanceof DOMException || error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "AbortError") return new PasskeyError("cancelled");
  if (name === "InvalidStateError") return new PasskeyError("exists");
  if (name === "SecurityError") return new PasskeyError("wrong-site");
  return new PasskeyError("failed");
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { ...headers, "Content-Type": "application/json", "X-Chat-Request": "1" }, body: JSON.stringify(body),
  });
}

async function serverError(response: Response): Promise<PasskeyError> {
  let message: string | undefined;
  try { const body: unknown = await response.json(); if (typeof body === "object" && body && "error" in body && typeof body.error === "string") message = body.error; }
  catch { /* Proxies can return HTML error pages. */ }
  return new PasskeyError(response.status === 404 ? "unknown" : "rejected", message, response.status);
}

async function serverJson<T>(response: Promise<Response>): Promise<T> {
  let result: Response;
  try { result = await response; } catch { throw new PasskeyError("failed"); }
  if (!result.ok) throw await serverError(result);
  return await result.json() as T;
}

/**
 * Signs in with any passkey saved for this website; the account comes from the passkey itself.
 * Resolves once the server has set the session cookie.
 */
export async function signInWithPasskey(signal?: AbortSignal): Promise<void> {
  await webAuthnJson();
  const json = await serverJson<JsonOptions>(post("/api/auth/passkey/options", {}));
  const publicKey = statics().parseRequestOptionsFromJSON!(json);
  let credential: PublicKeyCredential;
  try {
    const result = await navigator.credentials.get({ publicKey, signal });
    if (!result) throw new PasskeyError("cancelled");
    credential = result as PublicKeyCredential;
  } catch (error) { throw error instanceof PasskeyError ? error : browserFailure(error); }
  const encoded = credential.toJSON() as { id: string };
  try { await serverJson<unknown>(post("/api/auth/passkey/verify", { credential: encoded })); }
  catch (error) {
    // Only a passkey the server has never heard of is removed from the password manager.
    if (error instanceof PasskeyError && error.reason === "unknown") forgetPasskey(publicKey.rpId, encoded.id);
    throw error;
  }
}

/**
 * Creates a passkey for the signed-in account and saves it on the server.
 * `request` sends the account-bound JSON calls. Any authenticator may answer, including a security key.
 */
export async function createPasskey<T>(request: {
  options: () => Promise<JsonOptions>;
  save: (credential: unknown) => Promise<T>;
}): Promise<T> {
  await webAuthnJson();
  const publicKey = statics().parseCreationOptionsFromJSON!(await request.options());
  let credential: PublicKeyCredential;
  try {
    const result = await navigator.credentials.create({ publicKey });
    if (!result) throw new PasskeyError("cancelled");
    credential = result as PublicKeyCredential;
  } catch (error) { throw error instanceof PasskeyError ? error : browserFailure(error); }
  const encoded = credential.toJSON() as { id: string };
  try { return await request.save(encoded); }
  catch (error) {
    // The server rejected the new passkey outright, so the provider should drop it. Network
    // failures and server errors are left alone: the save may have succeeded, and Settings
    // reconciles the provider with the saved list on its next load.
    const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
    if (status === 400) forgetPasskey(publicKey.rp.id, encoded.id);
    throw error;
  }
}

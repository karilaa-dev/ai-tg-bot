import { useEffect, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import type { ClientDevice } from "../../device-types.js";
import { chatApi, ChatApiError, chatUserId } from "./api.js";
import { clearComputerLink, computerLink } from "./computer-link.js";
import { useComputerStrings } from "./computer-strings.js";
import { useChatStrings } from "./strings.js";

export const isPairingCode = (code: string) => /^K2\.[A-F0-9]{32}\.[A-Za-z0-9+/]{43}=$/.test(code);

// Only the app that opened the link knows the key. The relay receives
// a lookup ID and the authenticated envelope, never the link fragment.
async function encryptInvitation(secret: Uint8Array<ArrayBuffer>, code: string) {
  const encoder = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const id = new Uint8Array(await crypto.subtle.digest("SHA-256", secret))
    .reduce((hex, byte) => hex + byte.toString(16).padStart(2, "0"), "");
  const key = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt({
    name: "AES-GCM", iv, additionalData: encoder.encode("ai-karilaa/pair-callback/v1"),
  }, key, encoder.encode(code));
  return { id, payload: btoa(String.fromCharCode(...iv, ...new Uint8Array(ciphertext))) };
}

type State = "review" | "pending" | "expired" | "failed" | { previous: Set<string> };
type Link = NonNullable<ReturnType<typeof computerLink>>;

export function ComputerConfirmation({ link, devices, onConnected }: {
  link: Link; devices?: ClientDevice[]; onConnected: (id: string) => void;
}) {
  const copy = useComputerStrings();
  const t = useChatStrings();
  const [state, setState] = useState<State>("review");
  const owner = chatUserId();
  const { signal, expiresAt } = link;
  useEffect(() => {
    const expire = () => setState("expired");
    setState(signal.aborted || Date.now() >= expiresAt ? "expired" : "review");
    signal.addEventListener("abort", expire);
    return () => {
      signal.removeEventListener("abort", expire);
      if (computerLink() === link) clearComputerLink();
    };
  }, [link, signal, expiresAt]);
  useEffect(() => {
    if (typeof state === "string" || signal.aborted || Date.now() >= expiresAt) return;
    const added = devices?.find(device => !state.previous.has(device.id) && device.online && device.verified);
    if (added) onConnected(added.id);
  }, [state, devices, onConnected, signal, expiresAt]);

  // Start strictly from the click. Claiming the key also blocks duplicate
  // clicks before React can paint the pending state.
  const confirm = async () => {
    if (state !== "review" || !devices || !owner || owner !== chatUserId()) return;
    const secret = link.claim();
    if (!secret) return;
    const current = () => !signal.aborted && Date.now() < expiresAt && owner === chatUserId() && link === computerLink();
    setState("pending");
    try {
      const invitation = await chatApi.pairDevice(signal);
      if (!current()) return;
      if (!isPairingCode(invitation.code) || !(invitation.expiresAt > Date.now())) throw new Error();
      const { id, payload } = await encryptInvitation(secret, invitation.code);
      if (!current()) return;
      const reply = await chatApi.pairCallback(id, payload, signal);
      if (!reply.ok) throw new Error();
      if (current()) setState({ previous: new Set(devices.map(device => device.id)) });
    } catch (error) {
      if (current()) setState(error instanceof ChatApiError && error.status === 409 ? "expired" : "failed");
    } finally { secret.fill(0); }
  };
  const reviewing = state === "review" || state === "pending";
  return <LayerCard className="chat-settings-card computer-confirmation">
    <h2>{copy.connectTitle}</h2>
    <strong><bdi>{location.origin}</bdi></strong>
    {reviewing ? <p>{copy.connectWarning}</p> : typeof state === "object"
      ? <p role="status">{copy.connectWaiting}</p>
      : <p className="chat-error-text" role="alert">{state === "expired" ? copy.connectExpired : copy.connectFailed}</p>}
    <div className="computer-confirmation-actions">
      <Button variant="secondary" onClick={clearComputerLink} disabled={state === "pending"}>{reviewing ? t.cancel : t.dismiss}</Button>
      {reviewing && <Button variant="primary" loading={state === "pending"} disabled={!devices || state !== "review"}
        onClick={() => void confirm()}>{copy.connectConfirm}</Button>}
    </div>
  </LayerCard>;
}

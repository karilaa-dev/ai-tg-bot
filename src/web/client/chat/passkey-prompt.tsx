import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { IconCheck, IconFingerprint, IconX } from "@tabler/icons-react";
import { useUiLanguage } from "../i18n.js";
import { createPasskey, PasskeyError, passkeySupport, type PasskeyApi } from "../passkeys.js";
import { describeError } from "./api.js";
import { useChatStrings } from "./strings.js";

type Phase =
  | { kind: "hidden" }
  | { kind: "ask" }
  | { kind: "creating" }
  | { kind: "failed"; error: unknown }
  | { kind: "created" };

export interface PasskeyOffer {
  phase: Phase;
  accept: () => void;
  close: () => void;
  /** Settings added a passkey, which answers the offer on the server too. */
  answered: () => void;
  /** Counts passkeys the offer created, so a passkey list on screen can reload. */
  created: number;
}

// One claim per account and page: React can mount the offer twice, and a remount must not ask the
// server again. A failed request is forgotten so a later mount retries. The first mount still on
// screen when the claim resolves takes the offer and spends it, so signing out and back in on the
// same page, or a second mount, never shows it again; a mount that left before then leaves it for
// the next one. The claim goes through the account's own API, so if another account signs in while
// WebAuthn detection is still running, the server refuses it rather than spending the new account's offer.
const claims = new Map<number, Promise<boolean>>();
function claimOffer(userId: number, api: PasskeyApi): Promise<boolean> {
  let claim = claims.get(userId);
  if (!claim) {
    const pending = (async () => (await passkeySupport()).any && (await api.claimOffer()).offer)();
    pending.catch(() => { if (claims.get(userId) === pending) claims.delete(userId); });
    claims.set(userId, claim = pending);
  }
  return claim;
}
const settle = (userId: number) => { claims.set(userId, Promise.resolve(false)); };
/** Hands a resolved offer to one mount only: true once per claim, then it is answered. */
function takeOffer(userId: number, claim: Promise<boolean>): boolean {
  if (claims.get(userId) !== claim) return false;
  settle(userId);
  return true;
}

/**
 * The one-time offer to add a passkey, on the account's first signed-in visit from a browser that
 * supports WebAuthn. The server hands it to one browser only and records it as soon as it is
 * handed out, so ignoring it, reloading or opening another tab never shows it again. Any
 * authenticator may answer: this device, a phone, a password manager or a security key.
 *
 * The caller renders the offer in one place every page shares, so it may claim it on any page, and
 * the claim and the card outlive navigation: a claim that resolves after the visitor moved on
 * still shows the offer on the page they reached. `available` is false where this website cannot
 * use passkeys at all.
 */
export function usePasskeyOffer(userId: number, api: PasskeyApi, available: boolean): PasskeyOffer {
  const [phase, setPhase] = useState<Phase>({ kind: "hidden" });
  const [created, setCreated] = useState(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { setPhase({ kind: "hidden" }); }, [userId]);
  useEffect(() => {
    if (!available) return;
    let live = true;
    const claim = claimOffer(userId, api);
    claim.then(offer => {
      if (offer && live && takeOffer(userId, claim)) setPhase(current => current.kind === "hidden" ? { kind: "ask" } : current);
    }, () => { /* The offer is optional; Settings still adds passkeys. */ });
    return () => { live = false; };
  }, [userId, api, available]);
  useEffect(() => {
    if (phase.kind !== "created") return;
    const timer = setTimeout(() => setPhase({ kind: "hidden" }), 8_000);
    return () => clearTimeout(timer);
  }, [phase]);

  const accept = useCallback(() => {
    setPhase({ kind: "creating" });
    void (async () => {
      try {
        await createPasskey({ options: api.options, save: api.save });
        settle(userId);
        if (mounted.current) { setPhase({ kind: "created" }); setCreated(count => count + 1); }
      } catch (error) {
        if (!mounted.current) return;
        // Closing the browser's dialog is an answer for now, not an error.
        setPhase(error instanceof PasskeyError && error.reason === "cancelled" ? { kind: "ask" } : { kind: "failed", error });
      }
    })();
  }, [userId, api]);
  const close = useCallback(() => { settle(userId); setPhase({ kind: "hidden" }); }, [userId]);
  const answered = useCallback(() => { settle(userId); setPhase({ kind: "hidden" }); }, [userId]);
  return { phase, accept, close, answered, created };
}

export function PasskeyPrompt({ offer }: { offer: PasskeyOffer }) {
  const t = useChatStrings();
  const language = useUiLanguage();
  const { phase } = offer;
  if (phase.kind === "hidden") return null;
  const creating = phase.kind === "creating";
  const created = phase.kind === "created";
  const failure = phase.kind !== "failed" ? null
    : phase.error instanceof PasskeyError
      ? phase.error.reason === "exists" ? t.passkeyExists
        : phase.error.reason === "wrong-site" ? t.passkeyWrongSite : t.passkeyNotSaved
      : describeError(phase.error, t.passkeyNotSaved, language);
  return <section className="chat-notice" aria-label={t.passkeyPromptTitle}>
    <span className="chat-notice-icon" aria-hidden="true">{created ? <IconCheck size={18} /> : <IconFingerprint size={18} />}</span>
    <div className="chat-notice-copy">
      {created ? <p className="chat-notice-title">{t.passkeyCreated}</p> : <>
        <h2 className="chat-notice-title">{t.passkeyPromptTitle}</h2>
        <p className="chat-notice-text">{t.passkeyPromptBody}</p>
        {failure && <p className="chat-error-text" role="alert">{failure}</p>}
      </>}
    </div>
    <Button className="chat-notice-close" variant="ghost" shape="square" aria-label={created ? t.dismiss : t.notNow}
      disabled={creating} onClick={offer.close}><IconX size={16} aria-hidden="true" /></Button>
    {!created && <div className="chat-notice-actions">
      <Button variant="primary" loading={creating} icon={<IconFingerprint size={16} aria-hidden="true" />} onClick={offer.accept}>{t.createPasskey}</Button>
      <Button variant="secondary" disabled={creating} onClick={offer.close}>{t.notNow}</Button>
    </div>}
    <span className="sr-only" role="status">{created ? t.passkeyCreated : creating ? t.waitingForPasskey : ""}</span>
  </section>;
}

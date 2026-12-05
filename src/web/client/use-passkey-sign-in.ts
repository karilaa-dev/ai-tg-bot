import { useCallback, useEffect, useRef, useState } from "react";
import { PasskeyError, passkeySupport, signInWithPasskey } from "./passkeys.js";

export type PasskeySignInState =
  | { kind: "idle" }
  | { kind: "waiting" }
  | { kind: "failed"; error: PasskeyError };

/**
 * The sign-in page's passkey button. `supported` stays false until WebAuthn is detected, so
 * browsers without it never see the button. A cancelled browser dialog returns quietly to idle.
 */
export function usePasskeySignIn(enabled: boolean, onSignedIn: () => void) {
  const [supported, setSupported] = useState(false);
  const [state, setState] = useState<PasskeySignInState>({ kind: "idle" });
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void passkeySupport().then(support => { if (live) setSupported(support.any); });
    return () => { live = false; };
  }, [enabled]);
  useEffect(() => () => controller.current?.abort(), []);
  const start = useCallback(async () => {
    if (controller.current) return;
    const current = new AbortController();
    controller.current = current;
    setState({ kind: "waiting" });
    try {
      await signInWithPasskey(current.signal);
      if (current.signal.aborted) return;
      setState({ kind: "idle" });
      onSignedIn();
    } catch (error) {
      if (current.signal.aborted) return;
      const failure = error instanceof PasskeyError ? error : new PasskeyError("failed");
      setState(failure.reason === "cancelled" ? { kind: "idle" } : { kind: "failed", error: failure });
    } finally {
      if (controller.current === current) controller.current = null;
    }
  }, [onSignedIn]);
  return { available: enabled && supported, state, start };
}

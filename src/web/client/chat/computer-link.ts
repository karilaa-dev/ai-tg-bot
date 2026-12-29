// The client supplies a fresh, single-use key in the fragment. Never copy
// this into a sign-in redirect, history state, a request, or browser storage.
const listeners = new Set<() => void>();
let link: { expiresAt: number; signal: AbortSignal; claim: () => Uint8Array<ArrayBuffer> | undefined } | undefined;
let cancel: AbortController | undefined;
let timeout: ReturnType<typeof setTimeout> | undefined;
let secret: Uint8Array<ArrayBuffer> | undefined;
export const computerLink = () => link;
export function watchComputerLink(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function clearComputerLink() {
  cancel?.abort();
  cancel = undefined;
  clearTimeout(timeout);
  secret?.fill(0);
  secret = undefined;
  link = undefined;
  listeners.forEach(listener => listener());
}

function capture() {
  if (!location.hash.startsWith("#connect=")) return;
  const fragment = location.hash;
  history.replaceState(history.state, "", location.pathname + location.search);
  clearComputerLink();
  if (location.pathname !== "/chat/" || location.search !== "?view=computers" || !/^#connect=[0-9a-f]{64}$/.test(fragment)) return;
  secret = Uint8Array.from(fragment.slice(9).match(/../g)!, byte => parseInt(byte, 16));
  const expiresAt = Date.now() + 180_000;
  cancel = new AbortController();
  const signal = cancel.signal;
  link = {
    expiresAt, signal,
    claim() {
      if (signal.aborted || Date.now() >= expiresAt) return;
      const key = secret;
      secret = undefined;
      return key;
    },
  };
  // Leave an expired notice when the tab is still open.
  timeout = setTimeout(() => { secret?.fill(0); secret = undefined; cancel?.abort(); }, 180_000);
  listeners.forEach(listener => listener());
}

if (typeof window !== "undefined") {
  capture();
  window.addEventListener("hashchange", capture);
  window.addEventListener("pagehide", clearComputerLink);
}

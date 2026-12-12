import { useSyncExternalStore } from "react";

// theme.ts sets the initial mode before React starts, then follows the system and other tabs.
function subscribe(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode"] });
  return () => observer.disconnect();
}
const isDark = () => document.documentElement.dataset.mode === "dark";
const toggle = () => window.dispatchEvent(new Event("conversation-theme"));

export function useTheme() {
  return { dark: useSyncExternalStore(subscribe, isDark, () => false), toggle };
}

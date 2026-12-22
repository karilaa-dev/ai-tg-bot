import { useSyncExternalStore } from "react";
import { getPalette, modeKey, paletteKey, palettes, type PaletteId } from "./palettes.js";

// theme.ts applies the initial palette and mode before React starts, then follows the system and other tabs.
function subscribe(notify: () => void) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-mode", "data-theme"] });
  return () => observer.disconnect();
}
const currentPalette = () => getPalette(document.documentElement.dataset.theme);
const isDark = () => document.documentElement.dataset.mode === "dark";
const toggle = () => window.dispatchEvent(new Event(modeKey));

export function usePalette() {
  return useSyncExternalStore(subscribe, currentPalette, () => palettes[0]);
}

export function selectPalette(id: PaletteId) {
  window.dispatchEvent(new CustomEvent(paletteKey, { detail: id }));
}

export function useTheme() {
  const { modes } = usePalette();
  const dark = useSyncExternalStore(subscribe, isDark, () => false);
  return { dark, canToggle: Boolean(modes.light && modes.dark), toggle };
}

// Strip one-time desktop links at the first script, before the UI or sign-in.
import "./chat/computer-link.js";
import { getPalette, modeKey, paletteKey, type Mode } from "./palettes.js";

const preferred = matchMedia("(prefers-color-scheme: dark)");
function read(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* Keep the choice for this page. */ }
}
function parseMode(value: string | null): Mode | null {
  return value === "light" || value === "dark" ? value : null;
}

let palette = getPalette(read(paletteKey));
let explicit = parseMode(read(modeKey));
function apply() {
  // A single-mode palette temporarily overrides the user's preferred mode.
  const { modes } = palette;
  const requested = explicit ?? (preferred.matches ? "dark" : "light");
  const mode = modes[requested] ? requested : modes.dark ? "dark" : "light";
  document.documentElement.dataset.theme = palette.id;
  document.documentElement.dataset.mode = mode;
  const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (icon) icon.href = palette.favicon;
  const [browserBar, fallback] = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  if (browserBar) {
    // The document's media queries set the initial colors. The app's choice wins once it loads.
    browserBar.content = modes[mode]!;
    browserBar.removeAttribute("media");
    fallback?.remove();
  }
}
apply();
function onPreferenceChange() { if (!explicit) apply(); }
function onToggle() {
  const next = document.documentElement.dataset.mode === "dark" ? "light" : "dark";
  if (!palette.modes[next]) return;
  explicit = next;
  save(modeKey, next);
  apply();
}
function onPalette(event: Event) {
  palette = getPalette((event as CustomEvent).detail);
  save(paletteKey, palette.id);
  apply();
}
function onStorage(event: StorageEvent) {
  if (event.key !== modeKey && event.key !== paletteKey && event.key !== null) return;
  if (event.key === modeKey || event.key === null) explicit = parseMode(event.newValue);
  if (event.key === paletteKey || event.key === null) palette = getPalette(event.newValue);
  apply();
}
preferred.addEventListener("change", onPreferenceChange);
window.addEventListener(modeKey, onToggle);
window.addEventListener(paletteKey, onPalette);
window.addEventListener("storage", onStorage);
if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose(() => {
    preferred.removeEventListener("change", onPreferenceChange);
    window.removeEventListener(modeKey, onToggle);
    window.removeEventListener(paletteKey, onPalette);
    window.removeEventListener("storage", onStorage);
  });
}

import logo from "../../../assets/logo.jpg";
import burgundyLogo from "../../../assets/logo-burgundy.jpg";
import favicon from "../pwa/favicon.png";
import burgundyFavicon from "../pwa/favicon-burgundy.png";

export type Mode = "light" | "dark";
export const modeKey = "conversation-theme"; // Preserve the existing light/dark preference.
export const paletteKey = "conversation-palette";

type ModeColors = { light: string; dark?: string } | { light?: string; dark: string };
interface Palette {
  id: string;
  logo: string;
  favicon: string;
  modes: ModeColors;
}

// Each available mode declares the browser bar color matching its main surface.
export const palettes = [
  { id: "standard", logo, favicon, modes: { light: "#ffffff", dark: "#101010" } },
  { id: "burgundy", logo: burgundyLogo, favicon: burgundyFavicon, modes: { dark: "#1d1218" } },
] as const satisfies readonly Palette[];
export type PaletteId = typeof palettes[number]["id"];

export function getPalette(id: unknown): Palette {
  return palettes.find(palette => palette.id === id) ?? palettes[0];
}

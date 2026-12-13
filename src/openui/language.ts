import { locales } from "../locales.js";
import { z } from "zod";

export const OpenUiLanguageSchema = z.enum(locales);
export type OpenUiLanguage = z.infer<typeof OpenUiLanguageSchema>;

/** Saved responses predate language metadata; infer their prose, never the viewer's settings. */
export function resolveOpenUiLanguage(text: string, explicit?: unknown): OpenUiLanguage {
  const saved = OpenUiLanguageSchema.safeParse(explicit);
  if (saved.success) return saved.data;
  const prose = text.slice(0, 32_000)
    .replace(/```[\s\S]*?(?:```|$)/gu, " ")
    .replace(/`[^`\n]*`/gu, " ")
    .replace(/https?:\/\/\S+/gu, " ");
  const cyrillic = prose.match(/[\p{Script=Cyrillic}]+/gu)?.length ?? 0;
  const english = prose.match(/[A-Za-z]+/gu)?.length ?? 0;
  if (cyrillic <= english) return "en";
  return /[іїєґ]/iu.test(prose) ? "uk" : "ru";
}

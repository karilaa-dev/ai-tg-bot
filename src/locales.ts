export const locales = ["en", "ru", "uk"] as const;
export type Locale = typeof locales[number];

export const nativeLanguageNames = { en: "English", ru: "Русский", uk: "Українська" } satisfies Record<Locale, string>;
export const englishLanguageNames = { en: "English", ru: "Russian", uk: "Ukrainian" } satisfies Record<Locale, string>;

export function localeFromTag(tag?: string): Locale {
  const language = tag?.toLowerCase().split("-")[0];
  return locales.find(locale => locale === language) ?? "en";
}

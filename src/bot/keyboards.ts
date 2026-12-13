import { locales, nativeLanguageNames } from "../locales.js";

export function languageKeyboard() {
  return {
    inline_keyboard: [
      locales.map(lang => ({ text: nativeLanguageNames[lang], callback_data: `lang:${lang}` })),
    ],
  };
}

export function onboardingTimezoneKeyboard(t: (key: string) => string, includeMoscow: boolean) {
  const rows = [
    [
      { text: t("tz-onboarding-btn-set"), callback_data: "tz:onboarding:set" },
      { text: t("tz-onboarding-btn-later"), callback_data: "tz:onboarding:later" },
    ],
  ];
  if (includeMoscow) {
    rows.push([{ text: t("tz-onboarding-btn-moscow"), callback_data: "tz:onboarding:moscow" }]);
  }
  return { inline_keyboard: rows };
}

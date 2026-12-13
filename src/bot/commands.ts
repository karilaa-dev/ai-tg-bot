import type { BotCommand } from "grammy/types";
import type { Locale } from "../db/types.js";

const commands = [
  ["lang", { en: "🌐 Change language", ru: "🌐 Сменить язык", uk: "🌐 Змінити мову" }],
  ["timezone", { en: "🕒 Set timezone", ru: "🕒 Установить часовой пояс", uk: "🕒 Установити часовий пояс" }],
  ["stream", { en: "🌊 Toggle streaming", ru: "🌊 Переключить стриминг", uk: "🌊 Увімкнути або вимкнути потокові відповіді" }],
  ["memory", { en: "🧠 View or toggle memory", ru: "🧠 Просмотр и настройка памяти", uk: "🧠 Переглянути й налаштувати пам’ять" }],
  ["stop", { en: "🛑 Stop the active task", ru: "🛑 Остановить активную задачу", uk: "🛑 Зупинити поточне завдання" }],
  ["fork", { en: "🌱 Fork this topic", ru: "🌱 Создать форк темы", uk: "🌱 Створити відгалуження теми" }],
  ["compact", { en: "🗜 Compact memory", ru: "🗜 Сжать память", uk: "🗜 Стиснути пам’ять" }],
  ["help", { en: "🧭 Show help", ru: "🧭 Показать справку", uk: "🧭 Показати довідку" }],
] as const;

export function localizedCommands(lang: Locale): BotCommand[] {
  return commands.map(([command, description]) => ({ command, description: description[lang] }));
}

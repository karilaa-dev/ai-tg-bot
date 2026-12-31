import { minimumClientVersion } from "../web/device-versions.js";
import { ConversationError } from "../application/errors.js";
import type { Locale } from "../locales.js";

// Turn failures are persisted as assistant messages. Use the same translations
// for these and for HTTP errors shown by the web client.
export const deviceErrors = {
  fileOffline: { en: "Start the AI KaRiLaA client on your computer to view this file.", ru: "Чтобы открыть файл, запустите клиент AI KaRiLaA на компьютере.", uk: "Щоб відкрити файл, запустіть клієнт AI KaRiLaA на комп’ютері." },
  fileMissing: { en: "The file is no longer available at its original location on the computer.", ru: "Файл больше недоступен по исходному пути на компьютере.", uk: "Файл більше недоступний за початковим шляхом на комп’ютері." },
  outdated: {
    en: `Update AI KaRiLaA to ${minimumClientVersion} or later in Settings → Computers.`,
    ru: `Обновите AI KaRiLaA до версии ${minimumClientVersion} или новее в разделе «Настройки → Компьютеры».`,
    uk: `Оновіть AI KaRiLaA до версії ${minimumClientVersion} або новішої в розділі «Налаштування → Комп’ютери».`,
  },
  busy: {
    en: "Update unavailable. Wait until your computer is idle and check the client version.",
    ru: "Обновление недоступно. Дождитесь завершения работы и проверьте версию клиента.",
    uk: "Оновлення недоступне. Дочекайтеся завершення роботи та перевірте версію клієнта.",
  },
  disconnected: {
    en: "The connection to your computer was lost. Open AI KaRiLaA and check what finished before trying again.",
    ru: "Соединение с компьютером прервано. Откройте AI KaRiLaA и проверьте, что уже выполнено, прежде чем повторить запрос.",
    uk: "Зв’язок із комп’ютером втрачено. Відкрийте AI KaRiLaA та перевірте, що вже виконано, перш ніж повторити запит.",
  },
  access: {
    en: "Your account no longer has access to this computer.",
    ru: "У вашей учётной записи больше нет доступа к этому компьютеру.",
    uk: "Ваш обліковий запис більше не має доступу до цього комп’ютера.",
  },
  closed: {
    en: "The Codex session on your computer ended unexpectedly. Check what finished before trying again.",
    ru: "Сеанс Codex на компьютере неожиданно завершился. Проверьте, что уже выполнено, прежде чем повторить запрос.",
    uk: "Сеанс Codex на комп’ютері несподівано завершився. Перевірте, що вже виконано, перш ніж повторити запит.",
  },
  sandbox: {
    en: "The computer blocked a request outside the Auto permissions. Check the selected folder and update Codex and AI KaRiLaA.",
    ru: "Компьютер заблокировал запрос за пределами разрешений режима «Авто». Проверьте выбранную папку и обновите Codex и AI KaRiLaA.",
    uk: "Комп’ютер заблокував запит за межами дозволів режиму «Авто». Перевірте вибрану папку й оновіть Codex і AI KaRiLaA.",
  },
  invalid: {
    en: "The computer could not process a Codex request. Update Codex and AI KaRiLaA on that computer.",
    ru: "Компьютер не смог обработать запрос Codex. Обновите Codex и AI KaRiLaA на этом компьютере.",
    uk: "Комп’ютер не зміг обробити запит Codex. Оновіть Codex і AI KaRiLaA на цьому комп’ютері.",
  },
  startup: {
    en: "Could not start Codex on the computer. Check that Codex is installed and the selected folder is accessible.",
    ru: "Не удалось запустить Codex на компьютере. Проверьте, что Codex установлен и выбранная папка доступна.",
    uk: "Не вдалося запустити Codex на комп’ютері. Перевірте, чи встановлено Codex і чи доступна вибрана папка.",
  },
  timeout: {
    en: "The computer took too long to respond. Check that it is awake and AI KaRiLaA is running.",
    ru: "Компьютер не ответил вовремя. Проверьте, что он не в спящем режиме и AI KaRiLaA запущен.",
    uk: "Комп’ютер не відповів вчасно. Перевірте, чи він не в режимі сну та чи працює AI KaRiLaA.",
  },
  oversized: {
    en: "The computer session reached its message size limit. Try a smaller request.",
    ru: "Сообщение сеанса превысило ограничение размера. Попробуйте уменьшить запрос.",
    uk: "Повідомлення сеансу перевищило обмеження розміру. Спробуйте зменшити запит.",
  },
  offline: { en: "Computer offline. Open AI KaRiLaA on that computer and try again.", ru: "Компьютер не в сети. Откройте AI KaRiLaA на нём и попробуйте ещё раз.", uk: "Комп’ютер поза мережею. Відкрийте AI KaRiLaA на ньому й спробуйте ще раз." },
  revoked: { en: "Computer is no longer paired.", ru: "Компьютер больше не связан с аккаунтом.", uk: "Комп’ютер більше не пов’язаний з обліковим записом." },
  full: { en: "Enable Full access mode on this computer first.", ru: "Сначала включите полный доступ на этом компьютере.", uk: "Спочатку ввімкніть повний доступ на цьому комп’ютері." },
  auto: { en: "Auto is disabled on this computer.", ru: "Автоматический режим отключён на этом компьютере.", uk: "Автоматичний режим вимкнено на цьому комп’ютері." },
  folder: { en: "The computer could not open this folder or file. Check its path and permissions.", ru: "Компьютер не смог открыть папку или файл. Проверьте путь и права доступа.", uk: "Комп’ютер не зміг відкрити папку або файл. Перевірте шлях і права доступу." },
} satisfies Record<string, Record<Locale, string>>;

export class DeviceError extends ConversationError {
  constructor(readonly reason: keyof typeof deviceErrors, status = 409) {
    super(status, deviceErrors[reason].en);
  }

  localized(locale: Locale) { return deviceErrors[this.reason][locale]; }
}

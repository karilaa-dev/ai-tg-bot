import { deviceErrors } from "../../devices/errors.js";
import { uk } from "./i18n.uk.js";
import { localeFromTag, type Locale } from "../../locales.js";
import { createContext, useContext } from "react";

/** Interface languages; the chat follows the bot's persisted ChatSettings.language. */
export type UiLanguage = Locale;

/** Admin pages never provide a language, so shared components stay English there. */
export const UiLanguageContext = createContext<UiLanguage>("en");
export const useUiLanguage = () => useContext(UiLanguageContext);

/** The visitor's regional variant of the interface language (en-GB, ru-RU…) for dates and numbers. */
export function localeFor(language: UiLanguage): string {
  const preferred = typeof navigator === "undefined" ? [] : navigator.languages?.length ? navigator.languages : [navigator.language];
  return preferred.find(tag => tag?.toLowerCase().split("-")[0] === language) ?? language;
}

/** Best guess before any account preference is known. */
export function browserLanguage(): UiLanguage {
  if (typeof navigator === "undefined") return "en";
  const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
  return localeFromTag(preferred[0]);
}

/** Russian and Ukrainian choose between one, few, and many; English between one and other. */
export function plural(language: UiLanguage, count: number, forms: { one: string; few: string; many: string }): string {
  const category = new Intl.PluralRules(language).select(count);
  return category === "one" ? forms.one : category === "few" ? forms.few : forms.many;
}

export function fileSize(language: UiLanguage, size: number, digits = 1): string {
  const units = language !== "en" ? ["Б", "КБ", "МБ"] : ["B", "KiB", "MiB"];
  const format = (value: number, fraction: number) => new Intl.NumberFormat(localeFor(language), { maximumFractionDigits: fraction }).format(value);
  if (size < 1024) return `${format(size, 0)} ${units[0]}`;
  if (size < 1024 * 1024) return `${format(size / 1024, digits)} ${units[1]}`;
  return `${format(size / 1024 / 1024, 1)} ${units[2]}`;
}

const en = {
  copyCode: "Copy code",
  copy: "Copy",
  copied: "Copied",
  copyFailed: "Copy failed",
  codeRegion: (language: string) => `${language} code`,
  externalImage: (alt: string) => alt ? `[External image: ${alt}]` : "[External image]",
  activity: { queued: "Waiting to start", generating: "Generating response…", delivering: "Sending response…", stopping: "Stopping response…", interrupted: "Response interrupted" },
  queuedTurns: (count: number) => `${count} queued`,
  statusUnavailable: "Status unavailable · Reconnecting…",
  unknownSize: "Unknown size",
  saveImage: "Save image",
  openImage: "Open image",
  imagePreview: "Image preview",
  currentComputerImage: "Current file on the computer",
  savedComputerImage: "Copy saved after viewing. It may differ from what the agent saw.",
  closePreview: "Close preview",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  resetView: "Reset zoom and rotation",
  rotateImage: "Rotate clockwise",
  previousPhoto: "Previous photo",
  nextPhoto: "Next photo",
  downloadFile: (name: string) => `Download ${name}`,
  download: "Download",
  save: "Save",
  loading: "Loading…",
  retry: "Retry",
  loadImage: "Load image",
  loadAudio: "Load audio",
  openVideo: "Open video",
  loadFile: "Load file",
  exceedsLimit: (limit: string) => `Exceeds the ${limit} limit`,
  exceedsLimitShort: (limit: string) => ` · Exceeds ${limit} limit`,
  loadingSuffix: " · Loading",
  waitingSandbox: "Waiting for sandbox approval",
  previewUnavailable: "Preview unavailable",
  loadingKind: (kind: "image" | "audio" | "video" | "file") => `Loading ${kind}…`,
  loadingImage: "Loading image…",
  mediaPreview: (kind: "image" | "audio"): string => kind === "image" ? "Image preview" : "Audio preview",
  imageLabel: (caption: string) => `Image: ${caption}`,
  attachedPhoto: "Attached photo",
  attachedImage: "Attached image",
  audioMessage: "Audio message",
  playAudio: "Play", pauseAudio: "Pause", seekAudio: "Playback position",
  audioSpeed: "Playback speed", audioVolume: "Volume", muteAudio: "Mute", unmuteAudio: "Unmute",
  audioUnsupported: "Your browser cannot play this audio. Use Save to download it.",
  transcription: "Transcription",
  savedPreview: " · Saved preview",
  sandboxPrompt: "Start the sandbox to retrieve this file? It will stop after the download unless another task is using it.",
  sandboxLoad: "Start sandbox and load",
  mediaErrorBefore: "This preview could not be opened. You can save the file or ",
  mediaErrorRetry: "retry",
  mediaErrorAfter: ".",
  textPreview: "Text preview",
  wrapLines: "Wrap lines",
  emptyFile: "Empty file",
  firstKilobytes: " · First 64 KiB",
  memories: "Memories",
  backToConversations: "Back to conversations",
  refresh: "Refresh",
  loadingMemories: "Loading memories…",
  memoriesFailed: "Could not load memories.",
  savedNotes: (count: number) => `${count} saved ${count === 1 ? "note" : "notes"}`,
  memoryOn: "Memory on",
  memoryOff: "Memory off",
  oldestFirst: "Oldest first",
  memoryDisabled: "Memory is off. Previously saved notes are kept.",
  note: (id: number) => `Note #${id}`,
  savedMemories: "Saved memories",
  noNotesOnPage: "No notes on this page",
  earlierPage: "Go back to an earlier page.",
  noMemories: "No saved memories yet",
  noMemoriesHint: "Notes will appear here when the assistant saves something to remember.",
  memoryPages: "Memory pages",
  previous: "Previous",
  next: "Next",
  page: (page: number, pages: number) => `Page ${page} of ${pages}`,
  deleteNote: (id: number) => `Delete note #${id}`,
  deleteMemoryTitle: "Delete this memory?",
  deleteMemoryDescription: "This saved note will be permanently deleted. This can’t be undone.",
  delete: "Delete",
  cancel: "Cancel",
  memoryDeleted: "Memory deleted.",
  memoryDeleteFailed: "Could not delete this memory.",
};

export type SharedStrings = typeof en;

const ru: SharedStrings = {
  copyCode: "Копировать код",
  copy: "Копировать",
  copied: "Скопировано",
  copyFailed: "Не скопировано",
  codeRegion: language => `Код: ${language}`,
  externalImage: alt => alt ? `[Внешнее изображение: ${alt}]` : "[Внешнее изображение]",
  activity: { queued: "Ожидает запуска", generating: "Пишет ответ…", delivering: "Отправляет ответ…", stopping: "Останавливает ответ…", interrupted: "Ответ прерван" },
  queuedTurns: count => `в очереди: ${count}`,
  statusUnavailable: "Статус недоступен · Переподключение…",
  unknownSize: "Размер неизвестен",
  saveImage: "Сохранить изображение",
  openImage: "Открыть изображение",
  imagePreview: "Просмотр изображения",
  currentComputerImage: "Текущая версия файла на компьютере",
  savedComputerImage: "Копия сохранена после просмотра. Агент мог видеть другую версию.",
  closePreview: "Закрыть просмотр",
  zoomIn: "Увеличить",
  zoomOut: "Уменьшить",
  resetView: "Сбросить масштаб и поворот",
  rotateImage: "Повернуть по часовой стрелке",
  previousPhoto: "Предыдущее фото",
  nextPhoto: "Следующее фото",
  downloadFile: name => `Скачать ${name}`,
  download: "Скачать",
  save: "Сохранить",
  loading: "Загрузка…",
  retry: "Повторить",
  loadImage: "Загрузить изображение",
  loadAudio: "Загрузить аудио",
  openVideo: "Открыть видео",
  loadFile: "Загрузить файл",
  exceedsLimit: (limit: string) => `Превышает лимит ${limit}`,
  exceedsLimitShort: (limit: string) => ` · Превышает лимит ${limit}`,
  loadingSuffix: " · Загрузка",
  waitingSandbox: "Ожидает подтверждения песочницы",
  previewUnavailable: "Предпросмотр недоступен",
  loadingKind: kind => kind === "image" ? "Загрузка изображения…" : kind === "audio" ? "Загрузка аудио…" : kind === "video" ? "Загрузка видео…" : "Загрузка файла…",
  loadingImage: "Загрузка изображения…",
  mediaPreview: kind => kind === "image" ? "Предпросмотр изображения" : "Предпросмотр аудио",
  imageLabel: caption => `Изображение: ${caption}`,
  attachedPhoto: "Прикреплённое фото",
  attachedImage: "Прикреплённое изображение",
  audioMessage: "Аудиосообщение",
  playAudio: "Воспроизвести", pauseAudio: "Пауза", seekAudio: "Позиция воспроизведения",
  audioSpeed: "Скорость воспроизведения", audioVolume: "Громкость", muteAudio: "Выключить звук", unmuteAudio: "Включить звук",
  audioUnsupported: "Браузер не может воспроизвести это аудио. Нажмите «Сохранить», чтобы скачать его.",
  transcription: "Расшифровка",
  savedPreview: " · Сохранённый фрагмент",
  sandboxPrompt: "Запустить песочницу для загрузки файла? После загрузки она остановится, если её не используют другие задачи.",
  sandboxLoad: "Запустить песочницу и загрузить",
  mediaErrorBefore: "Не удалось открыть предпросмотр. Сохраните файл или ",
  mediaErrorRetry: "повторите попытку",
  mediaErrorAfter: ".",
  textPreview: "Предпросмотр текста",
  wrapLines: "Переносить строки",
  emptyFile: "Пустой файл",
  firstKilobytes: " · Первые 64 КБ",
  memories: "Воспоминания",
  backToConversations: "Назад к разговорам",
  refresh: "Обновить",
  loadingMemories: "Загрузка воспоминаний…",
  memoriesFailed: "Не удалось загрузить воспоминания.",
  savedNotes: count => `${count} ${plural("ru", count, { one: "сохранённая запись", few: "сохранённые записи", many: "сохранённых записей" })}`,
  memoryOn: "Память включена",
  memoryOff: "Память выключена",
  oldestFirst: "Сначала старые",
  memoryDisabled: "Память выключена. Сохранённые записи остаются.",
  note: id => `Запись №${id}`,
  savedMemories: "Сохранённые воспоминания",
  noNotesOnPage: "На этой странице нет записей",
  earlierPage: "Вернитесь на предыдущую страницу.",
  noMemories: "Сохранённых воспоминаний пока нет",
  noMemoriesHint: "Записи появятся здесь, когда ассистент что-нибудь запомнит.",
  memoryPages: "Страницы воспоминаний",
  previous: "Назад",
  next: "Далее",
  page: (page, pages) => `Страница ${page} из ${pages}`,
  deleteNote: id => `Удалить запись №${id}`,
  deleteMemoryTitle: "Удалить это воспоминание?",
  deleteMemoryDescription: "Эта сохранённая запись будет удалена навсегда. Это действие нельзя отменить.",
  delete: "Удалить",
  cancel: "Отмена",
  memoryDeleted: "Воспоминание удалено.",
  memoryDeleteFailed: "Не удалось удалить воспоминание.",
};

const shared: Record<UiLanguage, SharedStrings> = { en, ru, uk };

/** Strings for components that both the chat and the English-only admin render. */
export function sharedStrings(language: UiLanguage): SharedStrings { return shared[language]; }
export function useSharedStrings(): SharedStrings { return shared[useUiLanguage()]; }

/** Translate actionable server messages and fall back by status for unknown errors. */
const serverErrors = new Map<string, Record<Exclude<UiLanguage, "en">, string>>([
  ...Object.values(deviceErrors).map(entry => [entry.en, entry] as const),
  ["Computer connections are unavailable.", { ru: "Подключение компьютеров недоступно.", uk: "Підключення комп’ютерів недоступне." }],
  ["This file transfer expired. Please try again.", { ru: "Время передачи файла истекло. Повторите попытку.", uk: "Час передавання файлу минув. Спробуйте ще раз." }],
  ["Use a current browser over HTTPS to open computer files.", { ru: "Для файлов с компьютера нужен современный браузер и HTTPS.", uk: "Для файлів із комп’ютера потрібні сучасний браузер і HTTPS." }],
  ["Computer disconnected. Reconnect it to continue.", { ru: "Компьютер отключился. Подключите его снова, чтобы продолжить.", uk: "Комп’ютер відключився. Щоб продовжити, підключіть його знову." }],
  ["This computer is no longer connected to your account.", { ru: "Этот компьютер больше не привязан к вашей учётной записи.", uk: "Цей комп’ютер більше не прив’язаний до вашого облікового запису." }],
  ["This chat already has a schedule. Edit it instead.", { ru: "В этом чате уже есть расписание. Измените его.", uk: "У цьому чаті вже є розклад. Змініть його." }],
  ["Fork this archived conversation to schedule it.", { ru: "Создайте ветку архивного чата, чтобы настроить расписание.", uk: "Створіть відгалуження архівного чату, щоб налаштувати розклад." }],
  ["Choose a future time for the next run.", { ru: "Выберите время следующего запуска в будущем.", uk: "Виберіть майбутній час для наступного запуску." }],
  ["Schedule not found.", { ru: "Расписание не найдено.", uk: "Розклад не знайдено." }],
  ["Computer not found.", { ru: "Компьютер не найден.", uk: "Комп’ютер не знайдено." }],
  ["Pairing or permission expired. Start again from the website.", { ru: "Срок действия кода или разрешения истёк. Начните заново на сайте.", uk: "Термін дії коду або дозволу минув. Почніть знову на сайті." }],
  ["Read the Full Access warning for five seconds first.", { ru: "Прочитайте предупреждение о полном доступе и подождите пять секунд.", uk: "Прочитайте попередження про повний доступ і зачекайте п’ять секунд." }],
  ["Choose an absolute folder on the computer, below the drive root.", { ru: "Укажите полный путь к папке на компьютере. Корень диска выбрать нельзя.", uk: "Вкажіть повний шлях до папки на комп’ютері. Корінь диска вибрати не можна." }],
  ["This passkey is not registered here. Sign in with Telegram, then add a new passkey in Settings.", { ru: "Этот ключ доступа здесь не зарегистрирован. Войдите через Telegram и добавьте новый ключ в настройках.", uk: "Цей ключ доступу тут не зареєстровано. Увійдіть через Telegram і додайте новий ключ у налаштуваннях." }],
  ["This passkey could not be verified. Try again.", { ru: "Не удалось проверить ключ доступа. Попробуйте ещё раз.", uk: "Не вдалося перевірити ключ доступу. Спробуйте ще раз." }],
  ["The passkey request expired. Try again.", { ru: "Время запроса ключа доступа истекло. Попробуйте ещё раз.", uk: "Час очікування ключа доступу минув. Спробуйте ще раз." }],
  ["The passkey response is invalid. Try again.", { ru: "Ответ ключа доступа некорректен. Попробуйте ещё раз.", uk: "Отримано некоректну відповідь від ключа доступу. Спробуйте ще раз." }],
  ["This passkey is already saved.", { ru: "Этот ключ доступа уже сохранён.", uk: "Цей ключ доступу вже збережено." }],
  ["This passkey was already removed.", { ru: "Этот ключ доступа уже удалён.", uk: "Цей ключ доступу вже видалено." }],
  ["Passkeys are not available on this website.", { ru: "Ключи доступа недоступны на этом сайте.", uk: "Ключі доступу недоступні на цьому сайті." }],
  ["You can add up to 20 passkeys. Remove one first.", { ru: "Можно добавить не больше 20 ключей доступа. Сначала удалите один.", uk: "Можна додати до 20 ключів доступу. Спочатку видаліть один." }],
  ["Send /start to the bot in Telegram before signing in here.", { ru: "Отправьте /start боту в Telegram, прежде чем входить здесь.", uk: "Перш ніж увійти, надішліть боту команду /start у Telegram." }],
  ["Your session ended. Sign in again to continue.", { ru: "Сеанс завершён. Войдите снова, чтобы продолжить.", uk: "Сеанс завершено. Увійдіть знову, щоб продовжити." }],
  ["Sign in with Telegram to continue.", { ru: "Войдите через Telegram, чтобы продолжить.", uk: "Увійдіть через Telegram, щоб продовжити." }],
  ["Your account changed. Reload the page to continue.", { ru: "Аккаунт изменился. Обновите страницу, чтобы продолжить.", uk: "Обліковий запис змінився. Оновіть сторінку, щоб продовжити." }],
  ["Too many requests. Try again shortly.", { ru: "Слишком много запросов. Попробуйте чуть позже.", uk: "Забагато запитів. Спробуйте трохи пізніше." }],
  ["Too many requests. Wait a moment and try again.", { ru: "Слишком много запросов. Подождите немного и попробуйте снова.", uk: "Забагато запитів. Зачекайте трохи й спробуйте знову." }],
  ["Your previous message is still being accepted. Try again shortly.", { ru: "Предыдущее сообщение ещё принимается. Попробуйте чуть позже.", uk: "Попереднє повідомлення ще обробляється. Спробуйте трохи пізніше." }],
  ["Other uploads are processing. Try again shortly.", { ru: "Сейчас обрабатываются другие загрузки. Попробуйте чуть позже.", uk: "Триває обробка інших завантажень. Спробуйте трохи пізніше." }],
  ["Other files are loading. Try again shortly.", { ru: "Сейчас загружаются другие файлы. Попробуйте чуть позже.", uk: "Завантажуються інші файли. Спробуйте трохи пізніше." }],
  ["Fork this archived conversation to continue it.", { ru: "Этот разговор в архиве. Создайте форк, чтобы продолжить его.", uk: "Ця розмова в архіві. Щоб продовжити, створіть відгалуження." }],
  ["This message has no saved model checkpoint. Fork the whole chat or choose an earlier completed reply.", { ru: "Для этого сообщения нет сохранённой точки модели. Создайте форк всего чата или выберите более ранний завершённый ответ.", uk: "Для цього повідомлення немає збереженого стану моделі. Створіть відгалуження всього чату або виберіть попередню завершену відповідь." }],
  ["Write a message or attach a file.", { ru: "Напишите сообщение или прикрепите файл.", uk: "Напишіть повідомлення або прикріпіть файл." }],
  ["Enter a message of at most 32,000 characters and a valid request ID.", { ru: "Сообщение должно быть не длиннее 32 000 символов.", uk: "Повідомлення має містити не більше 32 000 символів." }],
  ["Upload up to 10 files.", { ru: "Можно загрузить не больше 10 файлов.", uk: "Можна завантажити до 10 файлів." }],
  ["Upload exceeds the file size limit.", { ru: "Размер файла превышает допустимый лимит.", uk: "Файл перевищує допустимий розмір." }],
  ["Upload timed out.", { ru: "Время загрузки истекло. Попробуйте снова.", uk: "Час завантаження минув. Спробуйте ще раз." }],
  ["Invalid file name or empty file.", { ru: "Недопустимое имя файла или пустой файл.", uk: "Неприпустима назва файлу або порожній файл." }],
  ["These files are too large to send.", { ru: "Файлы слишком большие для отправки.", uk: "Файли завеликі для надсилання." }],
  ["Enable topics for this bot in BotFather before creating a conversation.", { ru: "Включите темы для этого бота в BotFather, чтобы создавать разговоры.", uk: "Щоб створювати розмови, увімкніть теми для цього бота в BotFather." }],
  ["Could not create the Telegram topic. Open the bot in Telegram, press Start, and try again.", { ru: "Не удалось создать тему в Telegram. Откройте бота в Telegram, нажмите «Старт» и попробуйте снова.", uk: "Не вдалося створити тему в Telegram. Відкрийте бота в Telegram, натисніть «Старт» і спробуйте ще раз." }],
  ["Use a conversation title of at most 128 characters.", { ru: "Название разговора должно быть не длиннее 128 символов.", uk: "Назва розмови має містити не більше 128 символів." }],
  ["Web chat is unavailable.", { ru: "Веб-чат недоступен.", uk: "Вебчат недоступний." }],
  ["The website is stopping.", { ru: "Сайт перезапускается. Попробуйте чуть позже.", uk: "Сайт перезапускається. Спробуйте трохи пізніше." }],
  ["Request timed out.", { ru: "Время ожидания запроса истекло.", uk: "Час очікування запиту минув." }],
  ["Request is too large.", { ru: "Запрос слишком большой.", uk: "Запит завеликий." }],
  ["This action must come from this website.", { ru: "Это действие можно выполнить только на этом сайте.", uk: "Цю дію можна виконати лише на цьому сайті." }],
  ["This Telegram account is not allowed to use this bot.", { ru: "Этому аккаунту Telegram нельзя пользоваться ботом.", uk: "Цей обліковий запис Telegram не має дозволу користуватися ботом." }],
  ["Not found.", { ru: "Не найдено.", uk: "Не знайдено." }],
  ["Invalid request.", { ru: "Некорректный запрос.", uk: "Некоректний запит." }],
  ["Could not complete the request. Try again.", { ru: "Не удалось выполнить запрос. Попробуйте ещё раз.", uk: "Не вдалося виконати запит. Спробуйте ще раз." }],
  ["The bot could not complete this request. Try again.", { ru: "Бот не смог выполнить запрос. Попробуйте ещё раз.", uk: "Бот не зміг виконати запит. Спробуйте ще раз." }],
  ["The request could not be completed. Try again.", { ru: "Не удалось выполнить запрос. Попробуйте ещё раз.", uk: "Не вдалося виконати запит. Спробуйте ще раз." }],
  ["Could not load this file.", { ru: "Не удалось загрузить файл.", uk: "Не вдалося завантажити файл." }],
  ["Load this attachment manually.", { ru: "Загрузите это вложение вручную.", uk: "Завантажте це вкладення вручну." }],
  ["Attachment exceeds the download limit.", { ru: "Вложение превышает лимит загрузки.", uk: "Вкладення перевищує ліміт завантаження." }],
  ["This attachment could not be retrieved. Try again later.", { ru: "Не удалось получить вложение. Попробуйте позже.", uk: "Не вдалося отримати вкладення. Спробуйте пізніше." }],
]);

export function localizeServerError(message: string, language: UiLanguage, status?: number): string {
  if (language === "en") return message;
  const fallback = status === 429 ? "Too many requests. Wait a moment and try again."
    : status === 413 ? "These files are too large to send."
    : status !== undefined && status >= 500 ? "The bot could not complete this request. Try again."
    : "Could not complete the request. Try again.";
  return (serverErrors.get(message) ?? serverErrors.get(fallback)!)[language];
}

import {
  IconPlug, IconArrowsVertical, IconBrain, IconBrowser, IconCamera, IconCalendarClock, IconClick, IconCode, IconDownload, IconFileCheck,
  IconFileDescription, IconFilePlus, IconFileSearch, IconFileText, IconKeyboard, IconMessageSearch, IconMicrophone, IconPaperclip,
  IconPencil, IconPhoto, IconTerminal2, IconTool, IconWorldSearch, IconWorldWww, IconBrowserPlus, IconBrowserX, IconClockPlus, IconHandClick,
  IconLayoutGrid, IconRoute, IconSend, IconScan, IconX, IconZoomCode, IconWaveSine, IconMusic,
  IconMusicPlus, IconHeadphones, IconUserSearch, IconUsers, IconPlayerPlay, IconPhotoPlus, IconVideo, IconFileTypePdf,
  IconFiles, IconMessages, IconVolume, type Icon,
} from "@tabler/icons-react";
import { plural, type UiLanguage as Language } from "./i18n.js";

const toolNames = {
  mc_task: { en: "Update tasks", ru: "Обновление задач", uk: "Оновлення завдань" },
  mc_status: { en: "Check bot status", ru: "Проверка состояния бота", uk: "Перевірка стану бота" },
  mc_control: { en: "Manage player", ru: "Управление игроком", uk: "Керування гравцем" },
  mc_play: { en: "Play Minecraft", ru: "Игра в Minecraft", uk: "Гра в Minecraft" },
  mc_storage: { en: "Check supplies", ru: "Проверка запасов", uk: "Перевірка запасів" },
  mc_route: { en: "Check route", ru: "Проверка маршрута", uk: "Перевірка маршруту" },
  mc_locations: { en: "Saved places", ru: "Сохранённые места", uk: "Збережені місця" },
  mc_journal: { en: "Notebook", ru: "Записная книжка", uk: "Нотатник" },
  mc_history: { en: "Check history", ru: "Просмотр истории", uk: "Перегляд історії" },
  mc_ask: { en: "Ask a question", ru: "Вопрос владельцу", uk: "Запитання власнику" },
  mc_answer: { en: "Record answer", ru: "Сохранение ответа", uk: "Збереження відповіді" },
  mc_chat: { en: "Send game message", ru: "Сообщение в игре", uk: "Повідомлення у грі" },
  mc_whisper: { en: "Reply privately", ru: "Личный ответ", uk: "Приватна відповідь" },
  mc_chat_style: { en: "Set chat style", ru: "Стиль общения в чате", uk: "Стиль спілкування в чаті" },
  mc_workspace: { en: "Use Minecraft workspace", ru: "Работа в папке Minecraft", uk: "Робота в теці Minecraft" },
  mc_skill: { en: "Read Baritone guide", ru: "Справка по Baritone", uk: "Довідка з Baritone" },
  mc_read: { en: "Read file", ru: "Чтение файла", uk: "Читання файлу" },
  mc_write: { en: "Save file", ru: "Сохранение файла", uk: "Збереження файлу" },
  schedule_chat: { en: "Task scheduler", ru: "Планировщик задач", uk: "Планувальник завдань" },
  web_search: { en: "Search the web", ru: "Поиск в интернете", uk: "Пошук в інтернеті" },
  web_extract: { en: "Read a web page", ru: "Чтение веб-страницы", uk: "Читання вебсторінки" },
  bash: { en: "Run a command", ru: "Выполнение команды", uk: "Виконання команди" },
  exec_command: { en: "Run a command", ru: "Выполнение команды", uk: "Виконання команди" },
  apply_patch: { en: "Edit files", ru: "Изменение файлов", uk: "Редагування файлів" },
  view_image: { en: "View an image", ru: "Просмотр изображения", uk: "Перегляд зображення" },
  get_metadata: { en: "Read video metadata", ru: "Чтение метаданных видео", uk: "Читання метаданих відео" },
  compact: { en: "Compact context", ru: "Сжатие контекста", uk: "Стиснення контексту" },
  mcp: { en: "Use an MCP tool", ru: "Вызов инструмента MCP", uk: "Виклик інструмента MCP" },
  codemode: { en: "Run a script", ru: "Выполнение скрипта", uk: "Виконання скрипту" },
  read: { en: "Read a file", ru: "Чтение файла", uk: "Читання файлу" },
  write: { en: "Write a file", ru: "Запись файла", uk: "Запис файлу" },
  edit: { en: "Edit a file", ru: "Изменение файла", uk: "Редагування файлу" },
  tool_search: { en: "Find tools", ru: "Поиск инструментов", uk: "Пошук інструментів" },
  memo: { en: "Use memory", ru: "Работа с памятью", uk: "Робота з пам’яттю" },
  search_thread: { en: "Search this chat", ru: "Поиск по чату", uk: "Пошук у чаті" },
  load_message: { en: "Open an earlier message", ru: "Открытие сообщения", uk: "Відкриття повідомлення" },
  search_in_file: { en: "Search a file", ru: "Поиск в файле", uk: "Пошук у файлі" },
  read_file_section: { en: "Read part of a file", ru: "Чтение части файла", uk: "Читання частини файлу" },
  materialize_chat_files: { en: "Prepare chat files", ru: "Подготовка файлов из чата", uk: "Підготовка файлів із чату" },
  render_pdf_pages: { en: "Preview PDF pages", ru: "Просмотр страниц PDF", uk: "Перегляд сторінок PDF" },
  inspect_office_file: { en: "Read an Office file", ru: "Чтение документа Office", uk: "Читання документа Office" },
  render_office_preview: { en: "Preview a document", ru: "Предпросмотр документа", uk: "Перегляд документа" },
  validate_office_file: { en: "Check a document", ru: "Проверка документа", uk: "Перевірка документа" },
  inspect_workspace_images: { en: "Look at images", ru: "Просмотр изображений", uk: "Перегляд зображень" },
  create_file: { en: "Create a file", ru: "Создание файла", uk: "Створення файлу" },
  transcribe_audio: { en: "Transcribe audio", ru: "Расшифровка аудио", uk: "Розпізнавання мовлення" },
  inspect_media: { en: "Analyze audio", ru: "Анализ аудио", uk: "Аналіз аудіо" },
  video_view: { en: "View video", ru: "Просмотр видео", uk: "Перегляд відео" },
  generate_audio: { en: "Generate audio", ru: "Генерация звука", uk: "Генерація звуку" },
  extend_audio: { en: "Render audio", ru: "Создание аудио", uk: "Створення аудіо" },
  get_audio_result: { en: "Check audio", ru: "Проверка аудио", uk: "Перевірка аудіо" },
  list_voices: { en: "Find voices", ru: "Поиск голосов", uk: "Пошук голосів" },
  search_voices: { en: "Search Fish Audio voices", ru: "Поиск голосов Fish Audio", uk: "Пошук голосів Fish Audio" },
  get_voice: { en: "Preview voice", ru: "Прослушивание голоса", uk: "Прослуховування голосу" },
  generate_speech: { en: "Generate speech", ru: "Озвучка текста", uk: "Озвучення тексту" },
  generate_image: { en: "Generate an image", ru: "Создание изображения", uk: "Створення зображення" },
  browser_request_user_action: { en: "Hand over the browser", ru: "Передача управления браузером", uk: "Передавання керування браузером" },
  browser_open: { en: "Open a browser tab", ru: "Открытие вкладки браузера", uk: "Відкриття вкладки браузера" },
  browser_list_tabs: { en: "List browser tabs", ru: "Список вкладок браузера", uk: "Список вкладок браузера" },
  browser_navigate: { en: "Go to a page", ru: "Переход на страницу", uk: "Перехід на сторінку" },
  browser_snapshot: { en: "Read the page", ru: "Чтение страницы", uk: "Читання сторінки" },
  browser_click: { en: "Click on the page", ru: "Нажатие на странице", uk: "Натискання на сторінці" },
  browser_type: { en: "Type on the page", ru: "Ввод текста на странице", uk: "Введення тексту на сторінці" },
  browser_press: { en: "Press a key", ru: "Нажатие клавиши", uk: "Натискання клавіші" },
  browser_scroll: { en: "Scroll the page", ru: "Прокрутка страницы", uk: "Прокручування сторінки" },
  browser_screenshot: { en: "Take a screenshot", ru: "Снимок экрана", uk: "Знімок екрана" },
  browser_list_downloads: { en: "List downloads", ru: "Список загрузок", uk: "Список завантажень" },
  browser_send_file: { en: "Send a downloaded file", ru: "Отправка загруженного файла", uk: "Надсилання завантаженого файлу" },
  browser_close_tab: { en: "Close a browser tab", ru: "Закрытие вкладки браузера", uk: "Закриття вкладки браузера" },
  browser_extend_session: { en: "Keep the browser open", ru: "Продление сеанса браузера", uk: "Продовження сеансу браузера" },
  browser_close_session: { en: "Close the browser", ru: "Закрытие браузера", uk: "Закриття браузера" },
} satisfies Record<string, Record<Language, string>>;

/** Readable action names; unknown tools fall back to their identifier in sentence case. */
export function toolLabel(name: string, language: Language): string {
  const known = Object.hasOwn(toolNames, name) ? toolNames[name as keyof typeof toolNames][language] : undefined;
  if (known) return known;
  const words = name.replace(/[_.:-]+/g, " ").trim();
  return words ? words.charAt(0).toLocaleUpperCase() + words.slice(1) : name;
}

const toolIcons: Record<keyof typeof toolNames, Icon> = {
  mc_task: IconFileCheck, mc_status: IconScan, mc_control: IconPlug, mc_play: IconPlayerPlay, mc_storage: IconLayoutGrid,
  mc_route: IconRoute, mc_locations: IconRoute, mc_journal: IconFileText, mc_history: IconMessageSearch,
  mc_ask: IconMessages, mc_answer: IconFileCheck, mc_chat: IconSend, mc_whisper: IconSend, mc_chat_style: IconMessages,
  mc_workspace: IconTerminal2, mc_skill: IconFileText, mc_read: IconFileText, mc_write: IconFilePlus,
  exec_command: IconTerminal2, bash: IconTerminal2, apply_patch: IconPencil, view_image: IconPhoto, get_metadata: IconVideo,
  mcp: IconPlug, compact: IconArrowsVertical, tool_search: IconZoomCode, schedule_chat: IconCalendarClock,
  web_search: IconWorldSearch, web_extract: IconWorldWww, codemode: IconCode, read: IconFileText, read_file_section: IconFileText,
  write: IconFilePlus, create_file: IconFilePlus, edit: IconPencil, memo: IconBrain, search_thread: IconMessageSearch, load_message: IconMessages,
  search_in_file: IconFileSearch, materialize_chat_files: IconPaperclip, render_pdf_pages: IconFileTypePdf, render_office_preview: IconFileDescription,
  inspect_office_file: IconFileSearch, validate_office_file: IconFileCheck, inspect_workspace_images: IconFiles, generate_image: IconPhotoPlus,
  generate_audio: IconMusic, extend_audio: IconMusicPlus, get_audio_result: IconHeadphones,
  list_voices: IconUsers, search_voices: IconUserSearch, get_voice: IconVolume,
  transcribe_audio: IconMicrophone, inspect_media: IconWaveSine, generate_speech: IconVolume, video_view: IconPlayerPlay,
  browser_click: IconClick, browser_type: IconKeyboard, browser_press: IconKeyboard, browser_screenshot: IconCamera,
  browser_scroll: IconArrowsVertical, browser_list_downloads: IconDownload, browser_send_file: IconSend,
  browser_request_user_action: IconHandClick, browser_open: IconBrowserPlus, browser_list_tabs: IconLayoutGrid,
  browser_navigate: IconRoute, browser_snapshot: IconScan, browser_close_tab: IconX,
  browser_extend_session: IconClockPlus, browser_close_session: IconBrowserX,
};

export function toolIcon(name: string): Icon {
  return Object.hasOwn(toolIcons, name) ? toolIcons[name as keyof typeof toolIcons] : name.startsWith("browser_") ? IconBrowser : IconTool;
}

const liveLabels: Record<keyof typeof toolNames, string> = {
  mc_task: "Updating tasks", mc_status: "Checking bot status", mc_control: "Managing player", mc_play: "Playing Minecraft",
  mc_storage: "Checking supplies", mc_route: "Checking route", mc_locations: "Using saved places", mc_journal: "Using notebook",
  mc_history: "Checking history", mc_ask: "Asking a question", mc_answer: "Recording answer", mc_chat: "Sending a game message", mc_whisper: "Replying privately",
  mc_workspace: "Using Minecraft workspace", mc_skill: "Reading Baritone guide",
  mc_chat_style: "Setting chat style", mc_read: "Reading file", mc_write: "Saving file",
  exec_command: "Running command", bash: "Running command", apply_patch: "Editing files", view_image: "Viewing image",
  web_search: "Searching the web", web_extract: "Reading web page", schedule_chat: "Using task scheduler",
  generate_image: "Generating image", generate_speech: "Generating speech", generate_audio: "Generating audio",
  memo: "Using memory", compact: "Compacting context", mcp: "Using MCP tool", search_thread: "Searching this chat",
  read: "Reading file", write: "Writing file", edit: "Editing file", codemode: "Running script", tool_search: "Finding tools",
  get_metadata: "Reading video metadata", load_message: "Opening earlier message", search_in_file: "Searching file",
  read_file_section: "Reading file section", materialize_chat_files: "Preparing chat files", render_pdf_pages: "Previewing PDF pages",
  inspect_office_file: "Reading document", render_office_preview: "Previewing document", validate_office_file: "Checking document",
  inspect_workspace_images: "Viewing images", create_file: "Creating file", transcribe_audio: "Transcribing audio",
  inspect_media: "Analyzing audio", video_view: "Viewing video", extend_audio: "Rendering audio", get_audio_result: "Checking audio",
  list_voices: "Finding voices", search_voices: "Searching voices", get_voice: "Previewing voice",
  browser_request_user_action: "Handing over the browser", browser_open: "Opening browser tab", browser_list_tabs: "Listing browser tabs",
  browser_navigate: "Opening page", browser_snapshot: "Reading page", browser_click: "Clicking on page", browser_type: "Typing on page",
  browser_press: "Pressing key", browser_scroll: "Scrolling page", browser_screenshot: "Taking screenshot",
  browser_list_downloads: "Listing downloads", browser_send_file: "Sending downloaded file", browser_close_tab: "Closing browser tab",
  browser_extend_session: "Extending browser session", browser_close_session: "Closing browser",
};

export function liveToolLabel(name: string, language: Language): string {
  return language === "en" && Object.hasOwn(liveLabels, name) ? liveLabels[name as keyof typeof toolNames] : toolLabel(name, language);
}

const countedActions = {
  exec_command: ["Ran", "command", "команда", "команды", "команд", "команда", "команди", "команд"],
  view_image: ["Viewed", "image", "изображение", "изображения", "изображений", "зображення", "зображення", "зображень"],
  web_search: ["Ran", "web search", "поиск", "поиска", "поисков", "пошук", "пошуки", "пошуків"],
} as const;

/** Count actions without exposing arguments or implying that a failed operation succeeded. */
export function toolGroupLabel(names: string[], language: Language, fallback: string): string {
  const counts = new Map<string, number>();
  for (const name of names) {
    const key = name === "bash" ? "exec_command" : name;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  if (counts.size > 2 || !counts.size) return fallback;
  return [...counts].map(([name, count]) => {
    if (!Object.hasOwn(countedActions, name)) {
      return toolLabel(name, language) + (count > 1 ? ` × ${count}` : "");
    }
    const [verb, noun, one, few, many, oneUk, fewUk, manyUk] = countedActions[name as keyof typeof countedActions];
    if (language === "en") return `${verb} ${count} ${noun}${count === 1 ? "" : noun.endsWith("ch") ? "es" : "s"}`;
    return `${count} ${plural(language, count, language === "uk" ? { one: oneUk, few: fewUk, many: manyUk } : { one, few, many })}`;
  }).join(" · ");
}

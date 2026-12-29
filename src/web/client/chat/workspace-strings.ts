import { useUiLanguage, type UiLanguage } from "../i18n.js";

const en = {
  access: "Access mode",
  autoHint: "Only change files in the project folder.",
  fullHint: "Run commands and change files anywhere your account can access.",
  fullDisabled: "Full access is off on this computer.",
  windows: "In the Windows system tray, open AI KaRiLaA and select “Enable full access mode”.",
  macos: "In the menu bar, open AI KaRiLaA and select “Enable full access mode”. Allow AI KaRiLaA in System Settings → Privacy & Security → Full Disk Access.",
  linux: "On the computer, run this command in a terminal and follow the prompts.",
  offline: "This computer is offline. Open AI KaRiLaA on it or choose another workspace.",
  folder: "Project folder",
  defaultFolder: "Default",
  custom: "Choose another folder",
  enterPath: (name: string) => `Enter the full path of an existing folder on ${name}.`,
  useFolder: "Use folder",
};

const ru: typeof en = {
  access: "Режим доступа",
  autoHint: "Изменять файлы только в папке проекта.",
  fullHint: "Выполнять команды и изменять любые файлы, доступные вашей учётной записи.",
  fullDisabled: "На этом компьютере выключен полный доступ.",
  windows: "Откройте AI KaRiLaA в области уведомлений Windows и выберите «Включить полный доступ».",
  macos: "В строке меню Mac откройте AI KaRiLaA и выберите «Включить полный доступ». Разрешите AI KaRiLaA полный доступ в разделе «Системные настройки» → «Конфиденциальность и безопасность» → «Полный доступ к диску».",
  linux: "Выполните эту команду в терминале на компьютере и следуйте инструкциям.",
  offline: "Компьютер не в сети. Запустите на нём AI KaRiLaA или выберите другую рабочую среду.",
  folder: "Папка проекта",
  defaultFolder: "По умолчанию",
  custom: "Выбрать другую папку",
  enterPath: name => `Введите полный путь к существующей папке на компьютере «${name}».`,
  useFolder: "Выбрать папку",
};

const uk: typeof en = {
  access: "Режим доступу",
  autoHint: "Змінювати файли лише в папці проєкту.",
  fullHint: "Виконувати команди та змінювати будь-які файли, доступні вашому обліковому запису.",
  fullDisabled: "На цьому комп’ютері вимкнено повний доступ.",
  windows: "Відкрийте AI KaRiLaA в області сповіщень Windows і виберіть «Увімкнути повний доступ».",
  macos: "У рядку меню Mac відкрийте AI KaRiLaA і виберіть «Увімкнути повний доступ». Надайте AI KaRiLaA повний доступ у розділі «Системні параметри» → «Приватність і безпека» → «Повний доступ до диска».",
  linux: "Виконайте цю команду в терміналі на комп’ютері й дотримуйтеся вказівок.",
  offline: "Комп’ютер поза мережею. Запустіть на ньому AI KaRiLaA або виберіть інше робоче середовище.",
  folder: "Папка проєкту",
  defaultFolder: "За замовчуванням",
  custom: "Вибрати іншу папку",
  enterPath: name => `Введіть повний шлях до наявної папки на комп’ютері «${name}».`,
  useFolder: "Вибрати папку",
};

const catalogs: Record<UiLanguage, typeof en> = { en, ru, uk };
export const useWorkspaceStrings = () => catalogs[useUiLanguage()];

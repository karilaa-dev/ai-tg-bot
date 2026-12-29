import { useUiLanguage, type UiLanguage } from "../i18n.js";

const en = {
  access: "Access mode",
  autoHint: "Limit changes to the project folder.",
  fullHint: "Allow changes outside the project.",
  fullDisabled: "Full access mode is not enabled on this computer",
  fullEnabled: "Full access mode is now enabled",
  review: "Review warning",
  windows: "In the Windows system tray, open AI KaRiLaA and select “Enable full access mode”.",
  macos: "In the menu bar, open AI KaRiLaA and select “Enable full access mode”. If protected files are blocked, allow AI KaRiLaA in System Settings → Privacy & Security → Full Disk Access. Quit and reopen the app if needed.",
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
  fullHint: "Разрешить изменения за пределами проекта.",
  fullDisabled: "На этом компьютере не включён режим полного доступа",
  fullEnabled: "Режим полного доступа включён",
  review: "Прочитать предупреждение",
  windows: "Откройте AI KaRiLaA в области уведомлений Windows и выберите «Включить полный доступ».",
  macos: "В строке меню Mac откройте AI KaRiLaA и выберите «Включить полный доступ». Если защищённые файлы недоступны, разрешите доступ в разделе «Системные настройки» → «Конфиденциальность и безопасность» → «Полный доступ к диску». При необходимости перезапустите приложение.",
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
  fullHint: "Дозволити зміни за межами проєкту.",
  fullDisabled: "На цьому комп’ютері не ввімкнено режим повного доступу",
  fullEnabled: "Режим повного доступу ввімкнено",
  review: "Прочитати попередження",
  windows: "Відкрийте AI KaRiLaA в області сповіщень Windows і виберіть «Увімкнути повний доступ».",
  macos: "У рядку меню Mac відкрийте AI KaRiLaA і виберіть «Увімкнути повний доступ». Якщо захищені файли недоступні, надайте доступ у розділі «Системні параметри» → «Приватність і безпека» → «Повний доступ до диска». За потреби перезапустіть застосунок.",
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

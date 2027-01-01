import { plural, useUiLanguage, type UiLanguage } from "../i18n.js";

// The board shows the first command of a Horizon script. Keep the full
// script in the console and pass through server messages and errors.
const progressLabels: Record<string, Record<UiLanguage, string>> = {
  state: { en: "Checking player status", ru: "Проверяю состояние игрока", uk: "Перевіряю стан гравця" },
  inventory: { en: "Checking inventory", ru: "Проверяю инвентарь", uk: "Перевіряю інвентар" },
  screen: { en: "Checking open menu", ru: "Проверяю открытое меню", uk: "Перевіряю відкрите меню" },
  "looking-at": { en: "Checking target", ru: "Проверяю цель", uk: "Перевіряю ціль" },
  block: { en: "Checking block", ru: "Проверяю блок", uk: "Перевіряю блок" },
  blocks: { en: "Surveying area", ru: "Осматриваю участок", uk: "Оглядаю ділянку" },
  "find-block": { en: "Searching for blocks", ru: "Ищу блоки", uk: "Шукаю блоки" },
  entities: { en: "Looking around", ru: "Осматриваюсь", uk: "Озираюся" },
  boats: { en: "Looking for boats", ru: "Ищу лодки", uk: "Шукаю човни" },
  boat: { en: "Steering the boat", ru: "Управляю лодкой", uk: "Керую човном" },
  elytra: { en: "Flying with Elytra", ru: "Лечу на элитрах", uk: "Лечу на елітрах" },
  goto: { en: "Walking to target", ru: "Иду к цели", uk: "Іду до цілі" },
  move: { en: "Moving", ru: "Двигаюсь", uk: "Рухаюся" },
  jump: { en: "Jumping", ru: "Прыгаю", uk: "Стрибаю" },
  look: { en: "Aiming", ru: "Прицеливаюсь", uk: "Цілюся" },
  "look-at": { en: "Facing target", ru: "Смотрю на цель", uk: "Дивлюся на ціль" },
  turn: { en: "Turning", ru: "Поворачиваюсь", uk: "Повертаюся" },
  hold: { en: "Holding key", ru: "Удерживаю клавишу", uk: "Утримую клавішу" },
  help: { en: "Checking controls", ru: "Проверяю команды", uk: "Перевіряю команди" },
  drop: { en: "Dropping item", ru: "Выбрасываю предмет", uk: "Викидаю предмет" },
  baritone: { en: "Using Baritone", ru: "Использую Baritone", uk: "Використовую Baritone" },
  horizon: { en: "Walking with Horizon", ru: "Иду с Horizon", uk: "Іду з Horizon" },
  select: { en: "Selecting item", ru: "Выбираю предмет", uk: "Вибираю предмет" },
  "use-item": { en: "Using item", ru: "Использую предмет", uk: "Використовую предмет" },
  break: { en: "Breaking block", ru: "Ломаю блок", uk: "Ламаю блок" },
  place: { en: "Placing block", ru: "Ставлю блок", uk: "Ставлю блок" },
  interact: { en: "Using block", ru: "Взаимодействую с блоком", uk: "Взаємодію з блоком" },
  "interact-entity": { en: "Interacting with entity", ru: "Взаимодействую с сущностью", uk: "Взаємодію із сутністю" },
  attack: { en: "Attacking", ru: "Атакую", uk: "Атакую" },
  hunt: { en: "Hunting", ru: "Охочусь", uk: "Полюю" },
  collect: { en: "Collecting items", ru: "Подбираю предметы", uk: "Підбираю предмети" },
  "open-inventory": { en: "Opening inventory", ru: "Открываю инвентарь", uk: "Відкриваю інвентар" },
  "click-slot": { en: "Clicking slot", ru: "Нажимаю на слот", uk: "Натискаю на слот" },
  close: { en: "Closing menu", ru: "Закрываю меню", uk: "Закриваю меню" },
  wait: { en: "Waiting (ticks)", ru: "Жду (тики)", uk: "Чекаю (тіки)" },
  sleep: { en: "Waiting (seconds)", ru: "Жду (секунды)", uk: "Чекаю (секунди)" },
};

export function minecraftProgress(text: string, language: UiLanguage) {
  const [, count, command, args] = /^(?:(\d+) commands · )?([a-z-]+)(?: ([a-z0-9_:. -]+))?$/.exec(text) ?? [];
  if (!Object.hasOwn(progressLabels, command)) return text;
  const label = progressLabels[command][language] + (args ? " · " + args : "");
  if (!count) return label;
  const unit = language === "en" ? "commands" : plural(language, Number(count), {
    one: "команда", few: language === "ru" ? "команды" : "команди", many: "команд",
  });
  return count + " " + unit + " · " + label;
}

const en = {
  allTasks: "All tasks", attempted: "Sent, awaiting echo", confirmed: "Confirmed", deliveryFailed: "Send failed",
  checking: "Checking Java profile…", invalidOwner: "Couldn’t verify that name. Enter a different Java account from the bot or leave it blank.",
  owner: "Owner nickname", optional: "Optional", ownerHelp: "Use your other Java account. Its public messages and whispers can direct the bot on a trusted online-mode server. Leave blank for website control only.",
  ownerChat: "Messages from {name} can direct the bot. Other players can chat.", settings: "Bot settings", whisper: "Private",
  account: "Account", server: "Server", confirm: "Review", signin: "Sign in with Microsoft", title: "Add your Minecraft bot",
  intro: "Link one Java Edition account. You’ll choose its server next.", disabled: "Minecraft setup hasn’t been enabled on this installation.",
  afkfleet: "Toybox uses afkfleet’s sign-in flow. Microsoft may show Nintendo Switch. Toybox saves an encrypted login for your bot. Only enter a code you requested here.",
  code: "Enter this code on Microsoft’s site. This page will update automatically.", open: "Open Microsoft", address: "Server address",
  choose: "Where should I play?", check: "Check server", review: "Ready to add your bot?", change: "Edit address", create: "Add to Toybox",
  version: "Java 26.4 or 26.4.1 required", players: "players", unlink: "Sign out", private: "Joining is a separate step. You can keep talking while the bot is offline.",
  idlePolicy: "The bot disconnects after 30 idle minutes. Unanswered questions stay saved.",
  offline: "Offline", joining: "Joining", online: "Online", disconnecting: "Leaving", recovering: "Reconnecting",
  disconnect: "Disconnect", pause: "Pause", resume: "Resume", stopAll: "Stop all",
  tasks: "Tasks", paused: "Paused", running: "Working", done: "Done", queued: "Queued", stopped: "Stopped", waiting: "Waiting",
  chat: "Game chat", all: "Console", notebook: "Notebook", terra: "Agent",
  readOnly: "Read only · The bot talks to its agent here", terraEmpty: "No assignments yet", terraHint: "The agent’s instructions, game actions and replies will appear here.",
  files: "Files", messages: "Chat", allChat: "All messages", privateChats: "Private messages",
  export: "Export log", empty: "Nothing here yet", greeting: "What shall we do on the server?",
  example: "Ask me to inspect nearby chests, plan a build from a .litematic file, or reply to a particular player.",
  inventory: "Inventory", equipment: "Armor and offhand", hotbar: "Hotbar", held: "Selected", damage: "Damage", emptySlot: "Empty slot", total: "Total",
  stopTitle: "Stop work and disconnect?", stopText: "This closes all open tasks and questions. Your conversation, files and activity will stay here.", stopConfirm: "Stop and disconnect",
  connect: "Connect",
  route: "Route", health: "Health", food: "Hunger", slots: "Slots", copyPosition: "Copy coordinates", died: "Death", death: "Last death", seen: "Last seen",
  prompt: "Message {name}", working: "Working…", failed: "Couldn’t refresh Minecraft.", safe: "Players can chat with the bot. Only this conversation can direct its work.",
};
const ru: typeof en = {
  allTasks: "Все задачи", attempted: "Отправлено без подтверждения", confirmed: "Подтверждено", deliveryFailed: "Не отправлено",
  checking: "Проверка профиля Java…", invalidOwner: "Не удалось подтвердить ник. Укажите другой аккаунт Java или оставьте поле пустым.",
  owner: "Ник владельца", optional: "Необязательно", ownerHelp: "Укажите свой второй аккаунт Java. Его сообщения в общем чате и в личке управляют ботом на доверенном сервере с проверкой аккаунтов. Оставьте поле пустым для управления только с сайта.",
  ownerChat: "Сообщения от {name} управляют ботом. Остальные игроки могут общаться с ним.", settings: "Настройки бота", whisper: "Личное",
  account: "Аккаунт", server: "Сервер", confirm: "Проверка", signin: "Войти через Microsoft", title: "Добавьте бота Minecraft",
  intro: "Войдите в один аккаунт Java Edition, затем выберите сервер.", disabled: "Minecraft ещё не настроен.",
  afkfleet: "Toybox использует вход через afkfleet. Microsoft может показать Nintendo Switch. Данные входа бота хранятся в зашифрованном виде. Вводите только код, который запросили здесь.",
  code: "Введите код на сайте Microsoft. Страница обновится автоматически.", open: "Открыть Microsoft", address: "Адрес сервера",
  choose: "Где будем играть?", check: "Проверить сервер", review: "Добавить бота?", change: "Изменить адрес", create: "Добавить в Приколюхи",
  version: "Нужна Java 26.4 или 26.4.1", players: "игроков", unlink: "Выйти", private: "Подключение запускается отдельно. Общаться можно и без входа на сервер.",
  idlePolicy: "Через 30 минут без работы бот отключается. Вопросы без ответа сохраняются.",
  offline: "Не в игре", joining: "Вход", online: "В игре", disconnecting: "Выход", recovering: "Восстановление",
  connect: "Войти", disconnect: "Отключить", pause: "Пауза", resume: "Продолжить", stopAll: "Остановить всё",
  tasks: "Задачи", paused: "На паузе", running: "В работе", done: "Готово", queued: "В очереди", stopped: "Остановлено", waiting: "Жду ответа",
  chat: "Чат игры", all: "Консоль", notebook: "Блокнот", terra: "Агент",
  readOnly: "Только просмотр · Здесь бот общается с агентом", terraEmpty: "Пока нет поручений", terraHint: "Здесь появятся поручения, действия в игре и ответы агента.",
  files: "Файлы", messages: "Чат", allChat: "Все сообщения", privateChats: "Личные сообщения",
  export: "Скачать журнал", empty: "Тут пока пусто", greeting: "Что сделаем на сервере?",
  example: "Могу проверить сундуки рядом, изучить файл .litematic или отвечать конкретному игроку.",
  inventory: "Инвентарь", equipment: "Броня и вторая рука", hotbar: "Быстрый доступ", held: "В руке", damage: "Износ", emptySlot: "Пустой слот", total: "Всего",
  stopTitle: "Остановить задачи и отключиться?", stopText: "Все открытые задачи и вопросы будут закрыты. Переписка, файлы и журнал сохранятся.", stopConfirm: "Остановить и отключиться",
  route: "Маршрут", health: "Здоровье", food: "Голод", slots: "Слоты", copyPosition: "Копировать координаты", died: "Смерть", death: "Место смерти", seen: "Последние данные",
  prompt: "Напишите {name}", working: "Работаю…", failed: "Не удалось обновить Minecraft.", safe: "Бот может общаться с игроками. Только вы даёте ему задания здесь.",
};
const uk: typeof en = {
  allTasks: "Усі завдання", attempted: "Надіслано без підтвердження", confirmed: "Підтверджено", deliveryFailed: "Не надіслано",
  checking: "Перевірка профілю Java…", invalidOwner: "Не вдалося підтвердити нік. Укажіть інший акаунт Java або залиште поле порожнім.",
  owner: "Нік власника", optional: "Необов’язково", ownerHelp: "Укажіть свій другий акаунт Java. Його повідомлення в загальному чаті та приватні повідомлення керують ботом на довіреному сервері з перевіркою акаунтів. Залиште поле порожнім для керування лише із сайту.",
  ownerChat: "Повідомлення від {name} керують ботом. Інші гравці можуть спілкуватися з ним.", settings: "Налаштування бота", whisper: "Приватне",
  account: "Акаунт", server: "Сервер", confirm: "Перевірка", signin: "Увійти через Microsoft", title: "Додайте бота Minecraft",
  intro: "Увійдіть в один акаунт Java Edition, потім виберіть сервер.", disabled: "Minecraft ще не налаштовано.",
  afkfleet: "Toybox використовує вхід через afkfleet. Microsoft може показати Nintendo Switch. Дані входу бота зберігаються в зашифрованому вигляді. Вводьте тільки код, який ви запросили тут.",
  code: "Введіть код на сайті Microsoft. Сторінка оновиться автоматично.", open: "Відкрити Microsoft", address: "Адреса сервера",
  choose: "Де будемо грати?", check: "Перевірити сервер", review: "Додати бота?", change: "Змінити адресу", create: "Додати в Приколюхи",
  version: "Потрібна Java 26.4 або 26.4.1", players: "гравців", unlink: "Вийти", private: "Підключення запускається окремо. Можна спілкуватися й без входу на сервер.",
  idlePolicy: "Через 30 хвилин без роботи бот від’єднується. Запитання без відповіді зберігаються.",
  offline: "Поза грою", joining: "Вхід", online: "У грі", disconnecting: "Вихід", recovering: "Відновлення",
  connect: "Увійти", disconnect: "Відключити", pause: "Пауза", resume: "Продовжити", stopAll: "Зупинити все",
  tasks: "Завдання", paused: "На паузі", running: "У роботі", done: "Готово", queued: "У черзі", stopped: "Зупинено", waiting: "Чекаю відповідь",
  chat: "Чат гри", all: "Консоль", notebook: "Нотатник", terra: "Агент",
  readOnly: "Лише перегляд · Тут бот спілкується з агентом", terraEmpty: "Доручень ще немає", terraHint: "Тут з’являться доручення, дії в грі й відповіді агента.",
  files: "Файли", messages: "Чат", allChat: "Усі повідомлення", privateChats: "Приватні повідомлення",
  export: "Завантажити журнал", empty: "Тут поки порожньо", greeting: "Що зробимо на сервері?",
  example: "Можу перевірити скрині поруч, дослідити файл .litematic або відповідати конкретному гравцю.",
  inventory: "Інвентар", equipment: "Броня та друга рука", hotbar: "Швидкий доступ", held: "У руці", damage: "Зношення", emptySlot: "Порожній слот", total: "Разом",
  stopTitle: "Зупинити завдання й відключитися?", stopText: "Усі відкриті завдання й запитання закриються. Розмова, файли та журнал збережуться.", stopConfirm: "Зупинити й відключитися",
  route: "Маршрут", health: "Здоров’я", food: "Голод", slots: "Слоти", copyPosition: "Скопіювати координати", died: "Смерть", death: "Місце смерті", seen: "Останні дані",
  prompt: "Напишіть {name}", working: "Працюю…", failed: "Не вдалося оновити Minecraft.", safe: "Бот може спілкуватися з гравцями. Лише ви даєте йому завдання тут.",
};
export function useMinecraftStrings() {
  const language = useUiLanguage();
  return language === "uk" ? uk : language === "ru" ? ru : en;
}

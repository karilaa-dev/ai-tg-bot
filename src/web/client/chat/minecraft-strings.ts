import { useUiLanguage, type UiLanguage } from "../i18n.js";

// The console retains original player messages. Translate known task activity
// separately and keep any coordinates or server error text intact.
const progressLabels = {
  observe: { en: "Checking inventory and surroundings", ru: "Проверяю инвентарь и окружение", uk: "Перевіряю інвентар і оточення" },
  find: { en: "Looking for blocks", ru: "Ищу блоки", uk: "Шукаю блоки" },
  walk: { en: "Walking", ru: "Иду", uk: "Іду" },
  block: { en: "Checking block", ru: "Проверяю блок", uk: "Перевіряю блок" },
  inspect: { en: "Checking storage", ru: "Проверяю хранилище", uk: "Перевіряю сховище" },
  move_stack: { en: "Moving items", ru: "Переношу предметы", uk: "Переношу предмети" },
  follow: { en: "Following player", ru: "Иду за игроком", uk: "Іду за гравцем" },
  hold: { en: "Selecting an item", ru: "Выбираю предмет", uk: "Вибираю предмет" },
  use: { en: "Using an item", ru: "Использую предмет", uk: "Використовую предмет" },
  mine: { en: "Breaking block", ru: "Ломаю блок", uk: "Ламаю блок" },
  interact: { en: "Using block", ru: "Взаимодействую с блоком", uk: "Взаємодію з блоком" },
  place: { en: "Placing block", ru: "Ставлю блок", uk: "Ставлю блок" },
  glide: { en: "Gliding", ru: "Планирую на элитрах", uk: "Планерую на елітрах" },
  entities: { en: "Looking around", ru: "Осматриваюсь", uk: "Озираюся" },
  pickup: { en: "Collecting items", ru: "Подбираю предметы", uk: "Підбираю предмети" },
  attack: { en: "Fighting", ru: "Сражаюсь", uk: "Б’юся" },
  harvest: { en: "Harvesting", ru: "Собираю урожай", uk: "Збираю врожай" },
  boat: { en: "Traveling by boat", ru: "Плыву на лодке", uk: "Пливу човном" },
  craft: { en: "Crafting", ru: "Создаю предметы", uk: "Створюю предмети" },
  "Approaching storage": { en: "Approaching storage", ru: "Подхожу к хранилищу", uk: "Підходжу до сховища" },
  "Opened storage": { en: "Opened storage", ru: "Хранилище открыто", uk: "Сховище відкрито" },
  "Moving stack": { en: "Moving items", ru: "Переношу предметы", uk: "Переношу предмети" },
  "Read slots and closed storage": { en: "Checked and closed storage", ru: "Хранилище проверено и закрыто", uk: "Сховище перевірено й закрито" },
  "Launching Elytra": { en: "Taking off", ru: "Взлетаю", uk: "Злітаю" },
  "Server confirmed Elytra glide": { en: "Glide confirmed", ru: "Полёт подтверждён", uk: "Політ підтверджено" },
  "Harvesting mature crop": { en: "Harvesting", ru: "Собираю урожай", uk: "Збираю врожай" },
  "Replanting on farmland": { en: "Replanting", ru: "Сажаю заново", uk: "Саджаю знову" },
  "Boarding boat": { en: "Boarding boat", ru: "Сажусь в лодку", uk: "Сідаю в човен" },
  "Boarded. Paddling toward destination": { en: "Paddling to destination", ru: "Плыву к цели", uk: "Пливу до цілі" },
  "Dismounting boat": { en: "Leaving boat", ru: "Выхожу из лодки", uk: "Виходжу з човна" },
  "Moving into melee range": { en: "Closing in", ru: "Сближаюсь с целью", uk: "Наближаюся до цілі" },
} satisfies Record<string, Record<UiLanguage, string>>;

export function minecraftProgress(text: string, language: UiLanguage) {
  const [key] = text.split(" · ", 1);
  return Object.hasOwn(progressLabels, key)
    ? progressLabels[key as keyof typeof progressLabels][language] + text.slice(key.length)
    : text;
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

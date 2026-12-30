start-welcome =
    # 👋 Добро пожаловать в AI-ассистента

    ## С чем я могу помочь
    - 🔎 *Поиск*: находить актуальную информацию, проверять факты по источникам, кратко пересказывать результаты
    - 🎨 *Изображения*: генерировать новые изображения, редактировать стиль, улучшать визуальные промпты
    - 💻 *Код*: запускать скрипты и расчеты, разбирать ошибки, анализировать данные или файлы
    - 📎 *Файлы*: читать документы, создавать отчеты или таблицы, отправлять готовые файлы сюда
    _Напишите сообщение или загрузите файл, чтобы начать._ Команды доступны через /help.
lang-pick = 🌐 Выберите язык. Автоматически выбран: { $lang }.
lang-auto-note = 🌐 Язык выбран по профилю Telegram.
lang-set = ✅ Язык переключен на русский.
tz-ask =
    🕒 *Установка часового пояса*

    Который у вас сейчас час?
    Например: `14:30` или `2:30 PM`. Можно отправить и название часового пояса, например `Europe/Moscow`.
tz-bad-format =
    ⚠️ *Не получилось разобрать время.*

    Отправьте в формате `14:30` или `2:30 PM` либо название часового пояса, например `Europe/Moscow`.
tz-set =
    ✅ *Часовой пояс сохранен*

    Смещение: `{ $offset }`
    Ваше текущее время: `{ $time }`
tz-onboarding-prompt =
    🕒 *Установите часовой пояс*

    Так я буду корректно работать с датами, напоминаниями и ответами, где важно время.
tz-onboarding-btn-set = 🕒 Установить часовой пояс
tz-onboarding-btn-later = Позже
tz-onboarding-btn-moscow = Москва UTC+03:00
tz-moscow-label = Москва
tz-onboarding-later =
    Хорошо. Вы можете установить часовой пояс в любой момент командой /timezone.
tz-direct-set =
    ✅ *Часовой пояс сохранен*

    Место: *{ $label }*
    Смещение: `{ $offset }`
onboarding-ready =
    ✨ *Готово.*

    Можете отправлять задачу.
stream-on = 🌊 Потоковые черновики включены.
stream-off = 📴 Потоковые черновики выключены.
stream-state-on = 🌊 вкл
stream-state-off = 📴 выкл
thinking-placeholder = 💭 Думаю...
scheduled-reply = По расписанию
thinking-done = ✅ Готово.
thinking-incomplete = ⚠️ Работа прервана.
answer-incomplete = ⚠️ Ответ прерван. Текст ниже может быть неполным.
files-withheld = ⚠️ Работа не завершена, поэтому часть файлов не отправлена.
file-reuse-blocked = Не удалось завершить задачу с доступными файлами. Отправлять их повторно не нужно.
image-delivery-failed = Не удалось отправить созданное изображение. Попробуйте ещё раз.
file-delivery-failed = Не удалось отправить созданный файл. Попробуйте ещё раз.
thinking-summary-generating-image = 🎨 Генерирую изображение...
thinking-summary-final = 🧠 Думал { $time }
thinking-final-tool-calls = Вызовы инструментов: { $count }
thinking-final-reasoning = Блоков рассуждений: { $count }
thinking-final-tools = Инструменты:
thinking-final-files = Подготовлено файлов: { $count }
thinking-final-files-capped = Подготовлено файлов: { $sent } из { $requested } (лимит { $limit })
compacting = 🗜 Сжимаю память...
compacted = ✅ Сжато сообщений: { $count }.
busy = ⏳ Я еще работаю в этой теме. Сообщение сохранено для следующего хода.
intake-failed = ⚠️ Не удалось подтвердить, что сообщение сохранено. Если я скоро не отвечу, отправьте его ещё раз.
error-generic = ⚠️ Что-то пошло не так.
error-sandbox-startup = Рабочая среда недоступна. Не удалось начать выполнение запроса.
empty-answer = ⚠️ Работа с инструментами завершилась, но итоговый ответ не вернулся. Попробуйте еще раз или попросите меньший раздел.
file-unsupported = 📎 Этот тип файла не поддерживается.
file-too-big = 📦 Файл слишком большой. Лимит загрузки для ботов Telegram - 20 МБ.
file-doc-legacy = 📄 Файлы .doc не поддерживаются. Сохраните файл как .docx.
processing-file = 📎 Обрабатываю файл...
file-processing-downloading = 📥 Загружаю <code>{ $name }</code>...
file-processing-extracting = 📄 Извлекаю данные из <code>{ $name }</code>...
file-processing-captioning = 🖼️ Описываю <code>{ $name }</code>...
file-processing-indexing = 🔎 Индексирую <code>{ $name }</code>...
    { $percent }%
file-processing-stopping = 🛑 Останавливаю обработку файла...
file-processing-cancelled = 🛑 Обработка файла отменена.
audio-transcribing = 🎙️ Расшифровываю...
audio-download-failed = Не удалось скачать аудио. Попробуйте ещё раз.
audio-no-speech = Не удалось распознать речь в этом аудио. Запишите его ещё раз или отправьте запрос текстом.
audio-transcription-failed = Не удалось расшифровать аудио. Попробуйте ещё раз или отправьте запрос текстом.
audio-transcription-rate-limited = Сервис расшифровки аудио временно ограничил запросы. Попробуйте чуть позже или отправьте запрос текстом.
stop-none = ℹ️ В этом треде нет активной задачи.
turn-stopping = 🛑 Останавливаю активный ход агента...
draft-stopped = 🛑 Ответ остановлен.
turn-stop-button = Остановить
draft-stop-unavailable = ℹ️ Этот ответ уже завершён или отправляется.
turn-pending-cancelled = 🛑 Отложенное сообщение отменено.
file-processed = ✅ Файл <code>{ $name }</code> обработан.
file-source-registered = ✅ Файл <code>{ $name }</code> зарегистрирован для анализа в песочнице.
file-reused = ♻️ Использую сохраненный файл <code>{ $name }</code>.
fork-created = 🌱 Форк создан. Контекст перенесен в новую тему.
fork-failed = ⚠️ Не удалось создать форк. Попробуйте ещё раз.
fork-need-topics = 🧵 Темы не включены для этого бота. Сначала включите Topics в BotFather.
help = 🧭 Команды: /lang, /timezone, /stream, /memory, /stop, /fork, /compact, /help. Для чистого треда начните новую тему Telegram; /fork переносит контекст Codex в новую тему. /stop отменяет активный ход агента или обработку файла. Просмотр записей: /memory view.
private-only = 🔒 Я работаю только в личных чатах.
access-denied = Доступ ограничен. Попросите администратора добавить ваш Telegram ID в список разрешённых пользователей.
registration-required = Отправьте /start в этот чат, чтобы зарегистрироваться перед использованием бота.
unknown-command = ❓ Неизвестная команда. Попробуйте /help.

memory-on = 🧠 Память включена. Команда /memory off выключит её для вас. Просмотр записей: /memory view.
memory-off = 📴 Память выключена. Сохранённые записи и предыдущие сообщения в диалогах остаются. Включить снова: /memory on. Просмотр записей: /memory view.
memory-usage = Используйте /memory on или /memory off. /memory view [страница] показывает сохранённые записи. /memory показывает текущее состояние.
memory-empty = Сохранённых воспоминаний пока нет.
memory-heading = Сохранённые воспоминания · страница { $page } из { $pages } · записей: { $total }, сначала старые
memory-page-missing = На этой странице нет записей. Начните с /memory view.
memory-first = Первая страница
memory-previous = Назад
memory-next = Далее

question-next = Далее
question-back = Назад
question-custom = Свой ответ
question-cancel = Отмена
question-send = Отправить
question-single = Выберите или напишите свой ответ.
question-multiple = Можно выбрать несколько или написать свой ответ.
question-write = Напишите ответ сообщением.
question-empty = Сначала выберите вариант.
question-undeliverable = Тема недоступна. Повторите запрос в новом чате.
browser-open = Открыть браузер
browser-sign-in = Открыть браузер и войти
question-fallback = Тема недоступна. Ответьте в этом чате на сайте.
question-closed = Вопрос уже закрыт.
question-failed = Не удалось обновить вопрос. Попробуйте ещё раз.
question-details = Подробнее
question-less = Свернуть
question-done = ✓ Ответы отправлены

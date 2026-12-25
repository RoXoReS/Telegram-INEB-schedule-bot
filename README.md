# 🤖 Telegram INEB Schedule Bot

Telegram-бот для автоматической рассылки расписаний из группы ВК. Работает на **Cloudflare Workers** с хранением в **KV** и конвертацией Excel → PDF через **Zamzar API**.

## ✨ Возможности

- 📅 **Автоматическая проверка** обновлений расписаний в ВК каждые 10 минут
- 📄 **Конвертация Excel → PDF** (открывается прямо в Telegram)
- 🎓 **Два типа образования** — СПО и ВО
- 👤 **Приватные чаты** — личные настройки для каждого пользователя
- 👥 **Группы** — настройки для всей группы через администраторов
- 🔔 **Умные уведомления** — только о новых расписаниях на следующую неделю и обновлениях текущей
- 👑 **Админ-панель** — статистика, рассылки, блокировки, управление кэшем
- 🚦 **Rate limiting** — защита от спама командами
- 🔄 **Fallback на Excel** — если Zamzar API недоступен, бот отправит оригинальный файл
- 🧪 **Экспериментальные функции** — скриншот расписания с веб-приложения `https://schedule-ineb.vercel.app/` (при ошибке автоматически отправляется обычный PDF/Excel) и выбор группы кнопками в настройках

## 🏗️ Архитектура

```
src/
├── index.js                    # Точка входа, webhook, cron-триггеры
├── telegram-handlers.js        # Обработка сообщений и callback'ов Telegram
├── admin.js                    # Админ-панель (команды /admin)
├── broadcast.js                # Рассылка расписаний пользователям и группам
├── screenshot.js               # Экспериментальные скриншоты расписания и список групп веб-приложения
├── vk-api.js                   # Клиент VK API (стена, комментарии, скачивание файлов)
├── pdf-converter.js            # Конвертация Excel → PDF через Zamzar
├── storage.js                  # Обёртки над KV (users, groups, schedules, PDF cache)
├── schedule-utils.js           # Логика определения типа расписания (текущая/следующая неделя)
├── memory-rate-limiter.js      # Rate limiter для команд бота (в памяти воркера)
├── telegram-rate-limiter.js    # Альтернативные rate limiter'ы
├── rate-limiter.js             # KV-based rate limiter (не используется)
└── utils.js                    # Работа с датами, парсинг типа образования
```

## 🚀 Быстрый старт

### Требования

- Node.js 18+
- Аккаунт [Cloudflare](https://dash.cloudflare.com/sign-up)
- Токен Telegram-бота от [@BotFather](https://t.me/BotFather)
- Токен VK API ([инструкция](https://vkhost.github.io/))
- API-ключ [Zamzar](https://developers.zamzar.com/) (для конвертации PDF, есть бесплатный план)

### Установка

```bash
# 1. Клонируем репозиторий
git clone https://github.com/RoXoReS/Telegram-INEB-schedule-bot.git
cd Telegram-INEB-schedule-bot

# 2. Устанавливаем зависимости
npm install

# 3. Копируем шаблон конфига
cp wrangler.toml.example wrangler.toml
```

### Настройка Cloudflare

#### Создание KV-хранилищ

Боту нужно **8 KV namespace'ов**. Создайте их командами:

```bash
npx wrangler kv:namespace create USER_STORAGE
npx wrangler kv:namespace create GROUP_STORAGE
npx wrangler kv:namespace create SCHEDULE_STORAGE
npx wrangler kv:namespace create METADATA_STORAGE
npx wrangler kv:namespace create PDF_CACHE
npx wrangler kv:namespace create RATE_LIMIT_STORAGE
npx wrangler kv:namespace create ADMIN_STORAGE
npx wrangler kv:namespace create SCREENSHOT_CACHE
```

Каждая команда выведет что-то вроде:

```
[[kv_namespaces]]
binding = "USER_STORAGE"
id = "abc123def456..."
```

Скопируйте полученные `id` в `wrangler.toml` вместо `REPLACE_ME` для соответствующих binding'ов.

#### Настройка переменных

Откройте `wrangler.toml` и заполните секцию `[vars]`:

```toml
[vars]
VK_GROUP_ID = "-123456789"        # ID вашей группы ВК (с минусом)
ADMIN_ID = "123456789"            # Ваш Telegram user ID (узнать: @userinfobot)
CHECK_INTERVAL_MINUTES = "10"     # Интервал проверки в минутах
MAX_REQUESTS_PER_30SEC = "10"     # Лимит команд от одного пользователя
# Опционально: URL веб-приложения для скриншотов
# SCHEDULE_WEB_URL = "https://schedule-ineb.vercel.app"
```

Для экспериментальных скриншотов в `wrangler.toml` уже добавлен binding:
```toml
[browser]
binding = "BROWSER"
```
Он требует `compatibility_date = "2026-03-24"` или новее.

#### Секреты

Секреты **не хранятся в коде** и задаются отдельно:

```bash
npx wrangler secret put BOT_TOKEN      # Токен от @BotFather
npx wrangler secret put VK_TOKEN       # Токен VK API
npx wrangler secret put ZAMZAR_API_KEY # API-ключ Zamzar
```

### Деплой

```bash
npm run deploy
# или
npx wrangler deploy
```

После деплоя Wrangler выведет URL вашего воркера, например:

```
https://schedule-bot.username.workers.dev
```

### Подключение webhook'а Telegram

```bash
curl -X POST "https://api.telegram.org/bot<ВАШ_BOT_TOKEN>/setWebhook?url=https://schedule-bot.username.workers.dev/webhook"
```

Замените `<ВАШ_BOT_TOKEN>` и URL воркера на свои.

Готово! Напишите боту `/start` в Telegram — он должен ответить приветствием.

## 🎮 Использование

### Команды для пользователей (приватный чат)

| Кнопка / команда | Действие |
|---|---|
| `/start` | Приветствие и главное меню |
| `/help` | Справка |
| `/settings` | Настройки (тип образования, автообновления) |
| 📅 **Текущая неделя** | Расписание на текущую неделю |
| 📅 **Следующая неделя** | Расписание на следующую неделю |
| 🎓 **Сменить тип образования** | Переключить СПО / ВО |
| 🔄 **Автообновления** | Вкл/выкл автоматическую рассылку |
| 🧪 **Экспериментальные** | Вкл/выкл скриншот расписания и выбор группы для него |

### Команды для групп

| Команда | Действие |
|---|---|
| `расписание` | Расписание на текущую неделю |
| `расписание некст` | Расписание на следующую неделю |
| `/setup` | Настройка бота для группы (только админы группы) |
| `/help` | Справка |

### Админ-команды

| Команда | Действие |
|---|---|
| `/admin help` | Показать справку |
| `/admin stats` | Статистика бота |
| `/admin check_updates` | Ручная проверка обновлений в ВК |
| `/admin cleanup` | Удалить расписания старше 30 дней |
| `/admin clear_cache confirm` | Очистить кэш PDF |
| `/admin clear_data confirm` | ⚠️ Удалить ВСЕ данные |
| `/admin block [user/group] [id]` | Заблокировать |
| `/admin unblock [user/group] [id]` | Разблокировать |
| `/admin blocked` | Список заблокированных |
| `/admin api_continue` | Возобновить конвертацию PDF |
| `/admin api_disable` | Отключить конвертацию (только Excel) |
| `/admin reconvert_pdfs` | Переконвертировать все PDF |
| `/admin force_broadcast [file]` | Принудительная рассылка файла |

**Загрузка своего расписания:** просто отправьте боту Excel-файл (`.xlsx`/`.xls`), в имени которого есть `СПО` или `ВО`. Бот заменит старое расписание этого типа и предложит сделать рассылку.

## ⚙️ Как это работает

### Пайплайн получения расписания

```
Cron (каждые 10 мин)
    ↓
VK API → получает закреплённый пост → комментарии с вложениями
    ↓
Фильтр Excel-файлов (.xlsx/.xls)
    ↓
Сравнение с сохранёнными: новый / обновлённый / старый?
    ↓
Скачивание файла (3 попытки с задержкой)
    ↓
Zamzar API → конвертация в PDF (или fallback на Excel)
    ↓
Сохранение в KV (файл + метаданные + PDF-кэш)
    ↓
Рассылка подписчикам (по типу образования)
```

### Логика уведомлений

Бот уведомляет **только в двух случаях**:

1. **Новое расписание на следующую неделю** — всегда
2. **Обновление расписания на текущую неделю** — всегда

Остальные изменения (новое на текущую неделю, обновление на следующую и т.д.) сохраняются, но не рассылаются — чтобы не спамить.

### Оптимизация в пятницу/выходные

Если уже есть расписание на следующую неделю и наступила пятница/суббота/воскресенье — бот не тратит ресурсы на скачивание расписания текущей недели (оно уже неактуально).

### Fallback на Excel

Если Zamzar API вернул ошибку (лимиты, недоступность) — бот:

1. Уведомляет админа
2. Отключает API конвертации
3. Начинает отправлять оригинальные Excel-файлы

Возобновить конвертацию: `/admin api_continue`.

### 🧪 Экспериментальные функции

В настройках (личных и групповых) можно включить **скриншот расписания** и выбрать группу для него. Бот отправит расписание как фото с веб-приложения `https://schedule-ineb.vercel.app/` (мобильная версия, выбранная группа и неделя).

- Основной способ — нативный **Cloudflare Browser Run** через binding `BROWSER` (без сторонних API-токенов). На бесплатном плане Workers доступно 10 браузерных минут в день.
- Если binding недоступен или рендер не удался, используется бесплатный keyless-фолбэк **WordPress mShots**.
- Готовые скриншоты кэшируются в KV `SCREENSHOT_CACHE` (14 дней) по ключу «тип образования + неделя + группа + версия расписания + номер/количество частей». Повторные запросы не тратят лимиты Browser Run. Когда приходит новое или обновлённое расписание, версия меняется, и скриншоты автоматически перегенерируются.
- Длинное расписание делится на части по **3 дня** на одно фото (через `/api/screenshot-info/` веб-приложения): шапка остаётся только на первой части, примечание — только на последней; при нескольких частях подпись содержит `📄 Часть X/Y`. Если какую-либо часть не удалось получить или отправить, бот отправляет обычный PDF/Excel.
- Если оба способа не сработали, бот автоматически отправляет обычный PDF/Excel — обычная работа бота не нарушается.
- Адрес веб-приложения можно переопределить переменной `SCHEDULE_WEB_URL` (по умолчанию `https://schedule-ineb.vercel.app`).

## 📁 Структура KV

| Namespace | Ключи | Назначение |
|---|---|---|
| `USER_STORAGE` | `user_<id>` | Настройки пользователей |
| `GROUP_STORAGE` | `group_<id>` | Настройки групп |
| `SCHEDULE_STORAGE` | `file_<name>` | Excel-файлы (base64) |
| `METADATA_STORAGE` | `<name>` | Метаданные файлов (дата, размер, URL) |
| `PDF_CACHE` | `pdf_<name>` | Кэш PDF (TTL 7 дней) |
| `RATE_LIMIT_STORAGE` | `rate_limit_<id>` | (не используется) |
| `ADMIN_STORAGE` | `blocked_list`, `pdf_api_enabled` | Состояние админ-панели |
| `SCREENSHOT_CACHE` | `shot_v1_<hash>` | Кэш PNG/JPEG скриншотов расписания (TTL 14 дней, ключ включает версию расписания) |

## 🔒 Безопасность

- **Секреты** (`BOT_TOKEN`, `VK_TOKEN`, `ZAMZAR_API_KEY`) хранятся только в Cloudflare secrets, не в коде
- **Реальный `wrangler.toml`** с ID неймспейсов не коммитится — используйте `wrangler.toml.example` как шаблон
- **Rate limiting** — 10 команд в минуту на пользователя
- **Блокировка** — админ может заблокировать пользователя или группу
- **Проверка прав** — команды `/admin` доступны только `ADMIN_ID`

## 🛠️ Разработка

```bash
# Локальный запуск (watch mode)
npm run dev

# Деплой
npm run deploy

# Просмотр логов
npx wrangler tail
```

При локальной разработке создайте файл `.dev.vars` (не коммитится):

```
BOT_TOKEN=your_bot_token_here
VK_TOKEN=your_vk_token_here
ZAMZAR_API_KEY=your_zamzar_key_here
```

## 📋 HTTP-эндпоинты

| Метод | Путь | Описание |
|---|---|---|
| `GET` | `/` | Статус-страница |
| `GET` | `/status` | Проверка работоспособности |
| `POST` | `/webhook` | Webhook Telegram |
| `POST` | `/check-updates` | Ручная проверка обновлений |
| `POST` | `/cleanup-old-schedules` | Очистка старых расписаний |
| `POST` | `/clear-cache` | Очистка кэша PDF |
| `POST` | `/reset-rate-limit` | Сброс rate limit |
| `POST` | `/startup-check` | Стартовые проверки |

## 🐛 Известные ограничения

- **Лимит KV:** бесплатный план Cloudflare — 1 GB хранилища, 100 000 чтений/день, 1 000 записей/день. При активном использовании может понадобиться платный план ($5/мес).
- **Лимит Zamzar:** бесплатный план — 100 конвертаций/месяц. При превышении API отключается автоматически.
- **VK API:** 5000 запросов/сутки на токен.
- **Размер файла Telegram:** до 50 МБ для `sendDocument` (ограничение Telegram Bot API).

## 📄 Лицензия

См. [LICENSE](LICENSE).

## 👤 Автор

[RoXoReS](https://github.com/RoXoReS)

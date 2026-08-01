# Discord → Google Таблица без Cloudflare Worker

Эта версия использует обычное постоянное соединение Discord Gateway и запускается на Railway. Cloudflare Worker, Discord Public Key и Interactions Endpoint URL не нужны.

## Что уже должно быть готово

- Discord-приложение и бот созданы.
- Бот добавлен на сервер с `bot` и `applications.commands`.
- Google Apps Script уже вставлен в таблицу, функция `setWebhookSecret()` выполнена.
- Apps Script опубликован как Web App и есть URL, заканчивающийся на `/exec`.

## Важное действие в Discord Developer Portal

Откройте приложение → General Information.

- Поле `Interactions Endpoint URL` оставьте пустым.
- Если там была ссылка Cloudflare, удалите её и сохраните.

Эта версия принимает slash-команды через Gateway, а не через HTTP webhook.

## Размещение на Railway без командной строки

1. Создайте новый **приватный** репозиторий GitHub.
2. Распакуйте этот ZIP.
3. На странице репозитория нажмите `Add file → Upload files`.
4. Перетащите **содержимое папки**, включая `bot.py`, `Dockerfile`, `railway.json`, `players.json`, `requirements.txt`.
5. Не загружайте `.env` и не публикуйте токен.
6. Откройте Railway и войдите через GitHub.
7. Нажмите `New Project → Deploy from GitHub repo`.
8. Выберите созданный приватный репозиторий.
9. Откройте сервис → вкладка `Variables`.
10. Добавьте переменные из `.env.example`.
11. После добавления переменных нажмите `Deploy` или `Redeploy`.
12. Откройте `Deployments → View Logs`.

Успешный запуск выглядит примерно так:

```text
Синхронизировано slash-команд: 3
Бот вошёл как ...
```

## Переменные Railway

```env
DISCORD_TOKEN=токен_бота
DISCORD_GUILD_ID=ID_сервера
DISCORD_CHANNEL_ID=ID_канала
ALLOWED_ROLE_IDS=
APPS_SCRIPT_URL=https://script.google.com/macros/s/.../exec
APPS_SCRIPT_SECRET=тот_же_секрет_из_setWebhookSecret
TIMEZONE=Europe/Berlin
EMPLOYEE_SHARE=0.40
EXPECTED_YEAR=2026
EXPECTED_MONTH=8
LOG_LEVEL=INFO
```

В Railway каждая строка добавляется как отдельная Variable. Кавычки не нужны.

## Проверка

В указанном Discord-канале выполните:

```text
/состояние
```

Затем:

```text
/работа игрок:Ralph Ziegler сумма:4000
```

Повторная команда ещё на 4000 даст итог 8000 в той же ячейке текущего дня.

## Команды

- `/работа` — прибавляет сумму к текущему итогу дня.
- `/итог` — показывает итог за день и месяц.
- `/состояние` — проверяет соединение с Google Таблицей.

## Когда компьютер можно выключить

Сразу после того, как в Railway логах появился успешный вход бота и команда `/состояние` ответила без ошибки. Дальше процесс работает на сервере Railway.

## После изменения Apps Script

В Google Apps Script откройте:

`Deploy → Manage deployments → Edit → New version → Deploy`

URL `/exec` останется прежним, если обновлять существующее развёртывание.

## Август закончился

Для нового месяца нужно создать/подготовить лист с датами и изменить одновременно:

- `EXPECTED_YEAR`, `EXPECTED_MONTH` в Railway;
- при необходимости структуру таблицы и даты в заголовках.

## Безопасность

- Никогда не загружайте токен Discord или секрет Apps Script в GitHub.
- Если токен Discord попал на скриншот или в публичный репозиторий, сразу выполните `Reset Token`.
- Если секрет Apps Script попал на скриншот, задайте новый через `setWebhookSecret()` и обновите `APPS_SCRIPT_SECRET` в Railway.
- Репозиторий держите приватным.

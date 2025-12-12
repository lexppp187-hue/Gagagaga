# Telegram Card Bot (TypeScript)

Этот репозиторий содержит Telegram-бота карточной игры на TypeScript (Telegraf + Postgres).

## Как запустить локально

1. Скопируйте `.env.example` в `.env` и заполните переменные:
```
BOT_TOKEN=...
DATABASE_URL=postgresql://user:pass@host:port/dbname
```

2. Установите зависимости:
```
npm install
```

3. Для разработки:
```
npm run dev
```

4. Для продакшена:
```
npm run build
npm start
```

## Деплой на Render

- Создайте Web Service (Node)
- Build command: `npm run build`
- Start command: `npm start`
- Добавьте env vars: `BOT_TOKEN`, `DATABASE_URL`
- Push repository — Render автоматически задеплоит.

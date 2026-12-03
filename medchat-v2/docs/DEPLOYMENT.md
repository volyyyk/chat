# Развертывание MedChat v2.0

## 1. Состав системы

- **server/** — Node.js 26 LTS, Express, Socket.IO, PostgreSQL, Redis, MinIO
- **web/** — React 19.3 (кабинет врача для ПК)
- **mobile/** — React Native 0.88 / Expo SDK 58 (пациенты и врачи)

## 2. Быстрый старт (Docker)

```bash
cp medchat-v2/server/.env.example medchat-v2/server/.env
cd medchat-v2/docker
docker compose up -d
```

После старта:
- API: http://localhost:5000
- Swagger: http://localhost:5000/api-docs
- WebSocket: ws://localhost:5001
- Web-клиент (dev/preview): http://localhost:3000

## 3. Переменные окружения (server)

| Переменная | Назначение |
|---|---|
| DATABASE_URL | Подключение PostgreSQL (только РФ-хостинг) |
| REDIS_URL | Кэш и rate limiting; для managed Redis используйте `rediss://user:password@host:port` с паролем внутри URL и проверкой TLS-сертификата. Если URL задан, отдельный `REDIS_PASSWORD` не используется |
| JWT_SECRET, JWT_REFRESH_SECRET | Секреты токенов (min 32 символа) |
| MINIO_ENDPOINT/ACCESS_KEY/SECRET | Хранилище файлов |
| CORS_ORIGIN | Разрешенные источники (web-кабинет, мобильные) |
| FILE_TTL_DAYS | Автоудаление файлов врача (по умолчанию 3) |
| TEST_BALANCE_ENABLED | Только для dev или изолированного staging; в production обязательно `false` |

## 4. Запуск без Docker

```bash
cd medchat-v2/server
npm install
npm run db:migrate && npm run db:seed
npm run dev
```

```bash
cd medchat-v2/web
cp .env.example .env   # VITE_API_URL=https://api.medchat.example
npm install
npm start
```

Мобильное приложение: `cd medchat-v2/mobile && npm install && npx expo start`.
Для APK/AAB — EAS Build (expo).

## 5. Продакшн-требования

- TLS 1.2+ на обратном прокси (Nginx/Caddy), редирект HTTP → HTTPS;
- базы данных только на территории РФ (242-ФЗ);
- ежедневные резервные копии PostgreSQL + MinIO с шифрованием;
- мониторинг: uptime + журнал Winston (ротация 10 МБ × 5 файлов);
- rate limiting уже включен (express-rate-limit + Redis);
- liveness: GET /health; readiness для балансировщика: GET /ready (проверяет PostgreSQL, Redis и MinIO).

## 6. Регуляторные шаги (обязательны перед боевым запуском)

1. Подать уведомление об обработке ПДн в Роскомнадзор (152-ФЗ, ст. 22).
2. Присвоить ИСПДн уровень защищенности (Приказ № 996) и выполнить
   требования Приказа ФСТЭК № 21 (для УЗ-1 — аттестация).
3. Опубликовать оферту (docs/OFFER.md) и политику
   конфиденциальности (docs/PRIVACY_POLICY.md) по публичному адресу.
4. Заключить договоры с клиниками (поручение обработки ПДн).
5. При подключении реальных платежей — эквайринг с онлайн-кассой (54-ФЗ).

## 7. Отключение тестового баланса

Реальные платёжные шлюзы не интегрированы. Тестовый баланс разрешён в development и в изолированном staging с `NODE_ENV=production`, `APP_ENV=staging`, `TEST_BALANCE_ENABLED=true` и только синтетическими данными. В production оставляйте `TEST_BALANCE_ENABLED=false`. До реализации provider-specific подписи, идемпотентности и обработки событий платёжные webhooks возвращают `503 WEBHOOK_NOT_CONFIGURED`.

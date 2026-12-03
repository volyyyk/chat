# Чек-лист боевого запуска MedChat

Простыми словами: что проверить, прежде чем пустить в систему настоящих
врачей и пациентов. Пункты-чекбоксы отмечайте по мере выполнения.

---

## 1. Секреты: что и где поменять

Сейчас в файлах репозитория лежат **примеры** секретов (они публичны —
виден каждому, кто открывает GitHub). В боевом запуске каждый такой секрет
нужно заменить на свой случайный.

| Секрет | Где лежит пример | Чем опасен дефолт |
|---|---|---|
| `JWT_SECRET` | `server/.env.example`, `docker/docker-compose.yml` | Зная его, можно выпустить токен любого пользователя и войти в систему кем угодно. Сервер в production сам откажется стартовать, если секрет короче 32 символов или равен примеру (`server/src/config/productionGuard.js`) |
| `ENCRYPTION_SECRET` | `server/.env.example` | Данные, шифруемые этим ключом, перестают быть защищёнными |
| `SESSION_SECRET` | `server/.env.example` | Подмена сессий |
| `PUBLIC_API_URL` | `deploy/.env.prod.example` | Неверный origin ломает ссылки на аватары; в production обязателен канонический HTTPS origin |
| Postgres `postgres/postgres` | `docker/docker-compose.yml` (`POSTGRES_PASSWORD`, `DB_PASSWORD`) | Полный доступ ко всей базе |
| MinIO `minioadmin/minioadmin` | `docker/docker-compose.yml` (`MINIO_ROOT_*`, `MINIO_ACCESS/SECRET_KEY`) | Доступ к загруженным медицинским файлам |
| pgAdmin `admin/admin` | `docker/docker-compose.yml`, профиль `tools` | Доступ к базе через веб-панель. В проде профиль `tools` лучше вообще не запускать |
| Платёжные ключи (YooMoney, Tinkoff, Stripe) | `server/.env.example` | Пока это заглушки; при подключении платёжной системы ключи задавать только через окружение, в git не писать |

Как сгенерировать сильный секрет (на сервере, одна команда):

```
openssl rand -hex 32
```

или, если openssl нет:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

- [ ] `JWT_SECRET` — свой случайный, ≥32 символов, не из репозитория
- [ ] `ENCRYPTION_SECRET`, `SESSION_SECRET` — свои случайные
- [ ] `PUBLIC_API_URL=https://ваш-домен` — канонический HTTPS origin без завершающего `/`
- [ ] Пароль Postgres и ключи MinIO — свои (в compose и в окружении сервера)
- [ ] Никаких реальных секретов в git: только `.env` (он в `.gitignore`) или секреты окружения контейнера

## 2. CORS: кто может обращаться к API из браузера

Сервер читает переменную `CORS_ORIGINS` — список доменов через запятую:

```
CORS_ORIGINS=https://medchat.example.com
```

Правила (см. `server/src/config/corsConfig.js`):

- В **production без `CORS_ORIGINS`** кросс-доменные запросы запрещены:
  чужие сайты не смогут дёргать API из браузера. Ваш сайт, открытый с того
  же домена, что и API, работает без CORS.
- В **development** без переменной разрешены только localhost-порты стека
  (`:3000`, `:3001`, `:3002`, `:19006`, `:8081`) — так было и раньше, для
  разработки ничего менять не нужно.
- Старая переменная `CORS_ORIGIN` ещё читается, но лучше сразу писать
  `CORS_ORIGINS`.

- [ ] `CORS_ORIGINS` задан и содержит только ваши домены (https, без слэша на конце)

## 3. HTTPS (TLS) и reverse proxy

Готовый production-пример — `deploy/Caddyfile.example`. Production Compose публикует nginx только на `127.0.0.1:8080`; Caddy на хосте принимает публичные 80/443, автоматически получает сертификат Let's Encrypt и проксирует сайт, API и WebSocket на loopback origin.

Для временного staging без домена можно использовать `cloudflared tunnel --url http://127.0.0.1:8080`: он выдаст временный HTTPS URL. Укажите его в `PUBLIC_API_URL` и `CORS_ORIGINS`, перезапустите API и используйте тот же адрес в `EXPO_PUBLIC_API_URL` / `EXPO_PUBLIC_WS_URL` мобильного клиента. URL временный; тестируйте только на синтетических данных.

Схема прокси:
- `TRUST_PROXY=2` — внешний Caddy/Cloudflare Tunnel плюс внутренний nginx;
- `TRUST_PROXY=1` — только nginx, если он сам завершает публичный TLS;
- порт 8080 не должен быть доступен извне.
- [ ] Сайт открывается по `https://...`, замок в браузере без предупреждений
- [ ] `TRUST_PROXY` соответствует числу доверенных proxy hop-ов (обычно `2`), лимиты запросов работают корректно
- [ ] `PUBLIC_API_URL` совпадает с внешним HTTPS origin reverse proxy; аватары отдаются через API, а MinIO bucket остаётся приватным
- [ ] Порт 3000 закрыт снаружи, наружу смотрит только прокси (80/443)

## 4. База данных и схема

- Новый боевой сервер поднимает схему миграцией: `npm run db:migrate`
  (базовая миграция `server/migrations/0001-baseline.js` воспроизводит схему
  1-в-1; проверено сравнением pg_dump с тем, что создаёт `sequelize.sync()`).
  Откат: `npm run db:migrate:undo`.
- Индекс поиска по сообщениям (`pg_trgm` + `messages_content_trgm_idx`)
  миграция не создаёт: его добавляет сид (`npm run seed:test`) и делает это
  не-фатально. Если сид в проде не запускается — выполнить руками:
  `CREATE EXTENSION IF NOT EXISTS pg_trgm;`
  `CREATE INDEX IF NOT EXISTS messages_content_trgm_idx ON messages USING gin (content gin_trgm_ops);`
- Managed-Postgres (внешний, по сети): `DB_SSL=true` (по умолчанию).
  `DB_SSL=false` — только когда postgres стоит в закрытой внутренней сети.

- [ ] Схема поднята миграцией (или осознанно выбран sync — это отдельное решение)
- [ ] `DB_SSL` соответствует окружению; при `DB_SSL=true` проверка сертификата обязательна (`DB_SSL_REJECT_UNAUTHORIZED=false` запрещён, для private CA используйте `DB_SSL_CA`)
- [ ] `DB_POOL_MAX` и `DB_POOL_MIN` рассчитаны из лимита соединений managed PostgreSQL и количества реплик (production default: 10 / 0)
- [ ] `APP_ENV=production` и `TEST_BALANCE_ENABLED=false`; тестовый баланс разрешать только при `NODE_ENV=production`, `APP_ENV=staging` с синтетическими пользователями
- [ ] `E2E_REQUIRED=true`, `AUTH_COOKIE_SECURE=true`, `TRUST_PROXY=2` при внешнем proxy + nginx; production guard проверяет обязательные секреты и HTTPS legal URLs

## 5. Что уже включено «из коробки»

- `helmet()` — базовые защитные заголовки.
- Глобальный и отдельный лимит на авторизацию (`express-rate-limit`).
- `E2E_REQUIRED=true` — сервер не принимает незашифрованные сообщения и загрузку файлов без `X-MedChat-E2E-File: 2` и `application/octet-stream`; чтение старых незашифрованных файлов также блокируется. Мобильный чат шифрует вложения на устройстве и расшифровывает у получателя. В веб-клиенте загрузка и скачивание файлов пока отключены: сначала необходимо реализовать там полный E2E-обмен ключами.
  (кроме тестового окружения).
- Проверка `JWT_SECRET` при старте: в production секрет короче 32 символов
  или равный примеру из репозитория останавливает запуск с понятной ошибкой.

## 6. Порядок запуска (кратко)

1. Секреты из раздела 1 — в окружение прод-сервера.
2. `CORS_ORIGINS` — ваши домены.
3. Прокси (раздел 3) + `TRUST_PROXY=2` для внешнего Caddy/Cloudflare и nginx.
4. Compose автоматически применяет миграции через одноразовый `migrate` service до старта API.
5. Запуск сервера в `NODE_ENV=production`; nginx ждёт `/ready`.
6. Проверка: `GET /health` отвечает как liveness, а `GET /ready` возвращает HTTP 200 только при доступных PostgreSQL, Redis и приватном MinIO bucket; вход врача и пациента работает; в
   консоли браузера нет ошибок CORS; `curl -I https://ваш-домен` показывает
   `strict-transport-security` и `x-content-type-options`.


## Ограничения текущего релиза

- Реальные платёжные шлюзы не интегрированы. В production тестовый баланс выключен; операции пополнения/списания возвращают `TEST_BALANCE_DISABLED`, а неизвестные payment methods — `PAYMENT_PROVIDER_NOT_CONFIGURED`.
- Payment/SMS/email/backup webhooks закрыты с `503 WEBHOOK_NOT_CONFIGURED` до реализации provider-specific подписи, идемпотентности и обработки событий. `/api/webhooks/test` отключён в production.
- Прямой JSON-импорт произвольных backup-данных (`POST /api/backups/import`) отключён в production/staging: используйте только восстановление серверного зашифрованного backup с проверкой AES-GCM.
- SMTP, SMS и push-провайдеры не подключены. Не считать email/SMS/push-доставку работающей до отдельной проверки реального провайдера.
- До независимого security review и выполнения требований по персональным/медицинским данным использовать только синтетические тестовые данные.

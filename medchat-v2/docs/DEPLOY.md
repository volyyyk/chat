# DEPLOY: прод-контур MedChat v2 (medchat-v2/deploy/)

> Однонодовый контур: nginx (статика веб-клиента + reverse proxy) + Node-сервер + PostgreSQL 16 + Redis 7 + MinIO — один docker compose. TLS-сертификаты, прод-пароли, платёжные шлюзы, магазины приложений и SMS-гейты (149-ФЗ) — операторские позиции: в репо только примеры и плейсхолдеры.

## Состав

- docker-compose.prod.yml — postgres / redis / minio / server / nginx, healthcheck-и, named-тома
- nginx/medchat.conf — SPA-статика, /api/ и /socket.io/ (websocket upgrade), /health, закомментированный TLS-блок
- .env.prod.example — все переменные окружения плейсхолдерами (копировать в .env.prod)
- backup.sh — PostgreSQL dump + encrypted MinIO snapshot, ротация 14 дней
- ../server/Dockerfile — образ сервера (node:22-alpine, HEALTHCHECK /health)

## Требования

- Linux-хост с Docker Engine >= 24 и compose-плагином v2
- репозиторий medchat-v2 на хосте
- домен (для TLS; без TLS контур работает на http)

## 1. Секреты: .env.prod

    cd medchat-v2/deploy
    cp .env.prod.example .env.prod
    # заполнить CHANGE_ME: пароли БД, JWT_SECRET (openssl rand -hex 32),
    # ENCRYPTION_SECRET, SESSION_SECRET, ключи MinIO, шлюзы/SMTP — по необходимости

Файл .env.prod живёт только на хосте: в git он не попадает, в образ сервера — тоже (.dockerignore).

## 2. Статика веб-клиента: deploy/web

Веб-клиент (CRA) вшивает адрес API при сборке:

    cd medchat-v2/web
    REACT_APP_API_URL=http://your-domain
    npm install && npm run build
    mkdir -p ../deploy/web && cp -r build/* ../deploy/web/

Или возьмите готовый артефакт релиза MedChat-Web-static.zip (GitHub Releases) и распакуйте его в deploy/web/.

## 3. Запуск

    cd medchat-v2/deploy
    docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build

Порядок: сначала поднимаются postgres/redis/minio (healthcheck-и), затем server, затем nginx.
Схема БД: примените миграции (sequelize-cli db:migrate) — см. server/package.json.
Миграция `0002-olm-otk-claim-idempotency` добавляет receipt-поля и unique index для
retry-safe Olm OTK claim. Примените миграции до обновления сервера, который требует
`claimId` в запросах `/olm-claim`.
Бакет medchat-files (MINIO_BUCKET) при необходимости создайте вручную: docker compose --env-file .env.prod -f docker-compose.prod.yml exec minio mc mb /data/medchat-files.

## 4. Проверка

    curl -f http://127.0.0.1/health          # сквозной nginx -> server
    docker compose --env-file .env.prod -f docker-compose.prod.yml ps
    docker compose --env-file .env.prod -f docker-compose.prod.yml logs -f server

Откройте http://your-domain: страница входа веб-клиента должна грузиться, логин — идти через /api/.

## 5. TLS (оператор)

Внутри однонодового compose-контура TLS PostgreSQL отключён явно через DB_SSL=false. Для managed PostgreSQL включите DB_SSL=true (production default) и оставьте DB_SSL_REJECT_UNAUTHORIZED=true: сертификат проверяется по умолчанию. Для частного CA передайте PEM через DB_SSL_CA (переносы строк можно записать как \\n). DB_SSL_REJECT_UNAUTHORIZED=false — только документированное временное исключение. Внешний HTTP(S) TLS: certbot / Let's Encrypt на хосте.
Раскомментируйте TLS-блок в nginx/medchat.conf, смонтируйте ./certs, откройте 443 в docker-compose.prod.yml, перезапустите nginx. После этого обновите CORS_ORIGIN и REACT_APP_API_URL на https-домен и пересоберите статику (шаг 2).

## 5.1 Веб-сессии и CSRF

Веб-клиент больше не сохраняет access/refresh JWT или профиль пользователя в `localStorage`. Сервер выдаёт два HttpOnly cookie: короткоживущий access (`Path=/api`) и refresh (`Path=/api/auth`); JavaScript не может прочитать их. После обновления пользователю потребуется один раз войти заново — старые значения из localStorage клиент очищает.

Для production оставьте `AUTH_COOKIE_SECURE=true` и `AUTH_COOKIE_SAME_SITE=lax`. Если фронтенд и API действительно находятся на разных сайтах (не просто разных поддоменах), используйте `AUTH_COOKIE_SAME_SITE=none` вместе с `AUTH_COOKIE_SECURE=true`; это требует HTTPS. `AUTH_COOKIE_DOMAIN` обычно оставляют пустым, чтобы cookie были host-only. `CORS_ORIGINS`/`CORS_ORIGIN` должен содержать точный origin веб-клиента. Cookie-authenticated unsafe requests дополнительно проверяют Origin; native clients продолжают использовать bearer-токены в JSON-контракте.

## 6. Бэкапы

    chmod +x backup.sh
    ./backup.sh                       # разовый: backups/medchat-<дата>.sql.gz
    # cron: 15 3 * * * cd /path/deploy && ./backup.sh >> backups/backup.log 2>&1

Ротация — 14 дней. Восстановление: gunzip < backups/medchat-<дата>.sql.gz | docker compose exec -T postgres psql -U medchat medchat_v2.

### Очистка истёкших файлов

В API-процессе нет встроенного периодического таймера очистки: это намеренно не запускается в каждом экземпляре сервера, чтобы избежать конкурирующих cleanup loops при масштабировании. Для однонодового production-контура настройте cron на хосте:

    # ежедневно в 04:20 UTC (время хоста)
    20 4 * * * cd /path/medchat-v2/deploy && docker compose --env-file .env.prod -f docker-compose.prod.yml exec -T server npm run cleanup:files >> /path/medchat-v2/deploy/backups/file-cleanup.log 2>&1

Команда удаляет просроченный объект из MinIO и только после успешного удаления помечает запись файла удалённой в PostgreSQL. При ошибках возвращает ненулевой exit code; мониторьте cron exit status и лог. Перед включением на существующих данных сначала выполните проверку на staging с синтетическими файлами.

**Ограничение:** текущий `backup.sh` сохраняет PostgreSQL, но не MinIO object data. Это не полноценная резервная копия медицинских файлов. До реального использования нужно настроить отдельное версионирование/репликацию или согласованный backup/restore MinIO и провести пробное восстановление обоих хранилищ.

## 7. Обновление

    git pull
    docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build

## 8. Ограничения (честно)

- Один хост: нет K8s/кластера, вертикальное масштабирование — по мере надобности.
- PostgreSQL/MinIO без репликации: бэкапы — единственная защита от потери данных.
- TLS, прод-пароли, подписи приложений, SMS-гейт — оператор; в репо только плейсхолдеры.
- Живность контура: /health проверяет связку nginx -> server.
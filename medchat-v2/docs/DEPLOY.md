# DEPLOY: прод-контур MedChat v2 (medchat-v2/deploy/)

> Однонодовый контур: nginx (статика веб-клиента + reverse proxy) + Node-сервер + PostgreSQL 19 + Redis 8.12 + MinIO — один docker compose. TLS-сертификаты, прод-пароли, платёжные шлюзы, магазины приложений и SMS-гейты (149-ФЗ) — операторские позиции: в репо только примеры и плейсхолдеры.

## Состав

- docker-compose.prod.yml — postgres / redis / minio / one-shot migrations / server / nginx, dependency-aware readiness, healthcheck-и, named-тома
- nginx/medchat.conf — SPA-статика, /api/ и /socket.io/ (websocket upgrade), /health, закомментированный TLS-блок
- .env.prod.example — все переменные окружения плейсхолдерами (копировать в .env.prod)
- backup.sh — PostgreSQL dump + encrypted MinIO snapshot, ротация 14 дней
- ../server/Dockerfile — образ сервера (node:26-alpine, HEALTHCHECK /ready)

## Требования

- Linux-хост с Docker Engine >= 24, compose-плагином v2, Python 3 и OpenSSL
- репозиторий medchat-v2 на хосте
- домен и HTTPS-терминация (nginx TLS, внешний reverse proxy или load balancer); production web-auth не работает по plain HTTP, поскольку session cookies всегда Secure

## 1. Секреты: .env.prod

    cd medchat-v2/deploy
    cp .env.prod.example .env.prod
    # заполнить CHANGE_ME: PUBLIC_API_URL (канонический HTTPS origin), пароли БД и Redis,
    # JWT_SECRET (openssl rand -hex 32), ENCRYPTION_SECRET, SESSION_SECRET,
    # ключи MinIO, шлюзы/SMTP — по необходимости. Для каждого секрета используйте
    # независимое значение: openssl rand -hex 32. Не повторяйте один секрет между сервисами.

Файл .env.prod живёт только на хосте: в git он не попадает, в образ сервера — тоже (.dockerignore).

## 2. Статика веб-клиента: deploy/web

Веб-клиент (Vite) по умолчанию использует same-origin API и Socket.IO — nginx уже проксирует `/api` и `/socket.io`:

    cd medchat-v2/web
    npm ci
    npm run build
    rm -rf ../deploy/web
    mkdir -p ../deploy/web
    cp -a build/. ../deploy/web/

Если API вынесен на отдельный origin, задайте HTTPS/WSS адреса именно в команде сборки:

    VITE_API_URL=https://api.medchat.example.com VITE_WS_URL=wss://api.medchat.example.com npm run build

Или возьмите готовый артефакт релиза Loomed-Web-static.zip (GitHub Releases) и распакуйте его в deploy/web/.

## 2.1 Мобильный клиент: адрес staging/production API

В мобильный bundle нельзя зашивать адрес сервера вручную в исходниках. Перед локальным Expo/EAS build задайте публичные переменные (они попадут в клиентское приложение, поэтому здесь не должно быть секретов):

    cd medchat-v2/mobile
    cp .env.example .env.local
    # задайте EXPO_PUBLIC_API_URL и EXPO_PUBLIC_WS_URL на один HTTPS origin API,
    # а EXPO_PUBLIC_STORAGE_URL — на публичный HTTPS origin файлового хранилища.
    # Без любого из трёх release-сборка падает с MOBILE_PUBLIC_URL_NOT_CONFIGURED;
    # адреса medchat.ru больше не подставляются по умолчанию.

Для тестового релиза используйте адрес вашего staging-сервера или временный HTTPS URL туннеля. В изолированном staging с синтетическими пользователями можно отдельно задать EXPO_PUBLIC_TEST_BALANCE_ENABLED=true, только если на сервере также установлено APP_ENV=staging и TEST_BALANCE_ENABLED=true. Для production оставьте оба флага выключенными. app.json и package.json синхронизированы на версию 2.1.0; Android versionCode и iOS buildNumber нужно увеличивать для каждого следующего store build.

## 3. Запуск

    cd medchat-v2/deploy
    docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build

Порядок запуска управляется Compose: сначала PostgreSQL/Redis/MinIO проходят healthcheck-и, затем `minio-init` закрывает bucket для анонимного доступа, а одноразовый сервис `migrate` выполняет `npm run db:migrate`. Только после успешного завершения миграций стартует API; nginx ждёт успешный `/ready`. Если миграция завершается ошибкой, API и nginx не запускаются — исправьте причину, не обходите gate. Вручную запускать миграции после старта не нужно. Это также гарантирует применение `0002-olm-otk-claim-idempotency` до версии сервера, которая требует `claimId` в запросах `/olm-claim`.

## 4. Проверка

    curl -f http://127.0.0.1:8080/health    # liveness через loopback-only nginx origin
    curl -f http://127.0.0.1:8080/ready     # readiness: PostgreSQL + Redis + MinIO
    docker compose --env-file .env.prod -f docker-compose.prod.yml ps
    docker compose --env-file .env.prod -f docker-compose.prod.yml logs -f server

Production file transfer is E2E-only: mobile chat encrypts attachments before upload and decrypts them on the recipient device. The web Files page is currently read-only for encrypted attachments and disables upload/download rather than sending medical files in plaintext. Do not re-enable web upload until it implements the same E2E envelope/key flow.

После настройки HTTPS откройте `https://your-domain`: страница входа должна загружаться, а логин — проходить через `/api/`. До включения TLS проверяйте только внутренний origin через `http://127.0.0.1:8080`; Secure cookies намеренно не отправляются по незашифрованному соединению.

## 5. TLS и внешний доступ

Production Compose публикует nginx только на `127.0.0.1:8080`, а не на публичном интерфейсе. Перед публичным доступом обязательно поставьте TLS reverse proxy на хосте. Готовый пример — `deploy/Caddyfile.example`: установите Caddy на хост, замените домен в файле, скопируйте его в `/etc/caddy/Caddyfile` и выполните `sudo systemctl reload caddy`. Caddy слушает публичные 80/443, получает сертификат Let's Encrypt и проксирует весь сайт (включая API и Socket.IO) на `127.0.0.1:8080`.

Для такой схемы установите `TRUST_PROXY=2`: доверенные hop-ы — внешний Caddy и внутренний nginx. Если TLS завершается непосредственно в nginx (без внешнего proxy), используйте `TRUST_PROXY=1`. Не публикуйте порт 8080 наружу и не доверяйте forwarded-заголовкам от произвольных клиентов.

### Временный бесплатный HTTPS для staging без домена и карты

Для синтетических тестовых пользователей можно использовать Cloudflare Quick Tunnel (не требует собственного домена и платёжной карты):

1. Поднимите Compose с валидными временными HTTPS значениями `PUBLIC_API_URL` и `CORS_ORIGINS` из `.env.prod.example`.
2. На хосте запустите `cloudflared tunnel --url http://127.0.0.1:8080` и скопируйте выданный `https://….trycloudflare.com` адрес.
3. Укажите этот адрес одновременно в `PUBLIC_API_URL` и `CORS_ORIGINS` внутри `.env.prod`, затем пересоздайте API: `docker compose --env-file .env.prod -f docker-compose.prod.yml up -d server nginx`.
4. Задайте тот же адрес в `EXPO_PUBLIC_API_URL` и `EXPO_PUBLIC_WS_URL` мобильного клиента. Для тестового баланса включите оба staging-флага только с синтетическими аккаунтами.

Quick Tunnel временный: URL меняется после остановки туннеля; после смены URL обновите `.env.prod` и перезапустите API. Оставляйте процесс туннеля работающим всё время теста. Не используйте Quick Tunnel для реальных медицинских или персональных данных.

## 5.1 TLS PostgreSQL и дополнительные варианты

Внутри однонодового compose-контура TLS PostgreSQL отключён явно через DB_SSL=false. Для managed PostgreSQL включите DB_SSL=true (production default) и оставьте DB_SSL_REJECT_UNAUTHORIZED=true: сертификат проверяется по умолчанию. Для частного CA передайте PEM через DB_SSL_CA; переносы строк можно записать как `\\n`. `DB_SSL_REJECT_UNAUTHORIZED=false` запрещён production guard: для частного CA передавайте `DB_SSL_CA`, не отключая проверку сертификата. Внешний HTTP(S) TLS обязателен до открытия веб-клиента пользователям. Для Caddy на хосте используйте пример выше; для TLS непосредственно в nginx раскомментируйте TLS-блок в `nginx/medchat.conf`, смонтируйте `./certs`, откройте 443 и установите `TRUST_PROXY=1`. При внешнем TLS proxy используйте `TRUST_PROXY=2` и убедитесь, что он передаёт исходный Host и корректный `X-Forwarded-Proto`. Закройте прямой доступ к origin и разрешите его только доверенному proxy/tunnel, иначе клиент сможет подделать forwarded-заголовки. После настройки обновите `CORS_ORIGINS` и `VITE_API_URL` на HTTPS-домен и пересоберите статику (шаг 2). Не отключайте `AUTH_COOKIE_SECURE` в production ради работы по HTTP.

### Приватность файлов

Production требует три публичных HTTPS-адреса в `.env.prod`: `FRONTEND_URL` (ссылки-приглашения, сброс пароля), `PUBLIC_API_URL` (канонический origin для абсолютных URL профилей и аватаров) и `PUBLIC_STORAGE_URL` (база публичного файлового хранилища). Все три проверяются production-guard при старте API; при отсутствии или невалидном значении сервер не запускается и перечисляет переменные в ошибке. Эти же значения задаются при сборке мобильного клиента как `EXPO_PUBLIC_API_URL`, `EXPO_PUBLIC_WS_URL` и `EXPO_PUBLIC_STORAGE_URL`; в release-сборке нет скрытых доменов-фолбэков. Production Compose передаёт API явный внутренний endpoint `http://minio:9000`: TLS завершается на внешнем nginx/reverse proxy, а соединение API → MinIO остаётся внутри приватной Docker-сети. Для удалённого MinIO используйте явный `https://` endpoint или `MINIO_USE_SSL=true`. В production `MINIO_ENDPOINT`, `MINIO_ACCESS_KEY` и `MINIO_SECRET_KEY` обязательны; dev-значения `minioadmin` не используются как production fallback.

Production Compose запускает `minio-init` до API: он создаёт bucket при необходимости и выполняет `mc anonymous set none`. Сам MinIO bucket остаётся приватным: медицинские файлы загружаются и скачиваются только через авторизованные API routes. Профильные аватары — единственное исключение по видимости: они отдаются как публичные изображения через `GET /api/users/:id/avatar`, который проксирует объект из приватного bucket и не раскрывает MinIO endpoint. Не включайте public/download policy для bucket или медицинских файлов.

## 5.1 Веб-сессии и CSRF

Веб-клиент больше не сохраняет access/refresh JWT или профиль пользователя в `localStorage`. Сервер выдаёт два HttpOnly cookie: короткоживущий access (два узких cookie для `Path=/api` и `Path=/socket.io`) и refresh (`Path=/api/auth`); JavaScript не может прочитать их. После обновления пользователю потребуется один раз войти заново — старые значения из localStorage клиент очищает.

Для production оставьте `AUTH_COOKIE_SECURE=true` и `AUTH_COOKIE_SAME_SITE=lax`. Если фронтенд и API действительно находятся на разных сайтах (не просто разных поддоменах), используйте `AUTH_COOKIE_SAME_SITE=none` вместе с `AUTH_COOKIE_SECURE=true`; это требует HTTPS. `AUTH_COOKIE_DOMAIN` обычно оставляют пустым, чтобы cookie были host-only. `CORS_ORIGINS`/`CORS_ORIGIN` должен содержать точный origin веб-клиента. Cookie-authenticated unsafe requests дополнительно проверяют Origin; native clients продолжают использовать bearer-токены в JSON-контракте.

## 6. Бэкапы PostgreSQL + MinIO

Файлы пользовательских backup-ов приложения хранятся в отдельном named volume `backupdata` и переживают пересоздание контейнера. Инфраструктурные PostgreSQL/MinIO snapshots остаются отдельной процедурой ниже.

Backup keys хранятся отдельно от `.env.prod`, чтобы они не попадали в environment контейнера приложения:

    cp .backup.env.example .backup.env
    chmod 600 .backup.env
    openssl rand -hex 32   # MINIO_BACKUP_PASSPHRASE
    openssl rand -hex 32   # MINIO_BACKUP_HMAC_KEY
    # Вставьте два независимых значения в .backup.env и сохраните offline-копию.

Запуск:

    bash ./backup.sh
    # cron: 15 3 * * * cd /path/deploy && bash ./backup.sh >> backups/backup.log 2>&1

Один запуск создаёт зашифрованный PostgreSQL dump `backups/medchat-<дата>.sql.gz.enc` и зашифрованный MinIO snapshot `backups/minio-<дата>.tar.gz.enc`. Для каждого ciphertext создаётся HMAC-SHA256 sidecar; restore-скрипты проверяют его до расшифровки. Используется AES-256-CBC с PBKDF2; HMAC-ключ независим от passphrase. MinIO objects выгружаются временным MinIO Client container с сохранением доступных метаданных. В production Compose отдельный одноразовый `minio-init` перед запуском API выполняет `mc anonymous set none`; это удаляет старую публичную политику на существующем bucket. API запускается только после успешного завершения init-сервиса. После успешного завершения plaintext-файлы удаляются. Ротация — 14 дней.

PostgreSQL snapshot создаётся с `pg_dump --clean --if-exists`, поэтому restore удаляет и пересоздаёт объекты схемы. PostgreSQL restore перезаписывает данные БД и требует явного подтверждения:

    CONFIRM_POSTGRES_RESTORE=YES bash ./restore-postgres.sh backups/medchat-<дата>.sql.gz.enc

MinIO restore также требует подтверждения и удаляет объекты, отсутствующие в snapshot:

    CONFIRM_MINIO_RESTORE=YES bash ./restore-minio.sh backups/minio-<дата>.tar.gz.enc

Оба скрипта сначала проверяют HMAC, затем расшифровывают архив и только после этого восстанавливают данные. Храните `.backup.env` и резервную копию обоих ключей отдельно от backup-хранилища; без них восстановление невозможно. Проведите тест восстановления PostgreSQL и MinIO на staging до эксплуатации с реальными данными.

### Очистка истёкших файлов

В API-процессе нет встроенного периодического таймера очистки: это намеренно не запускается в каждом экземпляре сервера, чтобы избежать конкурирующих cleanup loops при масштабировании. Для однонодового production-контура настройте cron на хосте:

    # ежедневно в 04:20 UTC (время хоста)
    20 4 * * * cd /path/medchat-v2/deploy && docker compose --env-file .env.prod -f docker-compose.prod.yml exec -T server npm run cleanup:files >> /path/medchat-v2/deploy/backups/file-cleanup.log 2>&1

Команда удаляет просроченный объект из MinIO и только после успешного удаления помечает запись файла удалённой в PostgreSQL. При ошибках возвращает ненулевой exit code; мониторьте cron exit status и лог. Перед включением на существующих данных сначала выполните проверку на staging с синтетическими файлами.

### Автоматическое расписание через systemd (рекомендуется для Linux-хоста)

В репозитории есть unit-файлы в `deploy/systemd/`:
- ежедневный зашифрованный backup PostgreSQL + MinIO в 03:15;
- проверка свежести и парности backup-набора в 04:00;
- очистка истёкших файлов через API в 04:20.

Перед установкой создайте системного пользователя `medchat`, добавьте его в группу `docker`, выдайте ему доступ на чтение `.env.prod` и `.backup.env`, а также запись в `deploy/backups/`. Проверьте, что Docker socket доступен этой группе. Unit-файлы по умолчанию используют каталог `/opt/medchat/medchat-v2/deploy`; если проект расположен иначе, замените этот путь в `WorkingDirectory` и `ReadWritePaths` до установки.

```bash
cd /opt/medchat/medchat-v2/deploy
sudo cp systemd/medchat-*.service systemd/medchat-*.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now medchat-backup.timer medchat-backup-check.timer medchat-cleanup.timer
systemctl list-timers 'medchat-*'
```

Логи доступны через `journalctl -u medchat-backup.service`, `journalctl -u medchat-backup-check.service` и `journalctl -u medchat-cleanup.service`. Freshness-check проверяет наличие PostgreSQL/MinIO пары, HMAC sidecar-файлов и возраст последнего набора (не старше 36 часов); он не расшифровывает backup и не заменяет staging restore drill. Ошибка oneshot-сервиса видна в systemd/journal и должна быть подключена к внешнему мониторингу хоста.

## 6.1 Обновление PostgreSQL 16 → 19 (обязательная миграция данных)

PostgreSQL major releases не совместимы по формату каталога данных. Новый Compose использует отдельный volume `pgdata_v19`; для официального образа PostgreSQL 19 он монтируется в `/var/lib/postgresql`, а фактический `PGDATA` находится в `/var/lib/postgresql/19/docker`. Старый volume PostgreSQL 16 не подключается к серверу 19 и остаётся на диске для отката. **Не монтируйте PostgreSQL 19 в старый путь `/var/lib/postgresql/data`, не удаляйте старый volume и не запускайте `docker compose down -v`.**

**Важно:** backup создаётся на текущем развернутом релизе PostgreSQL 16, до `git pull`/переключения на новую ветку. Выполните этот шаг на старом Compose-файле: новый Compose уже указывает на PostgreSQL 19 и не сможет открыть старый каталог данных.

Перед обновлением остановите запись в приложение и создайте проверенный backup-набор:

```bash
cd medchat-v2/deploy
sudo systemctl stop medchat-cleanup.timer medchat-backup.timer 2>/dev/null || true
bash ./backup.sh
```

Затем обновите код/Compose, поднимите только PostgreSQL 19 (он создаст пустой `pgdata_v19`) и восстановите зашифрованный SQL dump в новый volume. Не запускайте `server` до успешного restore:

```bash
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d postgres
docker compose --env-file .env.prod -f docker-compose.prod.yml ps postgres
CONFIRM_POSTGRES_RESTORE=YES bash ./restore-postgres.sh backups/medchat-<дата>.sql.gz.enc
```

После восстановления проверьте количество пользователей/клиник/чатов, права и индексы на staging. Затем поднимите остальные сервисы: Compose применит pending migrations через `migrate` gate до старта API. Старый PG16 volume сохраняйте до завершения периода отката и отдельного подтверждения целостности. Не запускайте новую версию приложения на пустой базе, если restore завершился с ошибкой.

## 7. Обновление

Сначала — точка возврата (свежий бэкап и SHA текущей версии):

    git rev-parse HEAD > /tmp/medchat-prev-sha
    sudo systemctl start medchat-backup.service
    sudo systemctl start medchat-backup-check.service

Затем сборка и запуск:

    git pull
    docker compose --env-file .env.prod -f docker-compose.prod.yml build
    docker compose --env-file .env.prod -f docker-compose.prod.yml up -d

`up -d` запускает одноразовый `migrate` на том же production-образе и не стартует новый API, пока `sequelize-cli db:migrate` не завершится успешно. После этого API проходит `/ready`, и только затем nginx становится healthy. На одном хосте обновление может вызвать короткое окно недоступности; не рассчитывайте на zero-downtime deploy. При ошибке миграции проверьте `docker compose ... logs migrate`, исправьте миграцию и повторите запуск. Не запускайте сервер вручную в обход зависимости.

### Откат

1. Код — вернуть прошлый коммит и пересобрать:

        git checkout "$(cat /tmp/medchat-prev-sha)"
        docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build
        curl -fsS http://127.0.0.1:8080/health

2. Миграции — `npm run db:migrate:undo` только если применённая миграция обратима и откат не теряет данные. Иначе восстанавливаем PostgreSQL и MinIO из бэкапа, снятого перед обновлением:

        cd deploy
        CONFIRM_POSTGRES_RESTORE=YES bash ./restore-postgres.sh backups/medchat-<дата>.sql.gz.enc
        CONFIRM_MINIO_RESTORE=YES bash ./restore-minio.sh backups/minio-<дата>.tar.gz.enc
        docker compose --env-file .env.prod -f docker-compose.prod.yml up -d

3. Проверка после отката: `curl -fsS http://127.0.0.1:8080/health`, вход в веб-клиент, обмен сообщением между двумя устройствами.

В контуре нет реестра образов: `up -d --build` всегда собирает код из рабочего дерева хоста, поэтому версия сервиса = состояние репозитория, а откат образа — это откат коммита (см. §8).

## 8. Регуляторные шаги (обязательны перед боевым запуском)

1. Подать уведомление об обработке ПДн в Роскомнадзор (152-ФЗ, ст. 22).
2. Присвоить ИСПДн уровень защищенности (Приказ № 996) и выполнить требования Приказа ФСТЭК № 21 (для УЗ-1 — аттестация).
3. Опубликовать оферту (docs/OFFER.md) и политику конфиденциальности (docs/PRIVACY_POLICY.md) по публичному адресу.
4. Заключить договоры с клиниками (поручение обработки ПДн).
5. При подключении реальных платежей — эквайринг с онлайн-кассой (54-ФЗ).

## 9. Ограничения (честно)

- Один хост: нет K8s/кластера, вертикальное масштабирование — по мере надобности.
- PostgreSQL/MinIO без репликации: бэкапы — единственная защита от потери данных.
- TLS, прод-пароли, подписи приложений, SMS-гейт — оператор; в репо только плейсхолдеры.
- Liveness контура: /health проверяет связку nginx -> server; /ready дополнительно проверяет PostgreSQL, Redis и MinIO.
- Реальные платёжные шлюзы не интегрированы. В `.env.prod` оставляйте `APP_ENV=production` и `TEST_BALANCE_ENABLED=false`; тестовый баланс допустим только в изолированном staging при `NODE_ENV=production`, `APP_ENV=staging` и `TEST_BALANCE_ENABLED=true`, исключительно с синтетическими аккаунтами и данными.
- Payment/SMS/email/backup webhooks возвращают `503 WEBHOOK_NOT_CONFIGURED` до реализации provider-specific подписи, идемпотентности и обработки событий. Тестовый webhook отключён в production.
- SMTP, SMS и push-провайдеры не подключены. Не считать email/SMS/push-доставку работающей до проверки реального провайдера.
- Не принимайте реальные платежи и не загружайте реальные медицинские/персональные данные до интеграции провайдеров, независимого security review и юридической проверки.

## 10. Бесплатный тестовый стенд в онлайне (одна команда)

Для закрытой альфы без домена, аккаунтов и оплаты: `deploy/stand-up.sh` на любой
Linux-VM (подойдёт бесплатный тариф облака, Ubuntu 22.04+, 2 ГБ RAM и 2 ГБ диска):

    cd medchat-v2/deploy
    ./stand-up.sh        # поднимет Docker-контур и напечатает https://<…>.trycloudflare.com
    ./stand-down.sh      # остановить (данные в томах сохраняются)

Что делает скрипт: генерирует секреты в `.env.prod` (если файла ещё нет), скачивает
`cloudflared` и открывает бесплатный Quick Tunnel на `127.0.0.1:8080` (nginx из
`docker-compose.prod.yml`), собирает web-клиент в `deploy/web`, выставляет
`APP_ENV=staging` и `TEST_BALANCE_ENABLED=true` (кнопка «+1000 ₽» — имитация оплаты
только для тестов), запускает контур, создаёт аккаунты `seed:test` и проверяет
`/ready` через публичный адрес. Адрес `trycloudflare.com` временный: меняется при
каждом перезапуске скрипта и живёт, пока запущен контур. Это стенд для синтетических
данных, не для реальных пациентов.

На Windows тот же результат «по клику» даёт `launcher/start-loomed.cmd` (сервер +
web-клиент + такой же туннель) — подробности в `launcher/README.md`.
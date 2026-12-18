# Loomed: запуск одной кнопкой и работа с ПК, Android и разных сетей

Коротко: весь проект лежит в GitHub-репозитории
[`volyyyk/chat`](https://github.com/volyyyk/chat), ветка `main`. Ничего дополнительно
скачивать не нужно — «программа запуска одной кнопкой» это папка
[`medchat-v2/launcher/`](../launcher/README.md) внутри репозитория.

## 1. Что нужно установить заранее

| Что | Зачем | Где взять |
|---|---|---|
| Node.js 26.14+ и npm | сервер, web, launcher, Expo | https://nodejs.org/ |
| Git | скачать и обновлять код | https://git-scm.com/downloads |
| Docker Desktop (Windows/macOS) или Docker Engine (Linux) | PostgreSQL, Redis, MinIO | https://www.docker.com/products/docker-desktop/ |
| Expo Go (Android/iOS) или APK Loomed | мобильный клиент пациента | Google Play / APK из GitHub Actions (см. §4) |

Проверка после установки: `node -v` (≥ 26.14), `npm -v`, `docker --version`,
`docker info` (без ошибок).

## 2. Как скачать проект (ПК: Windows, macOS, Linux)

Вариант через терминал:

```bash
git clone https://github.com/volyyyk/chat.git
cd chat/medchat-v2/launcher
```

Вариант без Git: на странице https://github.com/volyyyk/chat нажмите **Code → Download ZIP**,
распакуйте, откройте папку `medchat-v2/launcher`.

Обновить уже скачанный проект до последней версии:

```bash
cd chat && git pull
```

## 3. Запуск одной кнопкой

### Windows

- Двойной клик `medchat-v2\launcher\start-loomed-lan.cmd` — сервер + web для этого ПК и
  той же Wi‑Fi/LAN-сети (быстро, без интернета).
- Двойной клик `medchat-v2\launcher\start-loomed.cmd` — то же + бесплатный публичный
  HTTPS-адрес `https://…trycloudflare.com` для телефона/друзей на других сетях.
- `medchat-v2\launcher\stop-loomed.cmd` — остановить запущенное.
- Либо в PowerShell/CMD: `cd medchat-v2\launcher` и `node launch.js` (меню 1–5).

### macOS и Linux

```bash
cd medchat-v2/launcher
node launch.js            # интерактивное меню 1–5
node launch.js server     # сервер :5000 + web :3002 (localhost и LAN)
node launch.js server --tunnel   # + публичный HTTPS-адрес trycloudflare.com
node launch.js doctor     # врач: сервер + web + открыть браузер
node launch.js clinic     # администратор клиники
node launch.js patient    # пациент: сервер + Expo (QR в терминале)
node launch.js all        # всё сразу
node stop.js              # остановить сервер/web/Expo/туннель
node stop.js --docker     # остановить ещё и контейнеры postgres/redis/minio
```

Что launcher делает сам:

1. поднимает `postgres`, `redis`, `minio` из `medchat-v2/docker` (`docker compose up -d`);
2. при первом запуске создаёт `medchat-v2/server/.env` из `.env.example` со случайным
   `JWT_SECRET` и портом `5000`;
3. ставит зависимости сервера/web/мобильного при необходимости и прогоняет
   `npm run seed:test` (идемпотентно, тестовые аккаунты);
4. запускает сервер на `http://localhost:5000`, web-клиент на `http://localhost:3002`,
   мобильному клиенту передаёт адрес API в локальной сети (`http://<IP-ПК>:5000`);
5. печатает в окне адреса открытия, публичный адрес (если `--tunnel`) и логины/пароли.

Логи запущенных процессов: `medchat-v2/launcher/.run/logs/`.

Тестовые аккаунты: `admin@medchat.test`, `doctor@medchat.test`, `patient1@medchat.test`,
`patient2@medchat.test`, пароль `Test1234!`, код клиники `TESTCLINIC`.

## 4. Клиенты на разных устройствах

| Устройство | Что открыть | Как подключиться |
|---|---|---|
| ПК (Windows/macOS/Linux) | Web-клиент врача/клиники | `http://localhost:3002` на том же ПК; с другого ПК в той же сети — `http://<IP-ПК>:3002` |
| Android, та же Wi‑Fi | Expo Go (пациент) | `node launch.js patient`, отсканировать QR из терминала; launcher сам задаёт `EXPO_PUBLIC_API_URL=http://<IP-ПК>:5000` |
| Android, другая сеть | APK Loomed или браузер | включить `--tunnel`, ввести в приложении публичный адрес `https://…trycloudflare.com` (он проксирует `/api` и WebSocket на локальный сервер) |
| Android-эмулятор на том же ПК | APK Loomed | адрес сервера `http://10.0.2.2:5000` |
| iPhone/iPad | Expo Go или Safari | по той же Wi‑Fi — `http://<IP-ПК>:3002`; из другой сети — адрес туннеля |
| Desktop (Windows/Linux/macOS) | Установщик Loomed Desktop | артефакты сборки в GitHub Actions (workflow CI, задача «Desktop installers (Tauri 2)»), либо запуск из `medchat-v2/desktop` |

### Android: куда вводить адрес сервера

- **Expo Go (клиент `mobile/`)**: адрес берётся из переменной
  `EXPO_PUBLIC_API_URL` (и `EXPO_PUBLIC_WS_URL`); launcher подставляет его сам.
  Для ручного запуска в другой сети:
  ```bash
  cd medchat-v2/mobile
  EXPO_PUBLIC_API_URL="https://<туннель>" EXPO_PUBLIC_WS_URL="https://<туннель>" npx expo start --tunnel
  ```
  (флаг `--tunnel` у Expo туннелирует JS-бандл, чтобы телефон в другой сети получил приложение).
- **Нативный APK (`android/`)**: на экране подключения укажите адрес сервера:
  `http://<IP-ПК>:5000` в одной Wi‑Fi или `https://…trycloudflare.com` из другой сети.
  На Android 17+ приложение запросит разрешение «локальная сеть» — разрешите его.
  Готовый debug APK публикуется в GitHub Actions (workflow CI, задача «Android client debug APK + unit tests»);
  локальная сборка описана в `medchat-v2/android/README_ANDROID.md`.

## 5. Разные сети: варианты

1. **Одна Wi‑Fi/LAN (самый простой).** Launcher `server` или `start-loomed-lan.cmd`.
   Узнайте IP компьютера (`ipconfig` в Windows, `ip addr`/`ifconfig` в Linux/macOS),
   откройте с телефона `http://<IP>:3002`, в APK укажите `http://<IP>:5000`.
   В брандмауэре Windows разрешите Node.js частные сети.
2. **Разные сети без своего сервера — Cloudflare Quick Tunnel.**
   `node launch.js server --tunnel` (или `start-loomed.cmd`). Бесплатно, без аккаунта и
   домена; появляется `https://<случайное>.trycloudflare.com`. Адрес временный — меняется
   при каждом перезапуске, живёт пока открыто окно launcher. Подходит только для тестов
   на синтетических данных: ссылка доступна любому, у кого она есть. HTTPS-туннель также
   нужен для браузерных камеры/микрофона (QR-сканер, звонки) — по `http://<IP>` браузер
   может их заблокировать.
3. **Постоянный адрес — свой VPS с доменом и HTTPS.**
   Инструкции: `medchat-v2/docs/DEPLOY.md` и `medchat-v2/docs/dock/TEST_HOSTING_RU.md`.
   На VPS поднимается `medchat-v2/docker/docker-compose.yml` (сборка образа сервера,
   nginx/HTTPS), клиенты подключаются к вашему домену.

## 6. Разработка: ручной запуск без launcher

```bash
cd medchat-v2
npm run setup                 # установка зависимостей server/web/mobile из lock-файлов
cd docker && docker compose up -d
cd ../server && cp .env.example .env   # PORT=5000, JWT_SECRET ≥ 8 символов
npm run seed:test
cd .. && npm run dev          # сервер :5000 + web :3000
```

Отдельно: мобильный клиент `cd medchat-v2/mobile && npx expo start`,
нативный Android `cd medchat-v2/android && ./gradlew assembleDebug`.
Подробнее: [GETTING_STARTED.md](GETTING_STARTED.md), [FIRST_TEST_RUN.md](FIRST_TEST_RUN.md),
[CLIENT_STATUS.md](CLIENT_STATUS.md).

## 7. Если что-то не работает

- **«Node.js не найден» / версия старая** — установите Node.js 26.14+ с https://nodejs.org/.
- **«Docker Desktop не найден»** — установите Docker Desktop и дождитесь статуса “Engine running”.
- **Сервер не поднялся** — смотрите `medchat-v2/launcher/.run/logs/server.log` и
  `server-install.log`; чаще всего это занятые порты 5432/6379/9000 или Docker не запущен.
- **Телефон не открывает `http://<IP>:3002`** — телефон и ПК должны быть в одной сети,
  без режима «гостевая Wi‑Fi изоляция», в брандмауэре разрешён Node.js.
- **Не работает камера/микрофон в браузере по LAN** — откройте через `--tunnel` (HTTPS).
- **Ссылка туннеля не открывается** — окно launcher было закрыто; перезапустите
  `--tunnel`, адрес будет новым.

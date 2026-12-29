# Loomed — план дальнейших работ (2026-12-29)

Составлен по состоянию GitHub на 2026-12-29: основная ветка `main` (`be2e2bb4`), релиз `v2.1.1`, открытые PR и issues. Это рабочий план «что делать дальше, что обновить и что доделать»; приоритеты — сверху вниз. Дорожная карта этапов — [ROADMAP.md](ROADMAP.md), фактический статус — [PROJECT_STATUS_AND_PLAN_RU.md](PROJECT_STATUS_AND_PLAN_RU.md).

## Обновление 2026-12-29 (аудит безопасности и релиз v2.2.1)

- Проведён аудит по 150 векторам атак (аутентификация/JWT, IDOR/BOLA, массовое присваивание, деньги и вебхуки, бэкапы, XSS/CSP, SSRF, rate limiting, WebSocket, гости/Telegram/ИИ, desktop/Tauri, CI/CD, мобильные клиенты, криптопротокол). Полный отчёт с таблицей исправлений — `docs/SECURITY_AUDIT.md`, раздел «Аудит 29.12.2026».
- Исправлено 16 групп дефектов: проверки сумм и блокировки в `balanceService`, область доступа `transactionController.getStatistics` и атомарная отмена, whitelist медкарты и чатов, проверка суммы/валюты/гонок в вебхуках и платёжном шлюзе, `isAdmin` в отзывах и напоминаниях, `timingSafeEqual` и `auth_date` в Telegram OAuth, случайный `chatId` гостя, `olderThanDays` и производный ключ автобэкапа, clamp пагинации, проверка URL в desktop Tauri, CSP-хэш деплоя, отключение небезопасного CI-job `refresh-node-lockfiles`.
- Регрессионные тесты: `server/tests/security/hardening2026.test.js` (19 тестов); полный серверный набор — 959 passed / 9 skipped / 0 failed; mobile Jest — 119/119; `scripts/ci/tests` — 87/87; ESLint server/mobile/web — 0 ошибок; web build — успешно.
- Версия поднята до `2.2.1` во всех манифестах; релиз `v2.2.1` выпущен из ветки `release/v2.2.1`.
- Остаётся: независимый криптоаудит и пентест инфраструктуры, pin GitHub Actions по SHA, нагрузочный лимит socket-событий, защита от prompt injection в ИИ, release-подпись Android и проверки на физических устройствах. `FLAG_SECURE` в Android добавлен (`MainActivity.onCreate`).

## 0. Снимок состояния

- `main` = `be2e2bb4` (`chore(ci): release log from run 52445394217 [skip ci]`); последний продуктовый коммит — `729bb989` (merge PR #111 из `feat/closed-beta-2026-12`).
- CI на `729bb989` зелёный: run `52166173377` (2026-12-27). После docs-коммитов нужно дождаться нового зелёного `CI`.
- Опубликован релиз [`v2.1.1`](https://github.com/volyyyk/chat/releases/tag/v2.1.1): 8 ассетов, описание с изменениями с `v2.1.0`.
- Ветки `docs/loomed-product-spec-2026-12` (`710e9a54`) и `chore/full-stack-modernization-2026-12` (`b0262182`) уже влиты в `main` — отдельных действий не требуют.
- Открыты 9 dependabot-PR от 2026-12-28 (все с красным CI) и issues `#41`, `#42`, `#43`.

## 1. P0 — сделать первыми (стабилизация)

### 1.1. Разобрать dependabot-PR

Правило из [DEPENDENCY_UPDATE_CHECKLIST.md](DEPENDENCY_UPDATE_CHECKLIST.md): не вливать вслепую, проверять лог упавшей job, перебазировать на актуальный `main`, дождаться полного зелёного CI на финальном SHA. Вливать по одному.

| PR | Что обновляет | Упавшие проверки | Что делать |
|---|---|---|---|
| #103 | Docker: `node` 26.15.0-alpine → 26.15.1-alpine (`server/`) | Live E2E (PostgreSQL, Redis, S3) | Посмотреть лог Live E2E: если флак — перезапуск; если регрессия образа — фикс/пин |
| #108 | Android Gradle-группа, 5 обновлений | Release gate, Android client debug APK + unit tests | Проверить совместимость AGP/Kotlin/Compose, починить компиляцию и тесты |
| #110 | ServerMock Gradle-группа, 5 обновлений | Release gate, ServerMock Kotlin compile | Синхронизировать версии Gradle с #108, починить compile |
| #112 | npm web-группа, ~10 обновлений | Release gate, Olm web/mobile tests, N-API артефакт | Проверить Vite/React/Olm WASM после обновления, починить тесты |
| #113 | npm server-группа | Release gate, k6 load smoke, Core benchmarks | Проверить, не флак ли k6/бенчмарков; прогнать серверные тесты |
| #114 | Expo SDK 58, ~28 обновлений | Release gate, iOS/Android native module compile | Самый крупный риск: проверить Expo/RN-совместимость, при необходимости разбить |
| #115 | Rust core, ~12 обновлений | Release gate, UniFFI, benchmarks | Проверить криптоядро и биндинги, прогнать core-тесты и benchmarks |
| #116 | Rust desktop | Release gate, desktop check/installers | Проверить Tauri/zbus-сборку |
| #117 | Rust `olm-wasm` | Release gate | Проверить сборку WASM и web-тесты Olm |

Порядок: сначала простые (#103, #116, #117), затем Gradle (#108, #110), затем npm (#112, #113), последними — крупные (#115, #114).

### 1.2. Согласовать версионирование

- В файлах проекта (`medchat-v2/package.json`, `web/package.json`, `server/package.json`, мобильные/desktop-манифесты) стоит `2.2.0`, а релиз выпущен как `v2.1.1` — из-за этого Linux-ассеты называются `Loomed_2.2.0_amd64.*`.
- **Решено:** выпускаем `v2.2.0` (версии файлов уже `2.2.0`); `v2.1.1` остаётся историческим релизом.
- **Сделано:** в `.github/workflows/release.yml` добавлен шаг «Build release notes with changelog» — тело релиза собирается из фиксированного описания ассетов и раздела «Изменения» (коммиты previous release → `main`, без `chore(ci): release log`); тег валидируется по `[A-Za-z0-9._-]`.

### 1.3. Открытые issues

- `#43` — Android: завершить QR-приглашения, безопасную передачу данных и регрессию изоляции чатов.
- `#42` — сделать установку Node-зависимостей воспроизводимой и включить lint.
- `#41` — проверить, закрыт ли PR #111; если да — закрыть с ссылкой, если нет — актуализировать объём.

### 1.4. Документация, которая ещё отстаёт

Обновлено в этом проходе: корневой [README](../../README.md), [medchat-v2/README.md](../README.md), [ROADMAP.md](ROADMAP.md), [PROJECT_STATUS_AND_PLAN_RU.md](PROJECT_STATUS_AND_PLAN_RU.md), [CLIENT_STATUS.md](CLIENT_STATUS.md), [LOOMED_COMPLETION_MATRIX.md](LOOMED_COMPLETION_MATRIX.md), [DESIGN.md](../DESIGN.md) (базовая ветка `main`), [BRANCH_PREVIEW.md](BRANCH_PREVIEW.md) (витрина `main`), [docs/README.md](README.md), этот план.

Остаётся обновить:

- **API.md** — нет описаний маршрутов ИИ (`aiController`), RPM/vitals, приёмной, FHIR (`fhirController`), партнёрского API и ключей (`partnerController`, `partnerKeysController`), платёжных адаптеров (`paymentController`), метрик.
- **ARCHITECTURE.md** — добавить новые подсистемы и интеграции декабря.
- **readme_for_AI.md** — обновить список контроллеров/маршрутов и контрактов, если он отстаёт от `server/src/routes`.
- **legal-russia/** — исторические срезы; обновлять по мере юридического ревью, не переписывать задним числом.

## 2. P1 — доделать продукт (закрытая бета)

1. **E2EE-проверки:**
   - Android → web: проверить расшифровку в обычном профиле браузера (в живом тесте конверт сохранён сервером, расшифровка в браузере не проверена).
   - iOS и desktop: проверить runtime Olm-v1 и fallback `x25519-box`; сейчас это каркасы.
   - Зафиксировать результаты в [OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md) и [CLIENT_STATUS.md](CLIENT_STATUS.md).
2. **Новые модули декабря вживую:** пройти пользовательские сценарии ИИ-инструментов, RPM, приёмной, страховых на web и Android; добавить e2e/интеграционные тесты API для них; проверить права ролей и soft-delete.
3. **Push для Kotlin-клиента:** подключить FCM/APNs (нужны ключи владельца), проверить обработку недействительных токенов; Expo Push уже есть.
4. **Staging-контур:** сервер на VPS/облаке, домен + TLS, постоянные PostgreSQL/Redis/MinIO, backup/restore, мониторинг и алерты.
5. **Сборки под устройства:**
   - Android APK/AAB: debug APK собирается в CI и приложен к релизу `v2.2.0` (`Loomed-Android-debug.apk`); release-сборка с R8 (`isMinifyEnabled`/`isShrinkResources`, `proguard-rules.pro`) и `signingConfig` из переменных `ANDROID_KEYSTORE_*` настроена, проверяется в CI шагом `assembleRelease`; release-подпись и тест на физическом устройстве — за владельцем.
   - iOS: Xcode-сборка на macOS (в текущей среде недоступна), xcframework уже в релизе.
   - Desktop: подпись установщиков и автообновление — [DESKTOP_RELEASE.md](DESKTOP_RELEASE.md).
6. **Закрыть хвосты закрытой беты** по [LOOMED_COMPLETION_MATRIX.md](LOOMED_COMPLETION_MATRIX.md): статусы PARTIAL/PROTOTYPE/NOT IMPLEMENTED, включая удаление, многодевайсную доставку и ограничения восстановления.

## 3. P2 — следующие этапы продукта

По [ROADMAP.md](ROADMAP.md):

- **Этап B:** перенос устройств через Wi-Fi (mDNS), BLE GATT, relay с chunked resume, отчёт «перенесено / осталось».
- **Этап C:** группы на MLS (RFC 9420), E2EE-звонки (SFrame + SFU), PQ для долговременных ключей.
- **Этап D:** ACK после долговременного сохранения, многодевайсная доставка, подписанное удаление «у обоих».
- **Этап E:** iOS/Android/desktop релизные сборки и подписи.
- **Этап F:** независимый аудит криптографии и пентест, TLS-верификация, юридическое ревью (152-ФЗ/323-ФЗ, e-рецепты, 2FA UI, retention/cleanup), production-хостинг.

## 4. Что нужно от владельца

- Подписные сертификаты Android, Apple Developer и macOS-раннер для iOS.
- Ключи FCM/APNs для push в Kotlin-клиенте.
- Хостинг/домен/TLS для staging и production.
- ~~Решение по нумерации версий~~ — принято: `v2.2.0`.
- Запуск независимого аудита и юридической проверки перед реальными данными.

## Статус выполнения прохода (2026-12-29)

- **P0.1 Документация:** обновлены `docs/API.md`, `docs/ARCHITECTURE.md`, `docs/readme_for_AI.md`, `README.md`, `ROADMAP.md`, `PROJECT_STATUS_AND_PLAN_RU.md`; зафиксировано решение о версии следующего релиза `v2.2.0`.
- **P0.2 Релизы:** в `.github/workflows/release.yml` добавлены проверка тега и автоматическая сборка описания изменений из changelog (сравнение с предыдущим релизом, запасной вариант — последние коммиты `main`).
- **P0.3 Dependabot:** #103 влит; #108, #110, #112–#116 закрыты с обоснованием в комментариях; #117 (Cargo patch) ждёт окончания CI.
- **P0.4 Issues:** статусы оставлены в #41 и #43; #42 закрывается после зелёного CI на `main`.
- **P1:** добавлен `server/tests/integration/clinicalApi.test.js` (17 тестов, все прошли); серверные E2EE/push/OLM/MLS-тесты — 10 сьютов, 99 тестов; веб-криптография и звонки — 65 тестов; итоги внесены в `OLM_INTEGRATION_STATUS.md`, `CLIENT_STATUS.md`, `LOOMED_COMPLETION_MATRIX.md`.
- **P2:** этапы B–D в основном уже реализованы в коде. В этом проходе закрыты: relay-фолбэк при ошибке прямого канала (`mobile/src/components/DirectTransferPanel.js`, контрактный тест 4/4) и локальная сборка `pq-envelope` после перехода `core` на `ml-kem 0.3` (56 тестов, шаг добавлен в `olm-core-tests.yml`). Открыто: передача файлов по BLE GATT, push Kotlin-клиента (нет ключей FCM/APNs), проверки на физических устройствах.

## Статус выполнения прохода (2026-12-29, вечер)

- **Релиз и ветки:** `v2.2.0` опубликован (9 ассетов, включая `Loomed-Android-debug.apk`), PR #117 влит, issue #42 закрыт и удалён, устаревшие ветки удалены (остались `main` и `release/v2.2.0`). `main` = `7621383b`.
- **Аудит безопасности:** добавлены `.github/workflows/security.yml` (gitleaks, Trivy, CodeQL, предпросмотр Alibaba OpenCodeReview), `.gitleaks.toml`, non-root `USER 1000` + `HEALTHCHECK` в `docker/Dockerfile.server` и `Dockerfile.web`, раздел «Аудит 29.12.2026» в `SECURITY_AUDIT.md`. Workflow проверен на PR #118 (success).
- **ИИ на всех клиентах:** web и mobile — экраны `AiToolsPage`/`AiToolsScreen`; desktop — панель «ИИ (сервер /api/ai)» в `desktop/ui/index.html`; Android — `ApiService.aiModels/aiChatSummary/aiPrescriptionDraft` и экран «ИИ-помощник» в `MedchatApp.kt`.
- **Android release-сборка:** `android/app/build.gradle.kts` — `isMinifyEnabled`/`isShrinkResources`, `proguard-rules.pro` (UniFFI/JNA, ZXing, Compose), `signingConfig` из `ANDROID_KEYSTORE_*`; в CI добавлен шаг `assembleRelease` (проверка R8 без keystore).
- **Интеграционные тесты:** новый `server/tests/integration/appointmentsEprescriptions.test.js` (14 тестов: запись на приём, конфликт, роли, отмена, напоминания; e-рецепты — роли, валидация, отмена, soft-delete). Вместе с `clinicalApi.test.js` и `clinicalControllers.test.js` — 41 тест, все прошли. Исправлена IDOR-утечка: врач в карточке пациента видит только свои приёмы (`appointmentController.getByPatient`).
- **Документация:** обновлены `GETTING_STARTED.md`, `README.md`, этот план, `LOOMED_COMPLETION_MATRIX.md`.
- **Остаётся (нужен владелец):** release-подпись Android, Apple Developer/iOS IPA, подпись desktop, ключи FCM/APNs для push в Kotlin-клиенте, staging-хостинг с доменом/TLS, проверки на физических устройствах, независимый аудит криптографии и юридическое ревью.

## Продолжение (2026-12-29, ночь)

- **Журнал согласий (152-ФЗ):** добавлены модель `Consent`, миграция `0028-consents.js`, маршруты `/api/consents` (запись согласия с типом, версией и источником; список своих; отзыв без удаления строки; чтение журнала пациента лечащим врачом с приёмом) и аудит каждого изменения. Тесты: `server/tests/integration/consents.test.js` — 8, все прошли; вместе с тремя прежними сьютами — 49 тестов.
- **Мобильный клиент:** `mobile/src/services/consentClient.js` (grant/list/withdraw) + `consentClient.test.mjs` — 3 теста, все прошли через `node --test`. Запись согласия с экрана регистрации пока не подключена — следующий шаг для клиентов.
- **Статус CI:** последний прогон на `3bb30b31` — success (CI и Security audit).

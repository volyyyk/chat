# MedChat — статус проекта и план действий

Обновлено: 16 декабря 2026; дополнено 27 декабря 2026. Источник статуса: репозиторий и GitHub Actions; зелёный CI относится только к конкретному commit.
Сводная матрица готовности LOOMED по требованиям: [LOOMED_COMPLETION_MATRIX.md](LOOMED_COMPLETION_MATRIX.md).

## Дополнение 2026-12-27 (рабочее дерево, ещё не в CI этого дня)

- Olm-v1 включён по умолчанию там, где совместим (web + Android): живой тест на Android-эмуляторе — web → Android расшифрован, Android → web конверт сохранён сервером; расшифровка в браузере — ручная проверка. Детали и ограничения: [OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md).
- PQ-режим — кнопка в настройках; QR-перенос аккаунта на новое устройство и восстановление списка переписок (с кем общался, последнее сообщение, дата/время) из серверных метаданных — проверены живыми сценариями.
- Сервер: отдельный `syncRateLimiter` для GET-опроса чатов и ключей (`RATE_LIMIT_SYNC_MAX`, 3000/15 мин); чат-контроллер проверяет права на создание чата; защита от downgrade конвертов v3; валидация публичных ключей.
- Проверки: server unit 901 passed / 9 skipped, Postgres 85 passed, web `npm test` и `npm run build` — зелёные.
- Осталось: ручной прогон Android → web в обычном профиле браузера; iOS/Desktop runtime-тесты Olm; независимый аудит криптографии до реальных данных.

## Коротко: где мы сейчас

MedChat v2 (продукт Loomed) — большой функциональный прототип с сервером, веб-клиентом, Android Compose, Expo/React Native reference-клиентом, Rust crypto core и desktop-каркасом. **Это ещё не публичный релиз и не система для реальных пациентов.** Пока использовать только вымышленные тестовые данные.

Рабочая ветка: `feat/closed-beta-2026-12`, Draft PR #97. `main` (`fac392a78b71ac8be78e1a5e6b273bc15089bf76`) — предок ветки: fast-forward безопасен, конфликтов и посторонних коммитов в `main` нет. Слияние в `main` разрешено владельцем и выполняется fast-forward push после зелёного CI и approval gate.

## Что уже сделано (по коду и проверкам)

- Сервер: REST API, авторизация/роли, чаты и Socket.IO, записи, рецепты, файлы, тестовые платежные сценарии, push-адаптер Expo.
- E2E: клиентское шифрование X25519/NaCl, серверный реестр публичных ключей, fail-closed без plaintext fallback; Rust core и bindings для платформ.
- Основной Android: Kotlin + Jetpack Compose, вход/чаты/QR guest flow и криптографический слой. CI проверяет compile/unit tests; это не равнозначно APK или проверке на телефоне.
- Web: рабочая поверхность врача/клиники и гостевой invite flow; production build входит в CI.
- Expo/RN: сохранён как legacy/reference-клиент; в нём есть интеграция Expo Notifications и EAS-конфигурация. Это **не основной Kotlin Android-клиент**.
- Desktop: Tauri-каркас и CI-установщики; подписи и полноценная эксплуатация не настроены.
- Инфраструктура: Docker Compose, миграции, примеры reverse proxy, health/readiness, backup-инструкции и CI smoke проверки.
- Push backend: отправка через Expo Push Service, пакетирование, обработка недействительных токенов. Реальная доставка на телефон ещё не подтверждена.

## Проверки: что действительно известно

- Текущий head рабочей ветки `feat/closed-beta-2026-12`: `332f30fb142f960fb7687bea27bbef4e85904860` (Draft PR #97; `main` — его предок, fast-forward безопасен).
- CI run `49744084091` на `332f30f` (`workflow_dispatch`, проверено через GitHub API): 30 jobs success, 1 skipped (`Refresh all npm and Cargo dependency manifests and locks` — ручной workflow), 0 failures. Зелёные: Release gate, Server tests (unit + integration), Server tests on real Postgres, PostgreSQL 16→19 dump/restore smoke, E2E smoke, Docker Compose smoke, Web client build, Olm web/mobile client tests, Rust core, Rust dependency audit (cargo-audit), npm dependency audit, N-API, Olm WASM build, оба Android-клиента, Expo SDK 58 native module compile (Android и iOS), iOS smoke, desktop/Tauri, k6, fuzz smoke.
- История ниже — проверки на прежнем head `6dbd3d4` (12.12.2026), до перехода на ветку закрытой беты.
- EAS: Android preview APK и iOS Simulator — success в [run 48957975851](https://github.com/volyyyk/chat/actions/runs/48957975851). Падение Android было из-за R8 (`Missing class java.awt.Component` из JNA, которым UniFFI-биндинги грузят `libmedchat_core.so`); починено consumer-правилами в `modules/medcore-crypto/android/consumer-rules.pro`. Подробности — в `HANDOFF_WINDOWS_LOCAL_AI_RU.md`, раздел 3.
- Последний прогон CI, который успел дойти до тестов до следующего push, выявил две реальные проблемы:
  - Server integration auth tests: тестовый mock не моделировал активные Session и оператор Sequelize `Op.in`; тест refresh всё ещё ожидал plaintext refresh-token, хотя реализация уже ищет хэшированный и legacy-токен. Исправлено в `46f9972d2bd8ab75923bc14fa79c8cf4c4e450ce`.
  - iOS XCFramework smoke: универсальный архив был создан под именем `libmedchat_core-simulator-universal.a`, но проверка ожидала `libmedchat_core.a`. В CI input переименован/сведён к ожидаемому имени. Исправлено в `7e1c95ed087dfcf5f3f8cffd74a28c972611aaa1`.
- Исправлена проверка Socket.IO: ранее handshake проверял подпись JWT, но не проверял, не отозвана ли сессия и активен ли пользователь. Теперь socket auth асинхронно проверяет `isSessionActive` и `isUserActive`; тесты проверяют revoked session и inactive account.
- Другие проверки на предыдущем CI head успешно прошли: web build, E2E smoke, Docker/Compose smoke, PostgreSQL migration smoke, Rust core, N-API, WASM/Olm, Android UniFFI smoke, Android Compose compile-only и desktop check. Это результаты отдельных jobs, не полный release gate.
- Cargo audit и npm audit ранее прошли после обновления lockfiles; текущий полный CI всё ещё нужен для подтверждения на новом head.
- EAS Project ID в `medchat-v2/mobile/app.json`: `906f31b6-484a-46b1-816e-de53651b106c`. Локальные slug и owner: `medchat` / `vlk-team`. Проверка токена и проекта (`Verify Expo token and linked project`) — success на `6dbd3d4`.
- EAS preview builds: [run 48957975851](https://github.com/volyyyk/chat/actions/runs/48957975851) — Android APK success (сборка `6456b6b4-1142-4a5b-b6b4-38a372c8d738`) и iOS Simulator success. В workflow используется `eas build --wait`, поэтому job ждёт реального результата облачной сборки.
- Raw лог EAS-сборки можно получить из CI без локального `EXPO_TOKEN`: workflow `EAS build diagnostics` (`workflow_dispatch` с input `build_id`) вызывает `eas build:view <id> --json`, берёт `logFiles[].url` и скачивает лог. Файл отдаётся с `Content-Encoding: br` — качать только с `curl --compressed`.
- Для EAS исправлен simulator XCFramework: собираются arm64 + x86_64 slices, а CocoaPods search path указывает на `ios-arm64_x86_64-simulator`. Сгенерированные Kotlin/Swift bindings и native libraries принудительно добавляются в CI workspace перед archive inspection; root `.easignore` сохраняет мобильный workspace и исключает секреты/локальные файлы.
- EAS build workflow проверяет содержимое upload archive до cloud build. До успешного завершения EAS jobs APK и iOS Simulator app не считаются готовыми. iOS Simulator app не является IPA для физического iPhone.
- Автоматический dependency refresh переведён в ручной `workflow_dispatch`; обычный PR больше не должен переписывать все manifests/lockfiles и перезапускать CI. Удалён дублирующий push-trigger CI для рабочей ветки; PR events остаются основным триггером.
- На одном из предыдущих server lint runs было 0 ошибок и 74 warning. Это не блокирует компиляцию, но предупреждения нужно разобрать отдельно без удаления фильтров/логики API.

## Что ещё не готово

1. **EAS / push на устройстве:** обе облачные сборки уже прошли; скачать APK со страницы сборки https://expo.dev/accounts/vlk-team/projects/medchat/builds/6456b6b4-1142-4a5b-b6b4-38a372c8d738 и проверить установку и runtime smoke (это ещё не сделано — на облачной машине нет ни устройства, ни эмулятора). Затем настроить Android FCM V1 service-account credentials в Expo/EAS и проверить push foreground/background/terminated.
2. **Push в основном Android Compose:** не считать Expo push автоматически подключённым к Kotlin-приложению; отдельно проверить/реализовать регистрацию Android device token и доставку для этого клиента.
3. **Зависимости:** Dependabot открыл PR #59 (rand_core/vodozemac/UniFFI) и #60 (axios/@types/node). Не принимать их вслепую: PR #59 затрагивает crypto API/версии и требует полного Rust+UniFFI+Olm тестирования; PR #60 требует полного server test + npm audit после обновления lockfile.
4. **Сервер в интернете:** нет подтверждённого staging URL, домена/TLS, постоянно работающей БД/Redis/MinIO и автоматических резервных копий. CI Docker smoke — не размещённый сервер.
5. **Внешние каналы:** реальный SMTP, SMS, Telegram, WhatsApp и VK не подключены. Нужны провайдеры/учётные данные и отдельные тесты; бесплатность и доступность зависят от провайдера.
6. **Мобильный релиз:** нет подтверждённого APK на устройстве, Play Console, production signing, iOS TestFlight/IPA и физического E2E-теста двух устройств.
7. **Безопасность и право:** независимый криптографический аудит, пентест, юридическая проверка медицинских/персональных данных, DPIA/процессы инцидентов и эксплуатационные процедуры не выполнены.
8. **Операционная готовность:** проверка восстановления из резервной копии, мониторинг/алерты, ротация секретов, политика хранения и удаление данных должны быть проверены на отдельном staging.

## План: что делаем дальше

### Этап 1 — стабилизировать ветку (выполнено на `332f30f`)
- Полный CI на `332f30f` зелёный (run `49744084091`: 30 success, 1 skipped, 0 failures).
- `main` — предок ветки, посторонних коммитов нет; слияние возможно fast-forward.
- lint: 0 ошибок (предупреждения не блокируют CI).
- README, ROADMAP, статусные документы и матрица LOOMED сверены с кодом и CI.

### Этап 2 — проверить EAS и push
- Запустить отдельный ручной EAS verification workflow (только авторизация и project:info, без сборки).
- Project ID/slug/owner уже согласованы и `eas project:info` проходит; обе сборки (Android APK, iOS Simulator) на текущем head — success.
- Проверить FCM V1 credentials в Expo Console (их наличие нельзя подтвердить из GitHub), затем проверить реальную доставку на Android.
- Отдельно оценить push для основного Kotlin Compose клиента.

### Этап 3 — тестовый сервер
- Выбрать бесплатный/минимально затратный staging-хостинг с лимитами и без реальных данных.
- Поднять API + PostgreSQL + Redis + MinIO, настроить HTTPS, секреты, миграции, backup/restore и health checks.
- Прогнать тесты двух отдельных пользователей и проверить чаты, E2E, файлы, QR, уведомления и отказоустойчивость.

### Этап 4 — тестовый релиз
- Исправить критические UX/Android проблемы по результатам реального теста.
- Подготовить подписывание и распространение тестовой сборки.
- Только после security/legal/operator gates обсуждать реальные медицинские данные и production.

## Что нужно от владельца проекта

Сейчас от тебя не требуется компьютер или терминал. В нужный момент я попрошу только конкретное действие в браузере/телефоне:
1. Если GitHub покажет `Approve and run` / подтверждение workflow — нажать его для PR #97; для fast-forward слияния в `main` подтвердить approval gate.
2. Для настоящего push на Android — добавить FCM V1 service account в Expo/EAS (JSON-файл, не присылать его в чат).
3. Когда будет готов staging — открыть тестовую ссылку и проверить приложение на телефоне.

**Правило безопасности:** не присылай в чат токены, пароли, Firebase JSON, APNs .p8 или приватные ключи. Никогда не используй реальные данные пациентов в текущем прототипе.

## Главные ссылки

- [Рабочая ветка](https://github.com/volyyyk/chat/tree/feat/closed-beta-2026-12)
- [Draft PR #97](https://github.com/volyyyk/chat/pull/97)
- [GitHub Actions](https://github.com/volyyyk/chat/actions)
- [GitHub Actions secrets](https://github.com/volyyyk/chat/settings/secrets/actions)
- [Expo project](https://expo.dev)
- [Инструкция по push](PUSH_NOTIFICATIONS.md)
- [Чек-лист production/staging](PRODUCTION_CHECKLIST.md)

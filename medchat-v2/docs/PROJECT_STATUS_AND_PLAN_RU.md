# MedChat — статус проекта и план действий

Обновлено: 12 декабря 2026. Источник статуса: репозиторий и GitHub Actions; зелёный CI относится только к конкретному commit.

## Коротко: где мы сейчас

MedChat v2 — большой функциональный прототип с сервером, веб-клиентом, Android Compose, Expo/React Native reference-клиентом, Rust crypto core и desktop-каркасом. **Это ещё не публичный релиз и не система для реальных пациентов.** Пока использовать только вымышленные тестовые данные.

Рабочая ветка: `chore/full-stack-modernization-2026-12`. PR #57 открыт, в `main` не слит. По состоянию на 12.12.2026 ветка diverged: она на 508 коммитов впереди общей точки, а main — на 4 коммита впереди. Четыре main-only коммита: добавление trustProxy.js и теста numeric/subnet proxy policy, затем два revert, удаливших оба файла. Итоговое дерево main не содержит этих двух файлов; содержательной незабранной функциональной разницы по этим четырём коммитам нет. При этом требуется отдельная проверка текущей реализации proxy policy в нашей ветке перед интеграцией. Не делать merge автоматически.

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

- CI run [47156162983](https://github.com/volyyyk/chat/actions/runs/47156162983) на commit `4724f5e8e2208e934a8a84f16bc42bf9fa66afb6` завершился **success**; все 28 jobs, включая Server tests, E2E, Docker, Android/Expo native compile checks и Release gate, завершились успешно.
- После этого ветка продвинулась до `f744cc79a1cd5cd5c95bec7a30e5d1783432d3b2`. Для этого head есть workflow_dispatch run [47156792547](https://github.com/volyyyk/chat/actions/runs/47156792547), который завершился **failure**: Release gate обнаружил `ios-smoke: abandoned` и `expo-ios-native-check: skipped`. Большинство остальных jobs завершились успешно. Это не ошибка Expo access token.
- PR CI для того же head [47156810898](https://github.com/volyyyk/chat/actions/runs/47156810898) имеет `action_required`; фактические jobs не стартовали. Нужно разрешить GitHub требуемое подтверждение/approval для workflow, если интерфейс его запросит, затем получить свежий полный прогон.
- EAS Project ID уже находится в `medchat-v2/mobile/app.json`: `8142a4b0-55b6-4a97-a8d7-0e4bafa0f79c`. `eas.json` содержит preview APK профиль.
- Проверка `eas-cli whoami` 12.12.2026 успешно прошла: GitHub Actions получил `EXPO_TOKEN`, Expo подтвердил авторизацию аккаунта владельца. Токен валиден. После установки зависимостей `eas project:info` выявил реальную конфигурационную ошибку: удалённый EAS project с ID `8142a4b0-55b6-4a97-a8d7-0e4bafa0f79c` имеет slug `dmitry`, а локальный `app.json` — `medchat`. Не менять slug/Project ID автоматически: нужно решить, переименовать ли проект в Expo Console или использовать соответствующий проект MedChat. Сборка не запускалась.
- Успешная компиляция native modules не означает, что APK создан. APK/AAB/IPA не собирались в рамках этих проверок; реальный телефон не тестировался.
- Последний CI на head `744bc3e`: server tests прошли; Kotlin/Compose Android compile-only прошёл; Android UniFFI smoke прошёл; Swift/iOS UniFFI smoke прошёл; Expo Android native compile упал на загрузке Gradle plugin `org.gradle.toolchains.foojay-resolver-convention:1.0.0`; Expo iOS native compile ещё выполнялся на момент проверки. Полный CI ещё не завершён.
- Последний серверный ESLint сообщил 74 warning и 0 errors. Среди них есть как безопасно удаляемые неиспользуемые импорты, так и подозрительные неиспользуемые фильтры/схемы; их нужно разобрать по файлам, не удаляя API-функциональность механически.

## Что ещё не готово

1. **EAS / push на устройстве:** проверить `EXPO_TOKEN` через EAS CLI; проверить принадлежность Project ID; настроить Android FCM V1 service-account credentials в Expo/EAS; затем собрать preview APK (только после отдельного согласия на запуск платной/облачной сборки) и проверить push foreground/background/terminated.
2. **Push в основном Android Compose:** не считать Expo push автоматически подключённым к Kotlin-приложению; отдельно проверить/реализовать регистрацию Android device token и доставку для этого клиента.
3. **Зависимости:** Dependabot открыл PR #59 (rand_core/vodozemac/UniFFI) и #60 (axios/@types/node). Не принимать их вслепую: PR #59 затрагивает crypto API/версии и требует полного Rust+UniFFI+Olm тестирования; PR #60 требует полного server test + npm audit после обновления lockfile.
3. **Сервер в интернете:** нет подтверждённого staging URL, домена/TLS, постоянно работающей БД/Redis/MinIO и автоматических резервных копий. CI Docker smoke — не размещённый сервер.
4. **Внешние каналы:** реальный SMTP, SMS, Telegram, WhatsApp и VK не подключены. Нужны провайдеры/учётные данные и отдельные тесты; бесплатность и доступность зависят от провайдера.
5. **Мобильный релиз:** нет подтверждённого APK на устройстве, Play Console, production signing, iOS TestFlight/IPA и физического E2E-теста двух устройств.
6. **Безопасность и право:** независимый криптографический аудит, пентест, юридическая проверка медицинских/персональных данных, DPIA/процессы инцидентов и эксплуатационные процедуры не выполнены.
7. **Операционная готовность:** проверка восстановления из резервной копии, мониторинг/алерты, ротация секретов, политика хранения и удаление данных должны быть проверены на отдельном staging.

## План: что делаем дальше

### Этап 1 — стабилизировать ветку (делаю сам)
- Получить полный CI на актуальном head; устранить только подтверждённые причины падений.
- Разобрать main-only commits: два proxy-файла добавлялись, но затем оба были удалены двумя revert-коммитами; перед интеграцией проверить, что текущий trust-proxy конфиг в нашей ветке не имеет дефекта.
- Разобрать `ios-smoke: abandoned` и почему Expo iOS job был skipped; не ослаблять release gate ради зелёной галочки.
- Проверить lint warnings и ошибки без отключения правил и без удаления работающей логики.
- Сверить текущую ветку с main и подготовить безопасный план разрешения 4 коммитов расхождения.
- Привести главные README и статусные документы к единому фактическому состоянию.

### Этап 2 — проверить EAS и push
- Запустить отдельный ручной EAS verification workflow (только авторизация и project:info, без сборки).
- После согласования slug/project ID повторить `eas project:info`; проверить FCM V1 credentials в Expo Console (их наличие нельзя подтвердить из GitHub).
- После твоего разрешения запустить EAS preview APK для Expo/RN reference-клиента и проверить доставку на реальном Android.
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
1. Если GitHub покажет `Approve and run` / подтверждение workflow — нажать его для PR #57.
2. После успешной проверки EAS — дать отдельное согласие на облачную сборку preview APK.
3. Для настоящего push на Android — добавить FCM V1 service account в Expo/EAS (JSON-файл, не присылать его в чат).
4. Когда будет готов staging — открыть тестовую ссылку и проверить приложение на телефоне.

**Правило безопасности:** не присылай в чат токены, пароли, Firebase JSON, APNs .p8 или приватные ключи. Никогда не используй реальные данные пациентов в текущем прототипе.

## Главные ссылки

- [Рабочая ветка](https://github.com/volyyyk/chat/tree/chore/full-stack-modernization-2026-12)
- [PR #57](https://github.com/volyyyk/chat/pull/57)
- [GitHub Actions](https://github.com/volyyyk/chat/actions)
- [GitHub Actions secrets](https://github.com/volyyyk/chat/settings/secrets/actions)
- [Expo project](https://expo.dev)
- [Инструкция по push](PUSH_NOTIFICATIONS.md)
- [Чек-лист production/staging](PRODUCTION_CHECKLIST.md)

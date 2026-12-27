# Передача разработки MedChat на Windows / WSL

Обновлено: 12 декабря 2026 (дополнение 2026-12-27: Olm-v1 включён по
умолчанию в web и Android там, где обе стороны совместимы, PQ-гибрид — кнопка
в настройках, QR-перенос аккаунта и восстановление списка переписок из
серверных метаданных проверены живыми сценариями, опрос чата вынесен в
отдельный `syncRateLimiter`; сервер unit 901 passed / 9 skipped, Postgres
85 passed, web tests + build зелёные. Детали —
[OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md).)
  
Репозиторий: https://github.com/volyyyk/chat  
**Рабочая ветка:** `chore/full-stack-modernization-2026-12`  
**PR:** https://github.com/volyyyk/chat/pull/57  
**База PR:** `main`  
**Текущий зафиксированный HEAD на момент передачи:** `55b6efaa5753448c5b5cd6ea253a4a90887fafdc`

> Это передача контекста локальному AI coding agent. Начинай с проверки реального состояния репозитория и GitHub, потому что после этой даты могли появиться новые коммиты и результаты CI.

---

## 1. Важное: какую ветку использовать

Используй существующую ветку:

```text
chore/full-stack-modernization-2026-12
```

Не начинай работу с `main`, не переключай PR на другую ветку и не создавай новую ветку без технической необходимости. PR #57 уже открыт и содержит большую серию изменений.

Правила Git:
- Сначала проверь `git status`, текущую ветку, upstream, remote и последние коммиты.
- Сохрани любые локальные незакоммиченные изменения; не делай reset/clean/stash без проверки и объяснения.
- Получи свежие refs с GitHub и сравни локальный HEAD с origin.
- Работай в текущей feature-ветке. Коммить небольшими логическими порциями.
- Push только в `chore/full-stack-modernization-2026-12`.
- **Не сливай PR #57 в main и не делай push в main.** Это отдельное решение владельца проекта после полного release gate.
- Не используй force push. Если возник конфликт, сначала выясни происхождение изменений.
- Не переписывай lockfiles и все зависимости массово без отдельной причины и проверки.

## 2. Проект и его архитектура

MedChat v2 — большой прототип медицинского мессенджера/рабочего пространства.

В репозитории есть несколько разных клиентов — не путай их:
- **Основной Android-клиент:** Kotlin + Jetpack Compose. Это приоритетный Android-клиент для реального тестирования.
- **Expo / React Native:** отдельный reference/legacy клиент с EAS. Его cloud build — отдельная задача и не заменяет сборку Kotlin Android.
- **Web:** React-клиент.
- **Server:** Node.js API, PostgreSQL, Redis, Socket.IO и другие сервисы.
- **Crypto core:** Rust, UniFFI для Kotlin/Swift, N-API и WASM.
- **Desktop:** Tauri 2 scaffold/builds.

Перед изменениями прочитай:
- `README.md` и `medchat-v2/README.md` (если есть);
- `medchat-v2/docs/PROJECT_STATUS_AND_PLAN_RU.md`;
- `medchat-v2/docs/ROADMAP_NATIVE.md` (если есть);
- `medchat-v2/docs/PRODUCTION_CHECKLIST.md`;
- `medchat-v2/docs/PUSH_NOTIFICATIONS.md`;
- `medchat-v2/mobile/app.json`, `eas.json`, `package.json`;
- workflows в `.github/workflows/`.

## 3. Expo / EAS: текущие подтверждённые настройки

Expo project:
- slug: `medchat`
- owner: `vlk-team`
- EAS project ID: `906f31b6-484a-46b1-816e-de53651b106c`
- GitHub repository: `volyyyk/chat`
- Expo project verification workflow на commit `55b6efaa5753448c5b5cd6ea253a4a90887fafdc` завершился успешно.
- GitHub secret `EXPO_TOKEN` уже добавлен владельцем; в CI EAS authentication/project verification проходит. Не проси токен и не печатай его в логах.

EAS cloud builds включены в workflow:
- Android: preview APK.
- iOS: simulator build (это **не IPA**, не TestFlight и не физическая iPhone-сборка).
- Workflow использует `--wait`, собирает Rust/UniFFI артефакты и проверяет EAS upload archive.
- iOS simulator EAS build прошёл успешно:
  https://expo.dev/accounts/vlk-team/projects/medchat/builds/98ce8805-ac91-4166-abb9-47d072a13a21
- Android EAS preview APK: причина падения найдена и исправлена, сборка проходит.
  Упавшая сборка:
  https://expo.dev/accounts/vlk-team/projects/medchat/builds/8a8c4da1-69e0-4362-96f9-51669351a4b5
  GitHub run с обеими платформами:
  https://github.com/volyyyk/chat/actions/runs/48953322350
  Первая настоящая ошибка в raw Gradle log (не последняя строка `BUILD FAILED`):
  `> Task :app:minifyReleaseWithR8 FAILED` и
  `ERROR: R8: Missing class java.awt.Component (referenced from: long com.sun.jna.Native.getWindowHandle0(java.awt.Component))`.
  Причина: UniFFI-биндинги загружают `libmedchat_core.so` через JNA, а JNA ссылается на desktop-классы AWT/Swing. AGP 9 в full mode R8 считает такие ссылки ошибкой, а не warning, и `-dontwarn` от библиотеки в приложение не доезжал.
  Исправление (commit `6dbd3d4`): `modules/medcore-crypto/android/consumer-rules.pro` с `-dontwarn java.awt.**`, `-dontwarn javax.swing.**` и keep-правилами для `com.sun.jna.**` и `uniffi.medchat_core.**`; файл подключён через `consumerProguardFiles` в `defaultConfig` модуля, поэтому правила применяются в любом приложении-потребителе.
  Проверено: [run 48957975851](https://github.com/volyyyk/chat/actions/runs/48957975851) — success; Android-сборка
  https://expo.dev/accounts/vlk-team/projects/medchat/builds/6456b6b4-1142-4a5b-b6b4-38a372c8d738 — в логе `> Task :app:minifyReleaseWithR8` без ошибок и `BUILD SUCCESSFUL in 19m 29s`.
  APK скачивается со страницы сборки; установка на устройство и runtime smoke ещё не проверены.
- iOS simulator в том же run — success.

Диагностика Android EAS (уже выполнено; порядок остаётся для повторов):
1. Установить/проверить актуальный `eas-cli` локально, `eas whoami`, `eas project:info`.
2. Выполнить `eas build:view 8a8c4da1-69e0-4362-96f9-51669351a4b5 --json` (если текущая версия CLI поддерживает этот синтаксис) и проверить доступные детали.
3. Открыть EAS build page и конкретную фазу **Run gradlew**; получить полный raw log.
4. Найти первый `* What went wrong:`, первую `Execution failed for task`, `Could not resolve`, `No matching variant`, Kotlin/AGP/NDK/CMake error или конфликт версии. Не лечить только последнюю обобщённую ошибку.
5. Сверить Gradle/AGP/Kotlin/JDK/NDK/Expo SDK/React Native версии с фактическим generated Android project.
6. Воспроизвести команду в чистом Linux/WSL или CI runner; исправить минимально.
7. Запустить EAS Android build повторно и дождаться реального завершения с `--wait`. Не считать успешным только upload/queued status.
8. Проверить, что полученный APK скачивается, устанавливается на Android emulator/device и запускается.

Быстрый способ получить raw log без локального `EXPO_TOKEN`: запустить workflow `EAS build diagnostics` (`workflow_dispatch`, input `build_id`). Он вызывает `eas build:view <id> --json`, берёт оттуда `logFiles[].url`, скачивает лог и печатает первую реальную ошибку. Важно: файл по этому URL отдаётся с `Content-Encoding: br`, поэтому скачивать нужно с `curl --compressed`, иначе получишь бинарный мусор вместо текста.

Не понижать версии Gradle/AGP/Kotlin/Expo «наугад» и не удалять native modules ради зелёного CI.

## 4. Что уже проверено на последнем CI head

GitHub CI:
https://github.com/volyyyk/chat/actions/runs/48954050876

Head: `6dbd3d47` (исправление R8/JNA).

Check-runs на этом коммите (GitHub API, 12.12.2026): 30 success, 1 skipped (`Refresh all npm and Cargo dependency manifests and locks` — ручной `workflow_dispatch`), падений нет. Полный список смотри в самом коммите, а не здесь.

Что было на предыдущем head `55b6efa` (для истории):
- Server unit + integration tests — success.
- Local Docker Compose smoke — success.
- E2E smoke — success.
- Rust core — success.
- Cargo audit — success.
- N-API — success.
- WASM/Olm — success.
- PostgreSQL migration smoke — success.
- Web build — success.
- k6 smoke — success.
- Fuzz smoke — success.
- Desktop checks/installers — success.
- Android UniFFI smoke — success.
- Kotlin/Compose Android debug APK + unit tests — success; GitHub artifact:
  https://github.com/volyyyk/chat/actions/runs/48954050876/artifacts/16608411723
- Expo SDK 58 Android native module compile-only — success.
- Expo SDK 58 iOS native module compile-only — success на текущем head.
- EAS verification — success.
- EAS iOS Simulator cloud build — success.
- EAS Android preview APK cloud build — success на текущем head (было failure на `8a8c4da1`, причина и фикс — в разделе 3).

Важно: успешный Kotlin Android debug APK — это отдельный артефакт основного Compose-клиента. Он не означает, что Expo Android EAS build прошёл. Compile-only не означает, что приложение проверено на реальном устройстве.

В предыдущих CI циклах были многочисленные cancelled runs из-за повторных push/PR sync. CI настроен так, чтобы dependency refresh был ручным, а дублирующий push-trigger рабочей ветки удалён. Проверь актуальные workflow triggers и не возвращай автоматическую массовую перезапись зависимостей.

## 5. Недавние изменения, которые нужно сохранить и проверить

В текущей ветке в последних коммитах:
- Привязка Expo к правильному проекту `medchat` / `vlk-team` / Project ID выше.
- EAS build workflow для Android preview APK и iOS Simulator.
- Сборка Rust/UniFFI native artifacts для Android/iOS.
- iOS XCFramework simulator slice arm64 + x86_64 и CocoaPods path.
- Исправления EAS archive rules и staging generated artifacts.
- Socket.IO handshake теперь должен проверять не только JWT, но и активность сессии/пользователя.
- Dependency refresh переведён в ручной workflow dispatch.
- Для основного Kotlin Android добавлен debug APK build + unit tests + artifact upload.
- Серверные auth/refresh/IDOR fixtures корректировались после реальных падений CI.

Особое внимание: последние изменения auth/session/socket — зона высокого риска. Не упрощать авторизацию ради тестов. Любое изменение проверять интеграционными тестами, конкурентным refresh, logout/revoke и socket reconnect.

## 6. Обязательные технические задачи

### P0 — получить полный зелёный release gate
- Проверить актуальный HEAD и все GitHub Actions runs; не полагаться на статус, записанный в этом файле.
- Дождаться iOS native compile job.
- ~~Исправить реальную причину Android EAS Gradle failure и получить успешный EAS Android APK.~~ Сделано: R8 missing class `java.awt.Component` из JNA, фикс `6dbd3d4`, сборка `6456b6b4`. Осталось скачать APK и прогнать его на устройстве/эмуляторе.
- Перепроверить EAS iOS Simulator build на текущем HEAD — success в run 48957975851.
- Убедиться, что основной Kotlin/Compose debug APK собирается на текущем HEAD.
- Запустить полный server, web, Rust, UniFFI, Android/iOS smoke и audit.
- Проверить workflow YAML, артефакты, отсутствие утечки секретов в EAS archive.
- Сохранить build artifacts и ссылки на конкретные runs.

### P0 — безопасность и корректность
- Провести повторный аудит auth: access JWT, refresh rotation/hash, session revocation, password reset/change, role change, disabled users, doctor verification revocation.
- Проверить Socket.IO auth и повторную проверку доступа после reconnect.
- Проверить IDOR для пациентов/врачей/клиник, доступ к сообщениям, файлам, записям и транзакциям.
- Проверить rate limits, CORS, CSP, trusted proxy, cookie flags, CSRF assumptions и секреты.
- Проверить отсутствие plaintext fallback для E2E encryption.
- Не заявлять, что продукт «невозможно взломать»; фиксировать реальные гарантии и остаточные риски.

### P1 — мобильная готовность
- Проверить Android Compose APK на эмуляторе и физическом устройстве.
- Проверить Expo Android APK отдельно после успешной EAS сборки.
- Проверить старт/регистрацию/авторизацию/чаты/файлы/QR/уведомления/permissions/deep links.
- Проверить поведение при потере сети, повторном подключении и обновлении приложения.
- Проверить iOS simulator app; физический iPhone/TestFlight потребует Apple signing credentials и отдельного IPA workflow.
- Проверить push отдельно для Expo и основного Kotlin клиента. Наличие Expo push service не означает, что FCM V1 настроен.

### P1 — инфраструктура и эксплуатация
- Подготовить staging на Docker Compose: API, PostgreSQL, Redis, object storage (если требуется), web.
- Настроить TLS, reverse proxy, secrets, migrations, readiness/liveness, backups, restore test, monitoring/logging.
- Использовать только synthetic test data; не загружать медицинские данные реальных людей.
- Не подключать production SMS/email/FCM/APNs без согласования стоимости и доступа.

### P2 — зависимости и качество
- Проверить открытые Dependabot PR #59 (Rust crypto/UniFFI) и #60 (Axios/Node types). Не вливать автоматически.
- Проверить Cargo/npm advisories на актуальном lockfile.
- Устранить lint warnings только после просмотра контекста; не удалять фильтры, поля API и код «для нулевых warning» без проверки.
- Обновить документацию после реальных результатов.

## 7. Оборудование и локальная среда владельца

Владелец продолжит работу на стационарном Windows ПК. Установлены/имеются:
- Windows.
- WSL.
- Docker.
- Android Studio.
- На рабочем столе Windows файл `Мост ML AI code.bat`. Владелец запустит его, чтобы связать локальную AI coding environment с проектом/средой.

Не предполагай заранее, что именно делает BAT-файл. До использования:
- попроси локального владельца открыть/проверить содержимое скрипта;
- проверь, какие процессы/порты/права/переменные он запускает;
- не отключай Defender/UAC/firewall и не запускай неизвестные команды с правами администратора;
- не передавай секреты в prompt, shell history, логи или репозиторий.
После запуска проверь, какие инструменты реально доступны, и действуй в рамках предоставленных разрешений.

Предпочтительная среда:
- Git/Node/npm/EAS в WSL/Linux для согласованности с CI.
- Docker Desktop с WSL2 backend для контейнеров.
- Android Studio/Android Emulator на Windows host; при необходимости подключить ADB из WSL.
- Для Android native builds сверить JDK/SDK/NDK с Gradle/Expo requirements. Не ставить случайные версии поверх уже установленных.
- iOS native compilation локально на Windows не поддерживается; использовать GitHub Actions macOS runner/EAS cloud build.

## 8. Безопасные правила работы автономного агента

Разрешено без дополнительного подтверждения:
- читать/анализировать репозиторий, тесты, workflow, логи;
- редактировать исходники, тесты, конфиги и документацию в feature-ветке;
- устанавливать проектные зависимости из lockfile;
- запускать unit/integration tests, lint, typecheck, local builds, Docker Compose smoke;
- создавать коммиты в feature-ветке и push в неё, если credentials уже настроены и diff проверен;
- запускать GitHub Actions, если это не запускает платную внешнюю сборку.

Требуется остановиться и запросить владельца:
- реальные платные EAS builds/платные облачные ресурсы, если их стоимость или лимит неизвестны;
- изменение billing/plan, покупка домена/серверов, платные SMS/email;
- удаление production данных/ресурсов, ротация ключей, смена OAuth/FCM/APNs credentials;
- публикация в App Store/Google Play, production deployment, merge в main;
- force push, удаление веток, destructive database migration;
- запуск неизвестного BAT/EXE/PowerShell с повышенными правами;
- действия, требующие раскрыть секреты пользователю или агенту.

Не печатай значения секретов. Для диагностики используй masked output. Не проси присылать в чат токены, пароли, Firebase JSON, APNs .p8 или signing keys.

## 9. Рабочий процесс: не ждать CI без дела

Работай итерациями:
1. Сформулируй проверяемую гипотезу и найди конкретную первопричину.
2. Исправь один связанный блок.
3. Запусти быстрые локальные тесты.
4. Сделай логический commit и push в feature branch.
5. Запусти CI/EAS только для соответствующих изменённых частей, если workflow поддерживает.
6. Пока CI выполняется, анализируй следующий независимый пункт, читай логи/готовь следующий патч, но не создавай конфликтующие изменения в одних файлах.
7. Получи итог каждого запуска; если упал — разберись с первой реальной ошибкой, исправь и повтори.
8. Веди таблицу: проблема → первопричина → изменение → тест → run URL → итог.
9. После последнего изменения снова запусти полный CI на конечном SHA. Нельзя объявлять зелёным CI на предыдущем commit.
10. В конце проверь diff относительно main, branch protection/status checks и содержимое PR. Не сливай PR.

Не пытайся «сделать всё зелёным» отключением тестов, понижением coverage, игнорированием audit, скрытием ошибок, skip jobs или широкими исключениями.

---

## 10. Готовый стартовый prompt для локального AI coding agent

Скопируй весь текст ниже в AI coding agent после запуска `Мост ML AI code.bat` и подключения к рабочему каталогу репозитория.

---

Ты — автономный senior/staff software engineer, release engineer и security-minded reviewer проекта MedChat. Твоя задача — продолжить существующую разработку в уже открытой feature-ветке, довести её до достоверно зелёного CI и успешных Android/iOS тестовых сборок, устранить первопричину ошибки Expo Android EAS Gradle и подготовить проект к закрытому тестированию.

**Начинай не с переписывания проекта, а с проверки состояния.**

### Контекст и репозиторий
- GitHub: `https://github.com/volyyyk/chat`
- Repository: `volyyyk/chat`
- Working branch: `chore/full-stack-modernization-2026-12`
- Existing PR: `https://github.com/volyyyk/chat/pull/57`
- PR base: `main`
- Expo owner: `vlk-team`
- Expo slug: `medchat`
- EAS project ID: `906f31b6-484a-46b1-816e-de53651b106c`
- EAS Android failed build: `8a8c4da1-69e0-4362-96f9-51669351a4b5`
- EAS iOS Simulator successful build: `98ce8805-ac91-4166-abb9-47d072a13a21`
- GitHub CI run to inspect first: `48954050876`
- Expo Android failed build page:
  `https://expo.dev/accounts/vlk-team/projects/medchat/builds/8a8c4da1-69e0-4362-96f9-51669351a4b5`

### Сначала сделай
1. Проверь текущую папку, `git status`, текущую ветку, remote, upstream, локальные изменения, HEAD и состояние origin.
2. Не уничтожай никакие незакоммиченные файлы. Если обнаружены изменения владельца, сохрани их и выясни назначение.
3. Получи свежий origin и проверь, что работаешь в `chore/full-stack-modernization-2026-12`.
4. Проверь PR #57 и последние GitHub Actions runs. Информация в handoff документе могла устареть.
5. Прочитай этот handoff документ и основной статусный документ.
6. Проверь наличие Node, npm, Java, Gradle, Rust, Cargo, Docker, WSL, Android SDK/NDK, adb, eas-cli. Выведи версии и пути, но не печатай секреты.
7. Не запускай сборку, пока не проверил доступные ресурсы, дисковое пространство и конфигурацию Android SDK/NDK.

### Главная задача №1: исправить Expo Android EAS build
Android EAS build завершился ошибкой в фазе Gradle, хотя archive inspection и iOS Simulator build прошли. Получи полный подробный лог Expo/EAS именно для Android build ID выше. Найди самую первую реальную ошибку Gradle и её контекст. Не ограничивайся общей фразой `Gradle build failed with unknown error`.

Проверь:
- Expo SDK и React Native compatibility;
- generated Android project;
- Gradle wrapper;
- Android Gradle Plugin;
- Kotlin plugin;
- JDK;
- compileSdk/targetSdk/minSdk;
- NDK/CMake;
- autolinking и config plugins;
- native module `medcore-crypto`;
- generated UniFFI Kotlin bindings и Rust .so;
- package repositories и dependency resolution;
- EAS environment/profile variables;
- archive root и .easignore.

Воспроизведи падение локально/в CI с теми же версиями. Исправь причину, а не маскируй ошибку. После локального теста создай commit и push в feature branch, затем перезапусти EAS Android preview APK build и дождись статуса completed. Если облачная сборка платная или есть риск расходов сверх доступного лимита, сначала проверь тариф/квоту; не запускай неожиданные расходы.

### Главная задача №2: получить реальные проверяемые артефакты
Не путай:
- основной Android Kotlin/Compose debug APK;
- Expo Android EAS preview APK;
- Expo iOS Simulator app;
- iOS IPA для физического iPhone.

Собери/проверь:
- основной Kotlin/Compose Android debug APK + unit tests;
- Expo Android EAS preview APK;
- Expo iOS Simulator build;
- Rust/UniFFI Android и iOS native artifacts.
Проверь наличие, размер, подпись/тип и installability артефактов. Android APK установи на emulator, запусти приложение и собери logcat. Для iOS используй macOS CI/EAS; Windows не умеет локально собирать iOS.

### Главная задача №3: полный аудит и CI
Проверь весь pipeline и исправь настоящие ошибки:
- server unit/integration/E2E;
- web lint/build;
- Rust tests/clippy/audit/fuzz;
- N-API/WASM/Olm;
- UniFFI Swift/Kotlin;
- Android smoke и Compose build;
- Expo native Android/iOS compile;
- Docker image/Compose;
- PostgreSQL migrations/restore;
- k6;
- desktop build;
- secret scanning/dependency audit.

Проверь security:
- auth, refresh token rotation/hash, sessions/revocation;
- role changes, disabled users, password reset;
- Socket.IO handshake/reconnect authorization;
- IDOR на chats, files, appointments, transactions;
- E2E encryption: никаких plaintext fallbacks;
- rate limiting, CORS/CSP, cookie security, trusted proxy;
- отсутствие секретов в архиве и логах.

Не ослабляй тесты и security checks. Не убирай failing jobs, не добавляй широкие `continue-on-error`, не занижай coverage. Если warning безопасен и не блокирует release — документируй его и план исправления, а не прячь.

### Архитектурное правило
Основной Android клиент — Kotlin/Compose. Expo — отдельный reference/legacy клиент. Изменения одного не должны ломать другой. Учитывай server API contracts и web client.

### Git и автономная работа
Работай только в существующей feature branch. Делай небольшие логические коммиты. Push разрешён только в feature branch. Не используй force push. Не меняй main. Не сливай PR #57. Не удаляй пользовательские изменения.

Не останавливайся после одного падения: исправляй, запускай тесты, отправляй на CI, пока CI выполняется — исследуй следующий независимый дефект. Но не запускай бесконечные повторные сборки без изменения кода или конфигурации.

### Документация и отчёт
После каждого существенного исправления обновляй документацию. Веди файл с журналом:
- дата;
- commit SHA;
- найденная первопричина;
- файлы;
- изменения;
- локальные тесты;
- GitHub Actions/EAS run URLs;
- результат;
- остаточные риски.

Финальный критерий:
- последний commit feature branch имеет полный зелёный CI;
- Expo Android EAS APK build completed success;
- Expo iOS Simulator build completed success;
- Kotlin/Compose Android debug APK build + unit tests success;
- Android APK устанавливается и запускается на эмуляторе;
- нет неизвестных blocker ошибок;
- PR #57 содержит актуальное описание и список оставшихся ограничений.

Если физический тест, Apple signing, FCM credentials, внешние сервисы или платная инфраструктура требуют владельца — зафиксируй это как явный внешний блокер, не имитируй прохождение.

**Запрещено:** merge в main, production deployment, публикация в stores, force push, удаление данных, раскрытие секретов, отключение защитных проверок, использование реальных медицинских данных.

Начни с диагностики и плана на основе фактического состояния, затем сразу выполняй безопасные задачи без ожидания моего одобрения на каждый обычный коммит/тест.

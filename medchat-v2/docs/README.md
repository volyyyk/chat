# Документация MedChat v2

Начните с [фактического статуса проекта и плана действий](PROJECT_STATUS_AND_PLAN_RU.md). Это главный документ для владельца проекта: что уже проверено, что ещё не готово и какие действия потребуются от вас.

- [NEXT_STEPS_PLAN_RU.md](NEXT_STEPS_PLAN_RU.md) — **план ближайших работ на 2026-12-29**: что делать дальше, что обновить и что доделать (dependabot-PR, версии, E2EE-проверки, документация).
- [ROADMAP.md](ROADMAP.md) — единая дорожная карта: где проект сейчас, ближайшие этапы и блокеры.

## Продуктовая спецификация

- [../DESIGN.md](../DESIGN.md) — дизайн-система Loomed «Тихая клиника»: философия, три рассмотренных направления, токены, типографика, правила нити, компоненты, движение, доступность и чек-лист перед мержем. По нему продолжается любой визуальный ремонт web и mobile.

- [notes/LOOMED_PRODUCT_VISION_AND_REQUIREMENTS_RU.md](notes/LOOMED_PRODUCT_VISION_AND_REQUIREMENTS_RU.md) — зафиксированная концепция Loomed и требования владельца: временное хранение, файлы и карточка пациента, несколько устройств, удаление, UX/анимации, статусы требований (APPROVED / PROPOSED / TECHNICAL DECISION REQUIRED / LEGAL REVIEW REQUIRED). Источник продуктовых решений; реализация — только по отдельным заданиям.
- [notes/LOOMED_CLOSED_BETA_IMPLEMENTATION_STATUS_RU.md](notes/LOOMED_CLOSED_BETA_IMPLEMENTATION_STATUS_RU.md) — что из этой спецификации реально есть в коде (закрытая бета влита в `main` через PR #111): файлы с долговременным хранением у получателя, подписанное удаление «у обоих», статусы сообщений, список устройств, QR-сопряжение, прямой перенос между устройствами. Сводная матрица по всем требованиям и текущим ограничениям — в [LOOMED_COMPLETION_MATRIX.md](LOOMED_COMPLETION_MATRIX.md).

## Запуск и эксплуатация

- [LAUNCH_AND_DEVICES.md](LAUNCH_AND_DEVICES.md) — запуск «одной кнопкой»: где взять launcher в GitHub, как запустить на Windows/macOS/Linux, подключить Android/iPhone/ПК в одной Wi‑Fi и через бесплатный HTTPS-туннель или VPS.
- [GETTING_STARTED.md](GETTING_STARTED.md) — локальный запуск и тестовые сценарии.
- [FIRST_TEST_RUN.md](FIRST_TEST_RUN.md) — первый ручной прогон клиентов.
- [DEPLOY.md](DEPLOY.md) — production-подобный Docker-контур: состав, переменные, порядок запуска, откаты и регуляторные шаги; перед командами сверяйтесь с ним.
- [PRODUCTION_CHECKLIST.md](PRODUCTION_CHECKLIST.md) — обязательные секреты, TLS, БД, безопасность и эксплуатационные проверки.
- [dock/TEST_HOSTING_RU.md](dock/TEST_HOSTING_RU.md) — заметки по тестовому хостингу.

## Архитектура и безопасность

- [ARCHITECTURE.md](ARCHITECTURE.md) — компоненты и связи.
- [API.md](API.md) — HTTP API.
- [E2E_PROTOCOL.md](E2E_PROTOCOL.md) — протокол сквозного шифрования.
- [INTEGRATION_BINDINGS.md](INTEGRATION_BINDINGS.md) — Rust, UniFFI, N-API и WASM интеграции.
- [SECURITY_AUDIT.md](SECURITY_AUDIT.md) — технические проверки и остаточные риски; не является независимым аудитом или пентестом.
- [LEGAL.md](LEGAL.md), [PRIVACY_POLICY.md](PRIVACY_POLICY.md), [OFFER.md](OFFER.md) — черновики для юридической проверки, не юридические заключения.

## Клиенты и релизы

- [CLIENT_STATUS.md](CLIENT_STATUS.md) — матрица возможностей и ограничений web, Android, Expo/RN, iOS и desktop.
- [PUSH_NOTIFICATIONS.md](PUSH_NOTIFICATIONS.md) — Expo Push, EAS, FCM/APNs и тестирование уведомлений.
- [DESKTOP_RELEASE.md](DESKTOP_RELEASE.md) — desktop-подпись и выпуск.
- [ROADMAP.md](ROADMAP.md) — **единственная актуальная дорожная карта**: где проект сейчас, ближайшие этапы, блокеры и команды проверки.
- [BRANCH_PREVIEW.md](BRANCH_PREVIEW.md) — как поднять витрину рабочей ветки на отдельном порту, не трогая превью на 3000.
- [ROADMAP_NATIVE.md](ROADMAP_NATIVE.md) — **архив**: платформенная стратегия нативных клиентов.
- [ROADMAP_SIMPLE.md](ROADMAP_SIMPLE.md) — **архив**: упрощённая продуктовая дорожная карта 2026-11-30.
- [UI_REVIEW_PLAN.md](UI_REVIEW_PLAN.md) — план UX/UI проверки.

## Разработка и внутренние материалы

- [DEPENDENCY_UPDATE_CHECKLIST.md](DEPENDENCY_UPDATE_CHECKLIST.md) — безопасное обновление зависимостей.
- [FULL_STACK_MODERNIZATION_AUDIT.md](FULL_STACK_MODERNIZATION_AUDIT.md) — аудит и решения по модернизации стека.
- [readme_for_AI.md](readme_for_AI.md) — техническая карта для разработчиков и автоматизированных помощников.
- [ECONOMICS.md](ECONOMICS.md) — тестовая экономика.
- [OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md) — интеграция Olm и её ограничения.

## Важное правило

Документы описывают разные уровни и даты проверки. Если сведения расходятся, приоритет такой:

1. Текущий результат GitHub Actions для конкретного commit.
2. [PROJECT_STATUS_AND_PLAN_RU.md](PROJECT_STATUS_AND_PLAN_RU.md).
3. Профильный документ соответствующей подсистемы.
4. Старые заметки и журналы CI — только как история, не как подтверждение текущей готовности.

Успешная компиляция или CI не доказывают работу приложения на физическом устройстве. До независимого security/legal review используйте только синтетические данные.

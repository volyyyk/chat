<div align="center">

<img src="medchat-v2/mobile/assets/icon.png" alt="Loomed" width="96" height="96" />

# Loomed

**Защищённый мессенджер и рабочее пространство для клиники, врача и пациента**

Сквозное шифрование · чаты и файлы · записи и e-рецепты · клинические инструменты

[![CI](https://github.com/volyyyk/chat/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/volyyyk/chat/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/volyyyk/chat?label=release&color=2f6f5e)](https://github.com/volyyyk/chat/releases)
[![Node](https://img.shields.io/badge/Node-26-3c873a)](https://nodejs.org/)
[![Web](https://img.shields.io/badge/Web-React%2019%20%2B%20Vite%208-149eca)](medchat-v2/web)
[![Android](https://img.shields.io/badge/Android-Kotlin%20%2B%20Compose-3ddc84)](medchat-v2/android)
[![Rust](https://img.shields.io/badge/Core-Rust%20%2B%20UniFFI%20%2B%20N--API-dea584)](medchat-v2/core)
[![Desktop](https://img.shields.io/badge/Desktop-Tauri%202-24c8db)](medchat-v2/desktop)

[Возможности](#-возможности) · [Клиенты](#-клиенты) · [Архитектура](#-архитектура) · [Быстрый старт](#-быстрый-старт) · [Документация](#-документация) · [Дорожная карта](#-дорожная-карта)

</div>

> [!IMPORTANT]
> **Статус: закрытая бета на синтетических данных.** Проект нельзя использовать для диагностики, лечения или хранения реальных медицинских данных: независимый криптографический аудит, пентест, production-подписи приложений и юридическая проверка ещё не пройдены. Подробно — в [SECURITY_AUDIT.md](medchat-v2/docs/SECURITY_AUDIT.md) и [PROJECT_STATUS_AND_PLAN_RU.md](medchat-v2/docs/PROJECT_STATUS_AND_PLAN_RU.md). Последний опубликованный релиз — [`v2.1.1`](https://github.com/volyyyk/chat/releases/tag/v2.1.1); в файлах проекта версия `2.2.0`, следующий релиз выходит как `v2.2.0` (`release/v2.2.0`, описание собирается автоматически с разделом «Изменения»).

## 🩺 Что такое Loomed

Loomed (прежнее рабочее название — MedChat) объединяет в одном защищённом контуре:

- **мессенджер «клиника — врач — пациент»** со сквозным шифрованием, файлами, голосовыми и видео;
- **кабинет клиники и врача**: роли и права, приглашения по QR, записи, e-рецепты, карточка пациента, проверка документов;
- **клинические инструменты**: ИИ-выжимка чата, расшифровка голоса, черновик рецепта, удалённый мониторинг показателей (RPM), приёмная/зал ожидания, страховые случаи;
- **интеграции**: FHIR, партнёрский API с ключами, платёжные адаптеры, метрики и вебхуки;
- **нативные и веб-клиенты** на общем Rust-ядре криптографии.

Сервер хранит только шифротекст сообщений и метаданные. Вся криптография выполняется на устройствах пользователей в протоколе `olm-v1` (Olm/Double Ratchet) с постквантовым гибридом `ML-KEM-768` и фолбэком `x25519-box`.

## 📊 Готовность продукта

Оценки ниже — сводка матрицы [LOOMED_COMPLETION_MATRIX.md](medchat-v2/docs/LOOMED_COMPLETION_MATRIX.md) (39 сценариев: 74 статуса `DONE`, 59 `NOT VERIFIED`, 1 `PARTIAL`, 2 `NOT IMPLEMENTED`, 2 `BLOCKED`), а не маркетинговые обещания.

| Этап | Оценка | Что значит |
|---|---|---|
| 🧩 Код написан | **~90%** | Сервер, веб, Android, Expo, iOS/Desktop-каркасы и Rust-ядро существуют; ИИ, звонки, платежи, страховки, RPM, FHIR, MLS relay и PQ-конверт реализованы |
| 🟢 Альфа | **~75%** | Основные потоки проходят автотесты (901 серверный тест, 65 веб-тестов криптографии, 56 PQ-тестов, 17 новых API-тестов) |
| 🧪 Бета | **~50%** | Нет push Kotlin-клиента (FCM/APNs), подписанных сборок и staging с HTTPS; E2EE на физических устройствах не проверен |
| 🚀 Релиз (GA) | **~35%** | Нужны аудит криптографии, release-подпись Android/iOS/desktop, SFU/MLS-группы по умолчанию, ручные проверки на физических устройствах |

### 🤖 ИИ в Loomed

- **Сервер:** `/api/ai/models` (доступность локальной модели), `/api/ai/chat-summary` (выжимка чата), `/api/ai/transcribe` (Whisper), `/api/ai/prescription-draft` (черновик рецепта/МКБ для врача, всегда с `requiresDoctorConfirmation`). Доступ ограничен ролью и согласием пациента.
- **Веб и Expo-клиент:** полноценные экраны «ИИ-инструменты» и клиенты `aiClient`.
- **Desktop:** панель «ИИ (сервер /api/ai)» в боковой колонке — выжимка чата по согласию и черновик рецепта для врача.
- **Нативный Android:** `ApiService.aiModels/aiChatSummary/aiPrescriptionDraft` и экран «ИИ-помощник» в настройках (согласие обязательно, черновик рецепта — только врач). Компиляция проверяется в CI, на устройстве не проверялось.

### 📄 Лицензия

Проект распространяется по лицензии **MIT** — см. [LICENSE](medchat-v2/LICENSE) (и [medchat/LICENSE](medchat/LICENSE) для первой версии).

## ✨ Возможности

### 🔐 Безопасность и сквозное шифрование

| Возможность | Состояние |
|---|---|
| `olm-v1` (Olm/Double Ratchet) по умолчанию там, где совместимы обе стороны | Web + Android, живой тест на эмуляторе |
| Постквантовый режим — гибрид `ML-KEM-768` в конверте `v3` | Кнопка в настройках, включён по умолчанию |
| Фолбэк `x25519-box` при несовместимости сторон | Fail-closed: без активного ключа отправка блокируется |
| QR-сопряжение устройств и QR-перенос аккаунта | Web + Android + сервер |
| Восстановление списка переписок из серверных метаданных | Есть; старые сообщения без локального ключа расшифровать нельзя по построению |
| Защита от downgrade конвертов, валидация публичных ключей, права на создание чата | Сервер |
| RBAC (`system_admin` / `clinic_admin` / `doctor` / `patient`), ownership-проверки, IDOR-тесты | Сервер |
| bcrypt-12, JWT HS256 с пиннингом алгоритма, ротация и отзыв refresh-токенов, rate-limit (Redis + fallback) | Сервер |

### 💬 Коммуникации

- Личные чаты врача и пациента, real-time через Socket.IO, статусы доставки и прочтения.
- Вложения в MinIO (файлы, изображения, голосовые сообщения), временное хранение с TTL по умолчанию 3 суток.
- Шифрованные резервные копии чатов, перенос и удаление данных.
- Push-уведомления: адаптер Expo, обработка недействительных токенов.

### 🏥 Клиника и телемедицина

- Запись на приём, расписание, проверка документов врача, приглашения клиники по QR.
- Электронные рецепты и тестовый баланс пациента (бесплатное окно 30 дней, комиссия платформы 80/20).
- **ИИ-инструменты**: выжимка чата, расшифровка голоса, черновик рецепта с оценкой качества и локальным фолбэком.
- **RPM-показатели** (vitals), **приёмная/зал ожидания**, **страховые случаи** (insurance claims).
- **FHIR**, **партнёрский API** с управляемыми API-ключами, **платёжные адаптеры**, серверные метрики.
- Чувствительные данные защищены мягким удалением (`deleted_at`), миграции `0022–0027`.

## 📱 Клиенты

| Клиент | Стек | Назначение |
|---|---|---|
| [`medchat-v2/web`](medchat-v2/web) | React 19, Vite 8, PWA | Основное рабочее место врача и клиники + гостевой вход пациента |
| [`medchat-v2/android`](medchat-v2/android) | Kotlin, Jetpack Compose | Основной нативный Android-клиент |
| [`medchat-v2/mobile`](medchat-v2/mobile) | React Native, Expo SDK 58 | Legacy/reference-клиент, EAS-сборки |
| [`medchat-v2/ios`](medchat-v2/ios) | Swift, UniFFI | Каркас iOS-клиента, xcframework и smoke-сборка |
| [`medchat-v2/desktop`](medchat-v2/desktop) | Tauri 2, Rust | Desktop-каркас, неподписанные установщики Linux/Windows |
| [`medchat-v2/server`](medchat-v2/server) | Node.js 26, Express, PostgreSQL, Redis, MinIO | API, Socket.IO, миграции, фоновые задачи |
| [`medchat-v2/core`](medchat-v2/core) | Rust, UniFFI, napi-rs, WASM | Общее криптоядро и биндинги |

Подробная матрица готовности и ограничений — [CLIENT_STATUS.md](medchat-v2/docs/CLIENT_STATUS.md).

## 🧱 Архитектура

```mermaid
flowchart LR
  subgraph Clients["Клиенты (расшифровка только здесь)"]
    W[Web / PWA]
    A[Android Kotlin]
    M[Expo / RN]
    I[iOS Swift]
    D[Desktop Tauri]
  end

  subgraph Edge["API"]
    API[Node.js 26 · Express · Socket.IO]
    BG[Фоновые задачи · Exponential Backoff · Webhooks]
  end

  subgraph Data["Хранилище"]
    PG[(PostgreSQL 16–19)]
    R[(Redis)]
    S3[(MinIO / S3)]
  end

  W & A & M & I & D -->|E2EE-конверты · HTTPS/WSS| API
  API --> BG
  API --> PG & R & S3
  C[[Rust core: olm · x25519-box · ML-KEM-768]] -.UniFFI / N-API / WASM.-> W & A & I & D
```

- Модель доверия и протокол — [E2E_PROTOCOL.md](medchat-v2/docs/E2E_PROTOCOL.md), [OLM_INTEGRATION_STATUS.md](medchat-v2/docs/OLM_INTEGRATION_STATUS.md).
- Компоненты и API — [ARCHITECTURE.md](medchat-v2/docs/ARCHITECTURE.md), [API.md](medchat-v2/docs/API.md).

## 🚀 Быстрый старт

Нужны Node.js 26+, Docker (PostgreSQL, Redis, MinIO). Пошагово для Windows/Android/iPhone — в [FIRST_TEST_RUN.md](medchat-v2/docs/FIRST_TEST_RUN.md) и [LAUNCH_AND_DEVICES.md](medchat-v2/docs/LAUNCH_AND_DEVICES.md).

```bash
# Вариант 1 — запуск «по кнопке» (меню: clinic / doctor / patient / all):
cd medchat-v2/launcher && node launch.js

# Вариант 2 — вручную: API + веб-клиент
cd medchat-v2/server
cp .env.example .env && npm install
npm run seed:test
npm run dev            # API на :5000

cd ../web && npm install && npm run dev   # Web-клиент

# Тесты
cd medchat-v2/server && npm test          # unit + integration + security
cd medchat-v2/server && npm run test:smoke # e2e по всем ролям
```

Тестовые аккаунты (пароль у всех `Test1234!`): `admin@medchat.test` (clinic_admin), `doctor@medchat.test` (врач), `patient1@medchat.test` (200 ₽), `patient2@medchat.test` (1000 ₽).

## 🚢 Релизы и CI

- Все релизы и готовые сборки — в [GitHub Releases](https://github.com/volyyyk/chat/releases) (Linux `.deb`/`.AppImage`, Windows NSIS, статический web-бандл, iOS xcframework, `.node`-ядро, UniFFI-биндинги, `Loomed-Android-debug.apk`, `SHA256SUMS.txt`).
- Релиз запускается пушем ветки `release/vX.Y.Z`; ассеты берутся из последнего зелёного прогона `CI` на `main`.
- CI проверяет сервер, реальный PostgreSQL, web-сборку, Olm web/mobile, Rust core, cargo/npm audit, Android/Expo/iOS/desktop, k6 и fuzz smoke.
- Отдельный workflow `Security audit` запускает gitleaks (`.gitleaks.toml`), Trivy (уязвимости, секреты, Dockerfile), CodeQL и предпросмотр Alibaba [OpenCodeReview](https://github.com/alibaba/open-code-review) по `medchat-v2/server/src`.
- Зелёный CI означает проверку конкретного commit, а не готовность продукта к эксплуатации.

## 🧭 Дорожная карта

- **Единая дорожная карта:** [ROADMAP.md](medchat-v2/docs/ROADMAP.md)
- **План ближайших работ (2026-12-29):** [NEXT_STEPS_PLAN_RU.md](medchat-v2/docs/NEXT_STEPS_PLAN_RU.md)
- **Фактический статус и открытые вопросы:** [PROJECT_STATUS_AND_PLAN_RU.md](medchat-v2/docs/PROJECT_STATUS_AND_PLAN_RU.md)
- **Матрица завершённости закрытой беты:** [LOOMED_COMPLETION_MATRIX.md](medchat-v2/docs/LOOMED_COMPLETION_MATRIX.md)

Коротко: сейчас закрываем dependabot-обновления зависимостей и остатки ручных проверок E2EE (Android → web, iOS/Desktop), затем — тестовый staging с HTTPS и резервными копиями, push для Kotlin-клиента, подписанные сборки; дальше по roadmap — перенос устройств, группы MLS и E2EE-звонки.

## 📚 Документация

| Документ | О чём |
|---|---|
| [PROJECT_STATUS_AND_PLAN_RU.md](medchat-v2/docs/PROJECT_STATUS_AND_PLAN_RU.md) | Главный документ для владельца: проверено / не готово / следующие шаги |
| [ROADMAP.md](medchat-v2/docs/ROADMAP.md) | Единственная актуальная дорожная карта |
| [NEXT_STEPS_PLAN_RU.md](medchat-v2/docs/NEXT_STEPS_PLAN_RU.md) | План дальнейших работ, что обновить и что доделать |
| [CLIENT_STATUS.md](medchat-v2/docs/CLIENT_STATUS.md) | Матрица клиентов и их возможностей |
| [E2E_PROTOCOL.md](medchat-v2/docs/E2E_PROTOCOL.md) · [OLM_INTEGRATION_STATUS.md](medchat-v2/docs/OLM_INTEGRATION_STATUS.md) | Протокол шифрования и статус Olm-v1/PQ |
| [ARCHITECTURE.md](medchat-v2/docs/ARCHITECTURE.md) · [API.md](medchat-v2/docs/API.md) | Архитектура и HTTP API |
| [LAUNCH_AND_DEVICES.md](medchat-v2/docs/LAUNCH_AND_DEVICES.md) · [DEPLOY.md](medchat-v2/docs/DEPLOY.md) | Запуск, устройства, Docker-контур |
| [SECURITY_AUDIT.md](medchat-v2/docs/SECURITY_AUDIT.md) · [PRODUCTION_CHECKLIST.md](medchat-v2/docs/PRODUCTION_CHECKLIST.md) | Безопасность и готовность к эксплуатации |
| [LEGAL.md](medchat-v2/docs/LEGAL.md) · [PRIVACY_POLICY.md](medchat-v2/docs/PRIVACY_POLICY.md) · [OFFER.md](medchat-v2/docs/OFFER.md) | Черновики юридических документов (не заключение юриста) |
| [readme_for_AI.md](medchat-v2/docs/readme_for_AI.md) | Техническая карта контрактов и компромиссов для разработчиков и ИИ |
| [medchat-v2/README.md](medchat-v2/README.md) · [docs/README.md](medchat-v2/docs/README.md) | README подпроекта и полный индекс документации |

## ⚠️ Ограничения

- **Только синтетические данные.** Нет независимого аудита криптографии и пентеста, нет production-подписей приложений и завершённой юридической/эксплуатационной подготовки.
- **Реальные платежи, SMS, Telegram/WhatsApp/VK и почта не подключены**; платёжные адаптеры работают в тестовом контуре.
- **Android APK** собирается в CI как debug (`medchat.android`, `Loomed-Android-debug.apk` в релизе); release-подпись, iOS IPA/TestFlight и подпись desktop не настроены.
- **Публичного production-хостинга** (домен, TLS, постоянные БД, backup/restore, мониторинг) ещё нет.

## 📁 Структура репозитория

```text
.
├── README.md                  # эта страница
└── medchat-v2/
    ├── server/                # Node.js API, Socket.IO, миграции, тесты
    ├── web/                   # React 19 + Vite 8 PWA
    ├── android/               # Kotlin + Jetpack Compose
    ├── mobile/                # Expo / React Native (reference)
    ├── ios/                   # Swift + UniFFI
    ├── desktop/               # Tauri 2
    ├── core/                  # Rust crypto core + bindings
    ├── launcher/              # запуск «по кнопке»
    ├── docs/                  # вся документация
    └── DESIGN.md              # дизайн-система «Тихая клиника»
```

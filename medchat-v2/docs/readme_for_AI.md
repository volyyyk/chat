# readme_for_AI — полная карта MedChat v2 для ИИ-агентов

> **Дополнение 2026-12-27.** Olm-v1 (`olm-v1`) включён по умолчанию в web и
> Android там, где обе стороны совместимы (у всех участников активный
> olm-ключ, прочие активные ключи — на том же устройстве); иначе остаётся
> `x25519-box`. PQ-гибрид (конверт v3) — кнопка в настройках. QR-перенос
> аккаунта на новое устройство и восстановление списка переписок (с кем
> общался, последнее сообщение, дата/время) из серверных метаданных —
> рабочие. GET-опрос чатов/ключей вынесен из общего лимита в
> `syncRateLimiter` (`RATE_LIMIT_SYNC_MAX`, 3000/15 мин). Живой тест
> web↔Android на эмуляторе: web → Android `olm-v1` расшифрован, Android → web
> конверт сохранён сервером (расшифровка в браузере не проверена).
> Подробно: [OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md).

> Этот документ написан для ИИ-ассистентов, которые будут продолжать работу над проектом.
> Здесь: структура, контракты, бизнес-логика, а главное — честный разбор,
> что реализовано «по-настоящему», а где временные заплатки и осознанные компромиссы.
> Обновлён после security-аудита (коммит 1fafeb9), серии фиксов
65ec99c → 5a8eceb (user-API, печатная форма рецептов, чистка мёртвого шифрования мобилки),
серии E2E-коммитов d11762c → 596c4a3 (сквозное шифрование содержимого сообщений —
см. раздел 5, «E2E-контракт»), каркаса Rust-ядра medchat-core с джобой core-tests
в CI (3a70911 → ee76670), перевода приватных ключей в Keychain/Keystore (3ab5cf6)
и покрытия E2E тестами (02dc969 → 7cb0832: юнит-тесты валидатора конвертов +
smoke-секция E2E [12]) и наведение честности данных (815f6cb → a508fda:
маркер E2E-сообщения в smoke — metadata.e2e; честный дефолт
Message.isEncrypted=false — легаси true ложно помечал plaintext), skip-store
в Double Ratchet (6aff983 → d033eeb: расшифровка внеочередных сообщений) и фикс
критической синтаксической ошибки в Message.js, внесённой a508fda (ad575d3 —
из-за неё сервер не запускался вовсе). E2E распространено на файлы и
голосовые (42e5a1d → ed9a661: гибридное шифрование payload, ключ файла внутри
конверта, расшифровка при просмотре) и wire-формат RatchetMessage для
биндингов (a43102d). Кросс-платформенные контракт-векторы Этапа 2 (1ce9516):
канонический вектор NaCl box проверяется в Rust-ядре и tweetnacl на общей
фикстуре (см. §8, §10). Верификация fingerprint-кодов E2E (safety number)
реализована в мобильном клиенте (347bc9d + ec1a0de). napi-rs-биндинги
ядра для Node.js (754f677: конвертные примитивы; 2bb38f2: класс JsRatchetState
для Double Ratchet). Контракт-векторы AES-256-GCM (e7879a7: KAT-векторы
BoringSSL на общей фикстуре — Rust и Node crypto байт-в-байт) и стабилизация
napi-сборки в CI (30c3f5e MSRV 1.77 → a1061cd тесты Buffer без Debug →
e411a54 feature napi-bind; e411a54 — зелёный во всех трёх джобах).
Контракт-векторы bcrypt (8776f7c): KAT-векторы OpenBSD/crypt_blowfish на общей
фикстуре — Rust-ядро (bcrypt_verify) и серверный нативный bcrypt (compareSync,
cost 12 в authService) верифицируют одинаково.
Бенчмарки крипто-пути (d2db23e: criterion benches/crypto.rs; f79de00:
Node-зеркало server/bench/coreBench.js + джоба CI core-bench с публикацией
лога ci-logs/ci-bench.log для сверки DoD «≥ x10»).
Fuzz-цели cargo-fuzz (враждебный конверт open_sealed, мусорный wire RatchetMessage +
decrypt, roundtrip произвольного plaintext; джоба CI fuzz-smoke — smoke-итерации,
суточный DoD-прогон отдельно).
UniFFI-биндинги Swift/Kotlin (feature uniffi-bind: обёртки конвертов + bcrypt
+ MedRatchetState для Double Ratchet; генерация обвязки — джоба CI
uniffi-bindings).
Каркас desktop-клиента этапа 5 (Tauri 2, medchat-v2/desktop: крипто-ядро напрямую
path-депом Rust→Rust без FFI, tauri-команды-пробы конверта и Double Ratchet,
джоба CI desktop-check).

---


> **Актуальная сверенная матрица клиентов на 2026-11-30:** см. [CLIENT_STATUS.md](CLIENT_STATUS.md). Ниже сохранена техническая история; отдельные исторические пункты могут описывать уже исправленные состояния. Для текущего E2E-поведения нормативен [E2E_PROTOCOL.md](E2E_PROTOCOL.md): новые отправки fail-closed, plaintext-fallback отключён.

## 1. Что это за проект

MedChat v2 — телемедицинская платформа «клиника — врачи — пациенты»:

- **Чаты** пациент ↔ врач: текст, голосовые (Expo Audio, m4a), файлы; Socket.IO real-time.
- **E2E-шифрование содержимого сообщений, файлов и голосовых** (X25519 + NaCl box;
  файлы — гибридно: payload шифруется случайным ключом secretbox, ключ файла едет
  в том же конверте; шифрование на устройстве, сервер хранит только шифротекст —
  раздел 5).
- **Платные сообщения**: первое сообщение в чате бесплатно; 30 дней после completed-приёма
  бесплатно; далее 50 ₽ за сообщение. Плюс **бесплатное окно нового чата**:
  NEW_CHAT_FREE_HOURS (env, дефолт 24 ч от chat.createdAt, 0 = выключить),
  reason new_chat_window в resolveMessageFree (после first_message, до
  завершённого приёма); getPricing отдаёт newChatFreeHours. Оплата с **тестового баланса** — реальных платёжных
  шлюзов НЕТ, и это осознанное требование владельца (см. п. 8).
- **Делёж дохода**: врачу 80 %, клинике 20 % (`clinic.doctorSharePercent`, override на клинике).
- **Записи на приём** (подтверждение врачом, отмена, статусы), **электронные рецепты**
  (создаёт врач, «подписывает» POST /:id/sign), **файлы** (MinIO, MIME-лист).
- **Роли**: `system_admin`, `clinic_admin`, `doctor`, `patient`.

## 2. Стек

| Часть | Технологии |
|---|---|
| server | Node 26 LTS + npm 12, Express, Sequelize + PostgreSQL 19, Redis 8.12, Socket.IO, MinIO, Joi, Jest + supertest |
| mobile | React Native 0.88 / Expo SDK 58, tweetnacl (X25519 + box для E2E), expo-secure-store (Keychain/Keystore) |
| web | React (рабочее место врача + гостевой вход); E2E x25519-box через tweetnacl (services/e2eCrypto.js), fail-closed без plaintext-fallback; Double Ratchet в чатах 1-на-1 (JS-порт ядра, wire сверен с Rust-ядром скриптом scripts/ratchet-core-compat.cjs); приватный ключ и состояние ratchet-сессий зашифрованы в IndexedDB через Web Crypto AES-GCM (wrapping key также в IndexedDB — браузерный компромисс, не эквивалент Keychain/Keystore); длинные чаты: курсор-пагинация и окно рендера 300 |
| desktop | Tauri 2.13.0 (Rust + системный webview; MSRV 1.92): рабочий клиент (этапы 5–7: подключение/логин/чаты/сообщения REST, E2E-конверты, Double Ratchet поверх конверта); ядро medchat-core напрямую path-депом (Rust→Rust, без FFI); secure storage keyring (system Credential Manager / libsecret); длинные чаты: окно рендера 300 + подгрузка старших страниц (курсор before) + батч-расшифровка окна конвертов ядром (e2e_open_batch) |
| ios/android | Нативные поверхности: SwiftUI/UniFFI в ios/ (CI smoke/type-check, физическое устройство не подтверждено); Kotlin/Jetpack Compose в android/ (API 37.0, runtime ACCESS_LOCAL_NETWORK permission, JDK 25, Kotlin 2.4.21, AGP 9.3.1, Gradle 9.7.1, NDK r30; android-smoke + compile/unit tests, APK packaging отключён; пользовательский тест на устройстве всё ещё нужен) |
| core | Rust-ядро medchat-core (этап 2 ROADMAP_NATIVE): X25519 + NaCl box (SalsaBox, crypto_box 0.9), совместимо с мобильным клиентом; Double Ratchet: x25519-dalek 3 + HMAC-SHA256 + AES-256-GCM 0.11; napi-rs-биндинги для Node (754f677 → 2bb38f2, feature napi-bind e411a54); bcrypt_verify — проверка паролей против серверных bcrypt-хэшей, паритет с authService cost 12 (крейт bcrypt 0.15, 8776f7c); бенчмарки criterion (d2db23e, benches/crypto.rs); uniffi-биндинги Swift/Kotlin (feature uniffi-bind); serde/postcard-сериализация RatchetState (feature serde) + биндинги save/restore наружу (napi/UniFFI; персистентность сессий для клиентов) |
| infra | docker-compose (PostgreSQL 19, Redis 8.12, MinIO; nginx 1.29), GitHub Actions (ci.yml — 15 джоб; release.yml — GitHub Releases с ассетами всех платформ); deploy/ — прод-контур: docker-compose.prod.yml (postgres, redis, minio, server, nginx), nginx/medchat.conf, backup.sh, .env.prod.example, DEPLOY.md |

## 3. Структура проекта

```
medchat-v2/
├── server/src/
│   ├── config/        — database.js, redis.js, minio.js
│   ├── controllers/   — 17: auth, user, chat, message, file, payment, transaction,
│   │                    appointment, eprescription, clinic, doctor, patient,
│   │                    notification, backup, webhook, admin, specialty, keys
│   ├── middleware/    — auth (JWT+RBAC, БЕЗ privateKey), validation (Joi),
│   │                    upload (multer, uploadMiddleware(field)), errorHandler (AppError),
│   │                    rateLimit, sanitize, audit
│   ├── models/        — 35 моделей Sequelize (User, Doctor, Patient, Clinic, Chat,
│   │                    Message (+композитный индекс chat_id,created_at), File,
│   │                    Transaction, Balance, BalanceReserve, Appointment, EPrescription,
│   │                    ChatParticipant, RefreshToken, UserKey (реестр публичных
│   │                    ключей E2E), ...)
│   ├── routes/        — 18 файлов (auth, chats, messages, files, payments,
│   │                    transactions, appointments, eprescriptions, users, clinics,
│   │                    keys, ...)
│   ├── seeds/         — testData.js (npm run seed:test): аккаунты, балансы, приёмы
│   ├── services/      — authService, paymentService, balanceService, cryptoService,
│   │                    notificationService, backupService
│   ├── utils/         — logger (winston), chatAccess (canAccessChat),
│   │                    e2eEnvelope (validateE2EEnvelope + лимиты конверта)
│   ├── validators/    — 16 Joi-схем (auth, chat, message, file, payment, transaction,
│   │                    user (updateUserSchema/changePasswordSchema/updateProfileSchema/
│   │                    updatePreferencesSchema/searchUsersSchema + legacy),
│   │                    key (registerKeySchema), ...)
│   └── index.js       — Express bootstrap + Socket.IO (joinChat/typing/newMessage);
│                        fail-fast при JWT_SECRET < 8 символов
├── server/bench/       — coreBench.js: Node-бенчмарки крипто-пути
│   │                    (tweetnacl box, AES-256-GCM, bcrypt; зеркало
│   │                    benches/crypto.rs ядра, f79de00)
├── server/tests/
│   ├── cryptoService.test.js, errorHandler.test.js, paymentService.test.js,
│   │                    e2eEnvelope.test.js (валидация E2E-конвертов, 02dc969),
│   │                    coreInterop.test.js (контрактный вектор NaCl box на
│   │                    общей фикстуре core/tests, 1ce9516), coreAesGcm.test.js
│   │                    (контрактные векторы AES-256-GCM на фикстуре core/tests, e7879a7),
│   │                    bcryptInterop.test.js (контрактные векторы bcrypt на
│   │                    фикстуре core/tests, 8776f7c)
│   ├── integration/auth.test.js
│   └── security/      — jwtSecurity, registerSecurity, paymentsSecurity, transactionsIdor
├── mobile/src/
│   ├── config/config.js        — API_URL http://localhost:5000 (БЕЗ /api/v1)
│   ├── context/ (3)            — AuthContext (pass-through), ThemeContext,
│ │                            NotificationContext (ChatContext УДАЛЁН, см. п. 8.5)
│   ├── hooks/ (4)              — useChat (server-first чат + интеграция E2E), useAuth, ...
│   ├── screens/ (19)           — Login, Register, ChatList, Chat, Payment,
│ │                            Appointments, EPrescriptions, Profile, ...
│   ├── services/ (9)           — authService, chatService (socket+REST), api, file,
│ │                            payment, database (экспортирует database + initDatabase),
│ │                            notification, backup, e2eCryptoService (X25519 E2E:
│ │                            base64/UTF-8 pure JS, keypair в expo-secure-store
│ │                            (Keychain/Keystore) с fallback и миграцией, конверты,
│ │                            гибридное шифрование файлов/голосовых,
│ │                            расшифровка при просмотре)
│   ├── components/ (8)         — MessageBubble (🔒 на E2E-сообщениях), AudioPlayer, ...
│   ├── navigation/, styles/, utils/
├── web/src/             — pages (7), services (api, e2eCrypto), context
├── desktop/            — каркас этапа 5 (Tauri 2): src-tauri/ (Cargo.toml, build.rs,
│                        tauri.conf.json, src/main.rs — tauri-команды core_probe/
│                        ratchet_probe/ratchet_save/ratchet_load/ratchet_delete/
│                        ratchet_storage_probe (secure storage — keyring 3:
│                        Credential Manager/libsecret) поверх medchat-core
│                        path-депом features serde),
│                        ui/index.html (рабочий клиент: экран подключения с проверкой /health, логин, чаты и сообщения REST, панель диагностики ядра)
├── ios/                — каркас этапа 3 (SwiftUI): MedchatCoreSmoke.swift (runtime-smoke джобы
│                        ios-smoke), MedChatApp/ApiService/KeychainStore/CryptoService/
│                        RatchetService/AuthViews/ChatListView/ChatView (typecheck в ios-smoke),
│                        README_IOS.md
├── android/            — каркас этапа 4 (Kotlin): MedchatCoreSmoke.kt — runtime-smoke джобы
│                        android-smoke (зеркало napi-smoke.js, компилируется в CI)
├── core/                — Rust-ядро medchat-core (Cargo.toml, src/lib.rs, src/ratchet.rs):
│                          SalsaBox (X25519 + XSalsa20-Poly1305, crypto_box 0.9),
│                          generate_keypair / seal_for_recipients / open_sealed,
│                          CoreError; ratchet.rs — Double Ratchet (KDF_RK/KDF_CK
│                          HMAC-SHA256, AES-256-GCM на message keys, 6aff983;
│                          skip-store внеочередных
│                          сообщений, d033eeb; wire-формат RatchetMessage
│                          (a43102d) — 13 тестов);
│                          tests/interop_vectors.rs — контрактный вектор NaCl
│                          box на фикстуре nacl_box_vector.hex (1ce9516);
│                          tests/aes_gcm_vector.rs + aes_gcm_vector.hex —
│                          KAT-векторы AES-256-GCM из BoringSSL (e7879a7);
│                          tests/bcrypt_vector.rs + bcrypt_vector.txt —
│                          KAT-векторы bcrypt из OpenBSD/crypt_blowfish (8776f7c);
│                          node.rs — napi-rs-биндинги для Node (754f677 →
│                          2bb38f2: конвертные примитивы + JsRatchetState; feature
│                          napi-bind, e411a54); CI: cargo check --tests +
│                          cargo test --no-default-features (джоба core-tests;
│                          бенчмарки — джоба core-bench);
│                          benches/crypto.rs — criterion-бенчмарки
│                          крипто-пути (d2db23e: конверты x25519-box,
│                          Double Ratchet, bcrypt cost 5/12);
│                          napi-smoke.js — Node-интеграция napi-обёрток
│                          (джоба napi-build: сборка .node + JS-тесты);
│                          fuzz/ — fuzz-цели cargo-fuzz (враждебный конверт,
│                          мусорный wire + decrypt, roundtrip произвольного
│                          plaintext; джоба CI fuzz-smoke);
│                          uniffi_iface.rs — UniFFI-биндинги Swift/Kotlin
│                          (feature uniffi-bind, джоба CI uniffi-bindings)
├── launcher/            — launch.js, stop.js, README.md — «запуск по кнопке», ПАПКА УДАЛЯЕМАЯ
├── docs/                — API, ARCHITECTURE, DEPLOY, GETTING_STARTED, LEGAL, OFFER,
│                          PRIVACY_POLICY, SECURITY_AUDIT, ROADMAP_NATIVE,
│                          E2E_PROTOCOL (спецификация E2E-конвертов + Double Ratchet,
│                          DoD этапа 7), INTEGRATION_BINDINGS (гайд подключения
│                          биндингов ядра) + этот файл
├── docker/, docker-compose.yml
└── .github/workflows/ci.yml — 15 джоб: server-tests, e2e-smoke, web-build, core-tests,
    core-bench, napi-build, fuzz-smoke, core-audit, uniffi-bindings, ios-smoke,
    android-smoke, android-build, desktop-check, desktop-bundle, k6-load
```

## 4. Тестовые данные (`cd server && npm run seed:test`)

| Аккаунт | Роль | Пароль | Баланс |
|---|---|---|---|
| admin@medchat.test | clinic_admin | Test1234! | 0 |
| doctor@medchat.test | doctor | Test1234! | 0 |
| patient1@medchat.test | patient | Test1234! | 200 ₽ |
| patient2@medchat.test | patient | Test1234! | 1000 ₽ |

Приёмы: completed −5 дней и −40 дней от текущей даты (проверка окна бесплатных сообщений).
Smoke-тест: `npm run test:smoke` — поднимает сервер на :3990 и гоняет сценарий всех ролей.
Сид также создаёт поисковый GIN-индекс pg_trgm по messages.content (см. §5, поиск по сообщениям).

## 5. Контракт API (ключевое)

Формат ошибок везде: `{ error: 'CODE', message: '...' }` (AppError из errorHandler).

### Auth
- `POST /api/auth/register` `{email, password, role∈patient|doctor, firstName, lastName, clinicCode?}`
  → 201 `{user, accessToken, refreshToken, expiresIn}`.
  **clinic_admin/система не принимает** (security-фикс 1fafeb9).
- `POST /api/auth/login` → `{user (+patientProfile/doctorProfile), accessToken, refreshToken, expiresIn}`
- `GET /api/auth/me`, `POST /api/auth/refresh {refreshToken}`, `POST /api/auth/change-password`
- POST /api/auth/phone/request-code {phone?} (authenticate) — идентификация по 149-ФЗ ст. 10.1: одноразовый 6-значный код (VerificationToken type=phone, срок 10 минут; повторный запрос инвалидирует предыдущие, смена номера сбрасывает phoneVerified); SMS-доставка — заглушка, в тестовом режиме (NODE_ENV != production) код возвращается в ответе (devCode).
- POST /api/auth/phone/verify {code} (authenticate) — сверка кода и срока, одноразовость; успех → user.phoneVerified=true. Реальный SMS-гейт/Госуслуги — оператору перед продом (LEGAL.md §5).
- JWT: **HS256 с пиннингом алгоритма** в middleware/auth.js; access ~15m;
  refresh — randomBytes(64), хранится в БД, ротация + revoke (смена пароля/блокировка).

### Users (оживлён в 65ec99c — раньше был мёртв)
- `GET /api/users/me`, `PUT /api/users/me` (при смене email/username требует
  `currentPassword`), `PUT /api/users/me/password`, `PUT /api/users/me/profile`,
  `GET|PUT /api/users/me/preferences`, `POST /api/users/me/avatar` (multipart, multer),
  `DELETE /api/users/me/avatar`
- Админ (`system_admin|clinic_admin`): `GET /api/users`, `GET /api/users/statistics`
  (роут ДО `:id`!), `GET|PUT|DELETE /api/users/:id`, `PUT /:id/status` (enum
  active/inactive/pending/banned/deleted), `PUT /:id/role` (enum
  system_admin/clinic_admin/doctor/patient)
- Профильные инклуды — только через алиасы: `doctorProfile`, `patientProfile`, `clinic`,
  `specialtyDetails` (Doctor.belongsToMany(Specialty) через DoctorSpecialty).

### Чаты и сообщения
- `GET /api/chats`, `POST /api/chats`, `GET /api/chats/:id/messages?page&limit` (default 50,
  ответ `{data: [хронология], pagination}`; длинные чаты: курсор старших страниц —
  &before=<ISO createdAt> самого старого загруженного (id-курсоры убраны: UUID не
  хронологичен; after — симметрично; total в pagination — под выборкой курсора);
  limit капится 1..100; web-клиент держит окно рендера 300 сообщений с подгрузкой
  старших по кнопке и scroll-anchoring)
- `POST /api/chats/:id/messages` `{content, type, attachments?, paymentTransactionId?, envelope?}`
  - с `paymentTransactionId`: проверка Transaction (status=completed, type=message_payment,
    **одноразовость** — повтор → 409);
  - с `envelope`: E2E-путь (см. «E2E-контракт» ниже) — content обязан быть пуст;
  - без: `PaymentService.resolveMessageFree`; если не free — **авто-списание** с тестового
    баланса (50 ₽), при нехватке средств → 402 PAYMENT_REQUIRED.
- `GET /api/messages/search?chatId?&query&page&limit` — поиск по содержимому сообщений
  (query ≥ 2 симв, иначе 400 VALIDATION_ERROR): Op.iLike по content, ответ `{data, pagination}`;
  при chatId — canAccessChat (чужой → 403), иначе getAccessibleChatIds (только доступные чаты).
  Ускорение: GIN-индекс `messages_content_trgm_idx` (pg_trgm, gin_trgm_ops), создаётся
  seed-скриптом (raw SQL, non-fatal) — ILIKE идёт по индексу вместо seq scan.
  Честно: E2E-сообщения (content='') не ищутся — plaintext у сервера отсутствует;
  ранжирование/Tantivy — «затем» по ROADMAP §1.
- ENUM типов сообщений: `text, image, video, audio, file, system, payment, prescription,
  appointment, reminder`; attachments — массив UUID файлов (привязка через File.update).
- `GET /api/eprescriptions/:id/printable` — печатная форма HTML; специальности врача
  приходят из `doctor.specialtyDetails` (include через алиас, 65ec99c).

### Guest (QR-приглашения, вход пациента без регистрации)

- Модель `ChatInvite` (`chat_invites`): token 64 hex (crypto.randomBytes(32), unique),
  doctorId, chatId, guestUserId, expiresAt, usedAt, revokedAt. Таблица создаётся
  sequelize.sync() как остальные модели.
- `POST /api/chats/invites` (врач, chatController.createInvite): один активный инвайт
  на врача (предыдущие неиспользованные отзываются), срок 1..90 дней (дефолт 7);
  ответ: token, inviteUrl (FRONTEND_URL/connect?token=...), qrImage (data URL,
  пакет qrcode), expiresAt, doctor.
- `GET /api/guest/invites/:token` (публично, guestController.preview):
  valid/expired/alreadyUsed + врач/клиника/специальности, без ПД пациента.
- `POST /api/guest/join` (публично, guestController.join): consent обязателен (152-ФЗ);
  создаёт guest user (email guest-<16hex>@guest.medchat.local, случайный пароль,
  role patient, consentGiven) + Patient (doctorId врача) + чат (зеркало
  ChatController.create: CHAT_<ts>_<rand>, keyPair, ChatParticipant.bulkCreate);
  привязывает инвайт (guestUserId, usedAt, chatId) атомарно в транзакции с row lock.
  Invite одноразовый: любой повторный POST /api/guest/join отклоняется, чтобы
  обладатель скриншота использованного QR не мог получить JWT уже созданного гостя;
  ответ: token/refreshToken/user/patient/chat.
- Роутер `src/routes/guest.js` смонтирован в index.js публично
  (`app.use('/api/guest', guestRoutes)`, БЕЗ authenticate); спам держит глобальный
  rateLimiter, перебор невозможен (256-бит токен).
- Web: страница `src/pages/GuestConnectPage.js` на публичном маршруте /connect
  (?token=...); после join делает setToken + localStorage userData и ПОЛНУЮ
  перезагрузку на /chats/:id (AuthContext читает localStorage только при
  монтировании). У врача в ChatsPage кнопка «Пригласить пациента по QR»
  (POST /api/chats/invites) с показом QR-картинки.
- E2E: гость должен зарегистрировать публичный ключ после /api/guest/join. Пока
  ключ не зарегистрирован, отправка E2E-сообщений врачу блокируется; plaintext-fallback
  не используется.
- Merge (врач): `POST /api/chats/:id/merge` (chatController.merge): переносит Message и
  File из sourceChatId в целевой чат, суммирует счётчики (Sequelize.literal), берёт более
  свежее lastMessage*, закрывает источник (status=closed,
  metadata.mergedIntoChatId/mergedAt), уничтожает ChatParticipant источника;
  Socket.IO: chatMerged/chatUpdated. Валидатор: updateChatSchema допускает metadata.
  Web: в ChatPage у врача две компактные плашки в шапке чата: «Новый пациент»
  (PUT /api/chats/:id {metadata:{guestKind:'new'}}) и «Старый пациент» (выбор прошлого
  чата + merge, переход в общий чат). E2E-нюанс: сообщения источника остаются
  зашифрованы ключами гостевого устройства; у врача история видна, у второго пациента
  честная плашка шифрования.
- Upgrade (гость): `POST /api/guest/upgrade` (guestController.upgrade, authenticate):
  только для email @guest.medchat.local (иначе 403 NOT_GUEST); email + password ≥ 8,
  дубль email — 409 EMAIL_TAKEN; hashPassword, новые token/refreshToken/user.
  Web: SettingsPage, блок «Создать аккаунт» (setToken + localStorage userData + reload).
- Печать QR: в ChatsPage кнопка «Распечатать QR» (printInvite: window.open + печатная
  страница с qrImage/inviteUrl/сроком + w.print()) — QR можно распечатать из личного
  кабинета врача.
- Фикс: в chatController.createInvite добавлен require('crypto') (без него
  ReferenceError в runtime при создании инвайта).

- Изоляция файлов гостей (security-фикс, файл-контроллер): раньше файлы
  visibility 'shared'/'public' мог скачать ЛЮБОЙ авторизованный пользователь
  по id и увидеть в списке - утечка данных между гостями. Теперь единые
  правила (utils/chatAccess): system_admin, владелец (userId ИЛИ профиль
  doctor/patient), public, либо файл в чате с доступом canAccessChat;
  'shared' без чата = запрет. Затронуты getById/download/preview/url/
  getMetadata/update/delete/updateMetadata/list. Тест:
  tests/security/fileAccess.test.js.
- Перенос данных на другое устройство (DataTransfer, таблица data_transfers):
  одноразовый 256-бит токен (crypto.randomBytes(32), TTL 10 минут,
  consumedAt), payload TEXT - ТОЛЬКО шифротекст (base64 nonce||secretbox).
  Эндпоинты: POST /api/guest/transfer/init (authenticate, новый init гасит
  предыдущие), POST /api/guest/transfer/:token/blob (только владелец,
  лимит 200KB), POST /api/guest/transfer/consume (публично: токен сам
  секрет; возвращает {token, refreshToken, user, payload}, гасит токен и
  стирает payload; ошибки 409 TRANSFER_NOT_READY, 410 TRANSFER_USED/
  TRANSFER_EXPIRED). E2E-модель доверия: приватные ключи шифруются НА
  старом устройстве случайным 32-байт ключом (nacl.secretbox), ключ
  шифрования едет ТОЛЬКО в QR (формат medchat-transfer://t/<64hex>#k=<b64>),
  сервер расшифровать blob не может; РИСК: увидевший QR (скриншот/фото),
  пока токен жив, забирает сессию и ключи.
- Mobile (RN): transferService.js (createTransfer/receiveTransfer/
  parseTransferQr), TransferExportScreen.js (QR + предупреждение о риске),
  в AddChatScreen переключатель сценариев «Добавить чат / Перенос данных»
  (mode state, в режиме переноса QR запускает восстановление с
  Alert-подтверждением); e2eCryptoService.js: exportKeyPair/importKeyPair
  (импорт перезаписывает локальную пару - новое устройство расшифровывает
  старую историю); AuthContext.applySession (переключение профиля без
  перезапуска); SettingsScreen: пункт «Перенос на новое устройство» у
  пациента и врача. ПОПУТНЫЙ ФИКС: AppNavigator читал несуществующий
  state в AuthContext (навигация по роли была сломана) - исправлено на
  деструктуризацию контекста. Mobile в CI НЕ собирается (джоб нет) -
  проверять локально.

- Внешний вход пациента (OAuth, бесплатные провайдеры): модель UserIdentity
  (user_identities, unique (provider, provider_id), associate User);
  authService.oauthLogin: вход по привязке, привязка к аккаунту по
  верифицированному email (только VK ID отдаёт email), иначе новый пациент с
  synthetic email @oauth.medchat.local (случайный пароль - парольный вход
  невозможен, x25519-ключи, Patient addedBy='patient'); issueSession - общий
  хвост сессии (JWT + refresh + Session). Роуты (публичные):
  GET /api/auth/oauth/config (флаги по env), POST /api/auth/oauth/telegram
  (verifyTelegramAuth: HMAC-SHA256(data-check-string, SHA256(bot_token)),
  окно сутки), POST /api/auth/oauth/vk (обмен кода OAuth 2.1 + PKCE на
  id.vk.ru, профиль best-effort; телефон (VK scope phone) сохраняется в
  User.phone с phoneVerified=true, 149-ФЗ ст. 10.1). Тесты: tests/unit/oauth.test.js (подпись/
  подделка/чужой токен/устаревание). MAX и WhatsApp осознанно выключены
  (enabled:false): MAX требует верифицированное юрлицо РФ для публикации
  ботов, у WhatsApp нет официального бесплатного входа. Клиенты: web
  LoginPage (виджет Telegram + VK ID с PKCE, страница /vk-callback), кнопки
  только включённых провайдеров; десктоп без OAuth (origin Tauri не подходит
  для виджета/редиректа).
- Доступность пациента: серверный гостевой flow — POST /api/chats/invites,
  GET /api/guest/invites/:token, POST /api/guest/join. Web /connect реализует preview + consent + guest session. Android Compose предлагает
  ручную ссылку и встроенное сканирование QR; после проверки формата invite URL
  открывается в браузере, где завершаются preview + consent + guest session.
  Нативный guest join/chat пока не реализован. Expo/RN в этой ветке также переведён
  на серверный QR URL и публичные preview/join endpoints; сканер и ручная ссылка
  доступны в гостевом onboarding, а QR врача создаётся сервером. RN остаётся
  reference-клиентом и требует отдельного runtime-тестирования.

### E2E-контракт (сквозное шифрование сообщений и файлов, d11762c → ed9a661)
**Модель доверия**: сервер — реестр публичных ключей и транспорт; plaintext содержимого
E2E-сообщений серверу недоступен (хранится только шифротекст). Метаданные (участники,
время, размеры конвертов) сервер видит.

- **Ключи**: каждое устройство генерирует X25519 keypair (tweetnacl). **Приватный ключ
  никогда не покидает устройство**: хранится в аппаратно-защищённом хранилище
  (expo-secure-store: iOS Keychain / Android Keystore,
  keychainAccessible WHEN_UNLOCKED_THIS_DEVICE_ONLY) с прозрачной миграцией из
  AsyncStorage и fallback на AsyncStorage только на платформах без secure storage
  (например, expo web) — см. LEGAL.md §2. Публичный ключ регистрируется на сервере.
- **Модель UserKey** (user_keys): userId, keyId, publicKey (base64), deviceName, is_active;
  unique(user_id, key_id); models/index.js подхватывает автоматически (readdirSync).
- **API ключей** (routes/keys.js, Joi registerKeySchema, все под authenticate()):
  - `POST /api/keys` `{keyId, publicKey, deviceName?}` — upsert (регистрация/ротация);
  - `GET /api/keys` — свои ключи;
  - `DELETE /api/keys/:keyId` — деактивация (is_active=false, не удаление — история);
  - `GET /api/chats/:id/keys` — активные ключи ВСЕХ участников чата (доступ через
    canAccessChat; в ответе userId + keyId + publicKey).
- **Конверт** (envelope): `{ v:1, alg:'x25519-box', epk: <эфемерный pubkey b64>,
  nonce: <24 байта b64>, boxes: { "<userId>:<keyId>": <шифротекст b64>, [userId]: ... } }`.
  Клиент кладёт бокс на КАЖДОЕ активное устройство каждого участника (ключ
  `userId:keyId`, чтобы свои другие устройства могли прочитать), а `boxes[userId]`
  дублирует бокс самого свежего ключа — это совместимость со старыми сборками,
  которые ищут только `boxes[userId]`. При расшифровке порядок: сначала
  `userId:keyId` своего устройства, затем `boxes[userId]`.
- **Серверная валидация** (validateE2EEnvelope, utils/e2eEnvelope.js — вынесена из
  chatController в 02dc969, покрыта юнит-тестами tests/e2eEnvelope.test.js): структура конверта,
  ≤64 boxes (по боксу на устройство), ≤32 КБ/бокс, ≤256 КБ конверт, бокс отправителя обязателен, content обязан
  быть пуст. При валидном конверте: `Message.metadata.e2e = конверт`, `content=''`,
  `isEncrypted=true`, `lastMessageText=''` — **plaintext в БД отсутствует**.
  С a508fda дефолт модели Message.isEncrypted=false (легаси true был написан до E2E
  и ложно помечал plaintext-сообщения, включая сид и prescription); true ставится
  только контроллером при валидном конверте.
- **Без envelope** — сервер отклоняет новую отправку при E2E_REQUIRED=true
  (дефолт вне NODE_ENV=test). Исторические plaintext-сообщения остаются читаемыми.
- **Мобильный клиент** (services/e2eCryptoService.js + hooks/useChat.js):
  - при монтировании useChat регистрирует свой публичный ключ (идемпотентно, best-effort);
  - отправка: проверка полного состава участников и активных совместимых ключей,
    включая ключ отправителя → encryptForRecipients; при отсутствии ключа отправка
    блокируется с понятной ошибкой, plaintext не отправляется;
  - входящие: расшифровка конвертов в REST-истории и Socket.IO newMessage;
    нерасшифровываемое → «🔒 Зашифрованное сообщение»;
  - чат-лист: пустой preview + наличие lastMessageId = зашифрованное сообщение (🔒);
  - MessageBubble рисует 🔒 на каждом сообщении с metadata.e2e.
- **Web-клиент** (web/src/services/e2eCrypto.js + pages/ChatPage.js): та же
  модель E2E в браузере — keypair X25519 (tweetnacl), регистрация POST /api/keys
  (keyId web-*), конверты байт-в-байт с x25519-box клиентами, fail-closed при
  неполном покрытии ключами. Приватный ключ шифруется AES-GCM и хранится в IndexedDB;
  wrapping key также хранится в IndexedDB, поэтому это компромисс браузера, а не
  эквивалент аппаратного secure storage.
  Нативные клиенты держат ratchet-сессию сами (desktop/iOS/Android); web —
  своя JS-реализация (services/ratchetService.js + ratchetChat.js, тумблер
  per-chat, состояние сессии в IndexedDB под AES-GCM); RN — честная плашка.
  Для всех остальных payload {"t":"r1",...} и файловые mc:2 — честные плашки.
- **Файлы и голосовые внутри E2E (гибридное шифрование, 42e5a1d → ed9a661)**:
  payload шифруется на устройстве случайным 32-байтным ключом (nacl.secretbox);
  на сервер/MinIO уходит только wire = nonce(24) || ciphertext (файл payload.bin,
  application/octet-stream — исходные имя и MIME-тип серверу неизвестны).
  Ключ файла едет ВНУТРИ того же конверта x25519-box: payload бокса — JSON
  { mc: 2, t: <имя>, k: <ключ b64>, m: <MIME> } вместо текста (одно
  envelope-правило сохранено, серверных изменений НЕ требуется —
  validateE2EEnvelope не трогает содержимое боксов). Просмотр:
  e2eCryptoService.fetchAndDecryptFile скачивает wire с Bearer-заголовком
  (эндпоинт /api/files/:id/download аутентифицированный!), расшифровывает
  на устройстве и кладёт plaintext в кэш (file:// URI, кэш на сообщение);
  голосовые воспроизводятся из локального расшифрованного URI, документы
  открываются через expo-sharing; legacy-файлы из старых записей могут
  скачиваться по авторизованному маршруту. Новые файлы отправляются только
  после E2E-шифрования; без ключа загрузка блокируется (fail-closed).
- **Fingerprint чата / safety number (347bc9d + ec1a0de, этап 7)**:
  e2eCryptoService.chatFingerprint(keys) — 60 десятичных цифр (12 групп по 5)
  из SHA-512 (nacl.hash) по отсортированным тройкам (userId, keyId, publicKey)
  активных ключей чата; вычисляется на каждом устройстве из уже имеющихся
  данных (GET /api/chats/:id/keys), сервер не участвует в доверии. Иконка
  verified-user в шапке ChatScreen показывает код: участники сверяют его
  лично или по телефону — несовпадение = в реестре чужой ключ (подмена/MITM).
  Любая ротация/новое устройство/деактивация меняет код; не-E2E чаты
  без полного набора ключей fingerprint не строится; сбой загрузки
  ключей блокирует отправку и отображается как диагностическая ошибка.
- **Rust-ядро** (medchat-v2/core, крейт medchat-core): те же примитивы на crypto_box 0.9
  (SalsaBox = X25519 + XSalsa20-Poly1305) — generate_keypair / seal_for_recipients /
  open_sealed, CoreError; бинарно совместимая раскладка боксов с tweetnacl —
  подтверждена контракт-тестом на каноническом векторе NaCl box (1ce9516:
  core/tests/interop_vectors.rs + server/tests/coreInterop.test.js, общая
  фикстура nacl_box_vector.hex, обе стороны в CI). Этап 2 ROADMAP_NATIVE.
  **napi-rs-биндинги для Node** (754f677 → 2bb38f2, src/node.rs):
  generateKeypair/sealForRecipients/openSealed/keySize/nonceSize + класс
  JsRatchetState (фабрики initInitiator/initResponder, encrypt/decrypt/
  decryptWire, ratchetMessageToWire/FromWire, ratchetHeaderSize(40),
  ratchetNonceSize(12)). CoreError → napi::Error, битые длины → InvalidArg.
  Персистентность сессии — save()/restore() (feature serde): postcard-буфер
  состояния для secure storage вызывающей стороны; буфер содержит секреты.
  .node-артефакт собирает джоба CI napi-build (cargo build --release
  --no-default-features --features napi-bind,serde →
  rename cdylib → medchat-core.linux-x64-gnu.node, upload-artifact;
  прод-упаковка с метаданными платформ — napi-cli); в core-tests биндинги
  проверяются компиляцией (cargo check --tests), тесты логики ядра —
  cargo test --no-default-features (feature napi-bind, e411a54: тестовый
  бинарник не может линковать napi_*-символы — их даёт только процесс Node,
  napi-rs issue #1099; юнит-тесты самих обёрток выполняются джобой napi-build
  в настоящем Node: napi-smoke.js — JS-зеркало тех же проверок).
  UniFFI-биндинги для Swift/Kotlin реализованы (feature uniffi-bind: src/uniffi_iface.rs — обёртки конвертов, bcrypt_verify, MedRatchetState на Mutex (uniffi-методы иммутабельны), to_wire/from_wire; генерация обвязки — uniffi-bindgen 0.32.2 из git-тега v0.32.2 (library mode; uniffi-крейты отсутствуют в sparse-индексе crates.io, см. §8) в джобе CI uniffi-bindings; персистентность состояния — save()/restore() (feature serde): postcard-буфер в secure storage вызывающей стороны, Keychain/Keystore). Гайд подключения ядра к платформам (Node/UniFFI, Xcode/Gradle, персистентность save/restore) — docs/INTEGRATION_BINDINGS.md.
- **Double Ratchet** (этап 7, прототип): medchat-core/src/ratchet.rs — KDF_RK/KDF_CK на
  HMAC-SHA256 (x25519-dalek 2.0.1 для raw DH, явная feature static_secrets), каждое
  сообщение AES-256-GCM на одноразовом message key, DH-шаг при смене ratchet-ключа
  собеседника; forward secrecy + break-in recovery. Skip-store реализован (d033eeb): одноразовые
  message keys пропущенных номеров буферизуются (MAX_SKIP=2000, MAX_SKIPPED_KEYS=500,
  превышение → OutOfOrder), replay по-прежнему отклоняется — сообщения доставляются
  и расшифровываются вне порядка. Склеен во всех клиентах, кроме RN-референса (desktop/iOS/Android —
  ratchet.<chatId>.<remoteKeyId> в secure storage; web — JS-порт ядра с сессиями
  в IndexedDB; роль детерминирована keyId, тумблер per-chat + ленивая
  расшифровка входящих, honest-fallback; RN — честная плашка, сессию не держит): plaintext бокса конверта — payload {"t":"r1",
  "k":<keyId отправителя>,"w":<wire b64>}, content пуст. Полная спецификация
  протокола — docs/E2E_PROTOCOL.md (DoD этапа 7).
  Персистентность сессий: feature serde (postcard-совместимая сериализация RatchetState;
  JSON не подходит — ключи skip-store нестроковые); сериализованный blob содержит СЕКРЕТЫ
  (dh_self.secret_key, цепочки) — хранить только в secure storage устройства.
- **Админы** (clinic_admin/system_admin) **не являются участниками E2E-переписки** и
  прочитать содержимое E2E-сообщений не могут — осознанное свойство end-to-end модели.
- **Остаточные ограничения** (честно): файлы/голосовые шифруются только при
  полном покрытии ключами; если ключа нет, отправка блокируется, plaintext-fallback
  не используется; метаданные (в т.ч. размер wire-файла) видимы серверу;
  Double Ratchet интегрирован в desktop/iOS/Android и web (JS-порт ядра) —
  forward secrecy на ratchet-сессиях поверх конверта; RN — честная плашка,
  сессию не держит); спецификация протокола — docs/E2E_PROTOCOL.md (DoD этапа 7);
  AsyncStorage остаётся fallback-хранилищем приватного
  ключа только на платформах без secure storage (expo web).

### Файлы, приёмы, рецепты
- `POST /api/files/upload` — multipart поле `file`, `chatId` optional (Joi uuid)
- `GET /api/appointments/my?limit=100`; `POST /api/appointments/:id/confirm` (врач);
  отмена из статусов pending/scheduled/confirmed
- `GET /api/eprescriptions?limit=50`; `POST /api/eprescriptions {patientId,...}`;
  `POST /api/eprescriptions/:id/sign` (после подписи status=active)

### Платежи
- `POST /api/payments/process` `{type: message|file|package|deposit, chatId?, fileId?, amount?}`
  — **amount для message/file ПОЛНОСТЬЮ игнорируется сервером** (цены серверные:
  MESSAGE_PRICE_RUB=50, FILE_PRICE_RUB=100, подписки 500/5000; security-фикс 1fafeb9).
  Для deposit/package клиентская сумма допустима в рамках 1..100000 — это пополнение
  СВОЕГО тестового баланса.
- `POST /api/transactions/refund {transactionId}` — только своя транзакция или system_admin (403 иначе)
- `POST /api/transactions/balance/deposit|withdraw` — тестовый баланс (Joi 1..100000)

## 6. Socket.IO контракт (server/src/index.js)

- Клиент: `emit('joinChat', chatRef, cb)` → `cb({ok})` или `cb({error:'forbidden'})`;
  сервер сам джойнит комнаты `chat:<id>` / `chat:uuid:<id>` **с проверкой canAccessChat**.
- `typing {chatId, isTyping}` → broadcast `userTyping {userId, isTyping, chatId}` (только
  если сокет в комнате).
- Сервер эмитит: `newMessage` (полный JSON сообщения с sender/receiver/files includes;
  для E2E-сообщений — с конвертом в metadata.e2e, клиент расшифровывает локально),
  `chatUpdated`, `messageRead`.
- Мобильный `useChat.js` — **server-first**: сокет + REST-fallback, дедупликация newMessage,
  re-join на реконнект ('connect'), оптимистичная отправка (tmp-* id, замена по ответу,
  402 → человекочитаемая ошибка); E2E: расшифровка входящих, восстановление локального
  текста своих сообщений.
- Обработчика `sendMessage` на сервере НЕТ: отправка — только REST POST
  `/api/chats/:id/messages`, сокет — только чтение (newMessage/typing/messageRead).

## 7. Платёжная логика (services/paymentService.js + balanceService.js)

- Цены: `MESSAGE_PRICE()` = env MESSAGE_PRICE_RUB || 50; `FILE_PRICE()` = env FILE_PRICE_RUB || 100;
  `SUBSCRIPTION_PRICES = {monthly: 500, yearly: 5000}`.
- Бесплатно если: отправляет врач чата (`doctor_initiated`); первое сообщение в чате
  (`first_message`); completed-приём за последние FREE_MESSAGE_DAYS(30) (`within_30_days`);
  fallback — `patient.lastAppointmentDate` в окне.
- Списание: `BalanceService.charge` внутри **SQL-транзакции с SELECT ... FOR UPDATE**
  (getOrCreateBalance) → гонки двойного списания исключены, отрицательный баланс невозможен.
- Сплит: `doctorShare = round(price * (clinic.doctorSharePercent||80) / 100)`, клинике остаток.
  Начисление долей — ОТДЕЛЬНО от транзакции списания (non-fatal: доход не должен блокировать
  обмен сообщениями; при сбое начисления — console.error).
- Refund: ownership-проверка в transactionController; создаётся type='refund' + deposit обратно.

## 8. Честно о качестве: заплатки, хитрости, компромиссы

### Сделано честно (можно опираться)
- Все списания/пополнения баланса — SQL-транзакции с row locks; протухание refresh-токенов;
  bcrypt cost 12; Joi-валидация (stripUnknown) на всех роутах; ownership-проверки;
  серверный прайс; тесты мокают только БД-слой (роуты→валидация→сервисы работают по-настоящему).

### Заплатки (временные и перманентные) — ЗНАЙ О НИХ
1. **fileController**: `const file = req.file || (req.files && req.files[0])` — routes/files.js
   использует multer `upload.single('file')` (→ `req.file`), но код исторически читал
   `req.files`, из-за чего КАЖДАЯ загрузка падала 400 «No file provided». Оставлен fallback
   на оба варианта — не ломается ни с single, ни с array.
2. **checksum**: multer diskStorage даёт пустой `file.buffer` → checksum считается через
   `fs.readFileSync(file.path)` в try/catch (ошибка чексуммы не блокирует загрузку).
3. **cleanupExpired** (upload.js): использовал необъявленный `logger` → заменён на
   console.error; сам cleanup обёрнут в try/catch.
4. **Вебхуки** (webhookController.js) — ЗАГЛУШКИ: только console.log, статусы транзакций
   НЕ меняют, проверка подписи закомментирована. Реальные шлюзы отключены по требованию
   владельца (`getPaymentMethods`: yoomoney/tinkoff/card → `isAvailable: false`).
5. **E2E-шифрование**: старый «мобильный encryptionService» был мёртвым сломанным кодом
   (decryptMessage читал переменную до инициализации) — удалён целиком (5a8eceb +
   b7962cd + d11d285) вместе с ChatContext. **Вместо воскрешения старого кода E2E
   спроектировано заново** (d11762c → 596c4a3): X25519 key exchange + серверный реестр
   публичных ключей (UserKey) + конверты x25519-box (раздел 5, «E2E-контракт»).
   Приватные ключи не покидают устройство; plaintext E2E-сообщений в БД отсутствует.
   Честные остаточные ограничения: метаданные видимы серверу, browser key storage
    уступает аппаратному secure storage; новые сообщения без совместимых ключей
    не отправляются, plaintext-fallback отключён. Приватные ключи
   переведены из AsyncStorage в Keychain/Keystore (expo-secure-store, 3ab5cf6) с
   прозрачной миграцией; AsyncStorage — только fallback на платформах без secure storage.
6. **AuthContext (mobile)** — pass-through на authService; access/refresh tokens
   хранятся через expo-secure-store (Keychain/Android Keystore) с миграцией legacy
   AsyncStorage и fallback только при недоступности SecureStore. Регистрация врача
   использует registerDoctor и передаёт category в серверный Doctor profile. Проверка
   clinicCode выполняется сервером при POST /api/auth/register; старый
   verifyClinicCode stub оставлен только для обратной совместимости и экран регистрации
   его больше не вызывает.
7. **Лаунчер** НЕ поднимает контейнер server из docker-compose — сервер ставится и
   запускается npm'ом напрямую; докер используется только для postgres/redis/minio.
8. ~~authenticate кладёт `privateKey` в `req.user`~~ — **ИСПРАВЛЕНО в 65ec99c**:
   privateKey больше не прикрепляется к req.user.
9. **userController.checkEmail/checkUsername** — публичное раскрытие существования аккаунта
   (enumeration вектор). Нужен для UX регистрации, прикрыт rate-limit'ом; для прода —
   подумать (capcha/отключение).
10. ~~JWT_SECRET не валидируется при старте~~ — **ИСПРАВЛЕНО в 65ec99c**: index.js делает
    fail-fast (process.exit(1)) при отсутствии/длине секрета < 8 символов.
11. ~~updateMe позволяет менять email/username без повторной верификации~~ —
    **ИСПРАВЛЕНО в 65ec99c**: смена email/username требует `currentPassword`
    (Joi-схема + проверка в контроллере).
12. **Payout** — в тестовом режиме сразу status=completed (реальных выводов нет по требованию).
13. **Лаунчер-README** обещает «npm install при первом запуске» — ставит и server, и web,
    и mobile (expo) по необходимости; Expo-интерактив может требовать выбора аккаунта.
14. **user-API был ЦЕЛИКОМ мёртв до 65ec99c**: routes/users.js импортировал 5 Joi-схем,
    которых не существовало в validators/user.js → validate(undefined) → TypeError → 500
    на PUT /me, /me/password, /me/profile, /me/preferences и GET /api/users. Схемы
    написаны; legacy-экспорты validators/user.js сохранены. Помни: middleware/validation.js
    при schema === undefined роняет запрос — если добавляешь новую схему, проверь имя.
15. **Роуты users**: `GET /api/users/statistics` ДОЛЖЕН идти до `:id` (иначе id="statistics"
    перехватит запрос); avatar-роут обязан оборачиваться в `uploadMiddleware('avatar')`.
    Проверено и зафиксировано в 65ec99c.
16. **Мобильная локальная БД чинилась в d11d285**: database.js не экспортировал ни `database`
    (его импортировали 6 файлов!), ни `initDatabase` (его импортировал App.js). Теперь оба
    экспорта есть. Помни при добавлении новых сервисов: проверяй ИМЯ экспорта против импортов.
17. **Fake loading в App.js удалён** (d11d285): искусственная задержка 2 с «simulate loading»
    замедляла каждый старт без пользы.
18. **E2E добавлен БЕЗ Joi-схемы на POST /api/chats/:id/messages** (тело исторически без
    Joi) — конверт валидируется через чистую функцию validateE2EEnvelope (utils/e2eEnvelope.js,
    вынесена из контроллера в 02dc969, покрыта тестами): структура,
    лимиты размеров, обязательность бокса отправителя, пустой content. Если появится
    Joi-схема на этот роут — не потерять поле envelope.
19. **Rust-ядро в CI**: первая версия lib.rs писалась по устаревшим примерам (seal/open,
    crypto_box::generate_nonce) — два красных прогона (#50, #51) починены по логам
    ci-logs/ci-rust.log (f24ab36, ee76670): реальный API crypto_box 0.9 = encrypt/decrypt,
    SalsaBox::generate_nonce (AeadCore), SecretKey::to_bytes. Урок: перед использованием
    незнакомого Rust-крейта сверяйся с docs.rs его версии, а не с памятью.

### История критических багфиксов (эта серия коммитов, ноябрь 2026)
**Сервер** (ранние фиксы): req.file vs req.files (все загрузки падали 400); file.buffer пуст при
diskStorage; нет audio/m4a|mp4|aac|webm в MIME-листе (голосовые expo-audio не грузились); AuditLog с
несуществующими полями; cleanupExpired без logger; Attachments не привязывались к сообщению.
**Сервер** (2bb0a01, e2e-smoke): appointmentController getById — спред DOCTOR_INCLUDE затирал
user-include; eprescriptionController — bare-инклуды Patient×13/Appointment×9 вместо алиасов;
messageController getUnreadCount — Op.notContains на ARRAY(UUID) генерил невалидный `NOT @>`;
smoke-test теперь печатает stdout-хвост сервера при failures.
**Сервер** (65ec99c): весь user-API мёртв из-за несуществующих Joi-схем (см. п. 8.14);
bare-инклуды в userController (EagerLoadingError); роли 'admin'/'blocked' вместо
system_admin/banned; аватар без multer (всегда 400); GET /users/statistics перехватывался
/:id; privateKey в req.user; печатная форма рецептов — doctor.Specialties (несуществующее
поле) → специальность всегда N/A, заменили на specialtyDetails; композитный индекс
messages(chat_id, created_at) против filesort пагинации.
**Сервер** (d11762c → 596c4a3, E2E): модель UserKey + validators/key.js + controllers/keysController.js
+ routes/keys.js; routes/chats.js GET /:id/keys; index.js подключение /api/keys;
chatController — validateE2EEnvelope + E2E-ветка sendMessage (metadata.e2e, content='',
isEncrypted=true, lastMessageText='').
**Мобильный клиент**: /api/v1 в базовом URL; data.token vs accessToken; paymentProcess без
type; двойное списание при отправке после оплаты; локальное шифрование в useChat ломало чат
(переписан на server-first); EPrescription без patientId; register без status active;
joinChat без проверки членства; authenticate без вызова (); ChatListScreen — ReferenceError
Platform без импорта (заменили на настоящий RefreshControl); ChatScreen — аудио-ветка была
недостижима из-за item.file.
**Мобильный клиент** (d11d285 + b7962cd + 5a8eceb): { database } не экспортировался → краш
локальной БД во всех 6 экранах; initDatabase не экспортировался → TypeError на старте
+ шрифты не грузились; ChatProvider грузил историю ВСЕХ чатов N+1 и шифровал сообщения
через несуществующий privateKey; encryptionService — мёртвый сломанный код (удалён);
искусственная задержка старта 2 с (удалена).
**Мобильный клиент** (3d5bfd1 + 596c4a3, E2E): services/e2eCryptoService.js (pure JS base64/
UTF-8 — в RN нет гарантированных btoa/atob; tweetnacl уже в deps); useChat.js — регистрация
ключа при монтировании, buildE2EEnvelope с participant-проверками, шифрование при отправке,
расшифровка входящих (REST + сокет), замочек в чат-листе, локальное восстановление текста
своих сообщений (сервер его не хранит).
**Мобильный клиент** (3ab5cf6, E2E secure storage): приватные ключи из AsyncStorage →
expo-secure-store (iOS Keychain / Android Keystore, WHEN_UNLOCKED_THIS_DEVICE_ONLY),
прозрачная миграция при первом чтении, fallback на AsyncStorage только там, где secure
storage недоступен (expo web); removeLocalKeyPair чистит оба хранилища.
**Мобильный клиент** (a14ffd4, E2E UX): MessageBubble рисует 🔒 в футере сообщений
с metadata.e2e.
**Rust-ядро** (3a70911 → ee76670): крейт medchat-core (crypto_box 0.9, SalsaBox), CoreError,
джоба core-tests в CI с публикацией ci-logs/ci-rust.log; два красных прогона починены
(API-расхождения, см. п. 8.19).
**E2E-покрытие тестами** (02dc969 → 7cb0832): validateE2EEnvelope вынесена из chatController
в utils/e2eEnvelope.js (чистая функция без зависимостей) + tests/e2eEnvelope.test.js (8 кейсов:
структура, лимиты 10 боксов/32КБ/256КБ, пустые и битые боксы); smoke-секция [12] E2E (13 проверок:
регистрация и ротация ключей, 400 на невалидный publicKey, 403 на чужие ключи чата, конверт в
metadata.e2e при пустом content, 400 на plaintext рядом с конвертом и на конверт без бокса
отправителя, история без plaintext, деактивация ключа. Опечатка doctorApptsList в [8]
(ReferenceError, красный прогон #58) починена в 7cb0832.
**Честность данных E2E** (815f6cb + a508fda): прогон #59 остался красным — проверка [12]
искала E2E-сообщение по isEncrypted, а легаси-дефолт модели true делал подходящими
сид-plaintext-сообщения без конверта. Маркер заменён на metadata.e2e (единственный
честный признак конверта), легаси-дефолт Message.isEncrypted заменён на false:
plaintext-сообщения (сид, prescription из eprescriptionController.send) больше не
лгут, что зашифрованы. #61 зелёный (63/63).
**Rust-ядро: Double Ratchet** (6aff983 + fb09c846): прототип этапа 7 в src/ratchet.rs —
raw X25519 (x25519-dalek 2.0.1 с явной feature static_secrets) + KDF_RK/KDF_CK
(HMAC-SHA256) + AES-256-GCM на одноразовых message keys; 8 тестов (двусторонний
раундтрип с ratchet-шагами, replay старого сообщения → OutOfOrder, восстановление
порядка, tampering, битый заголовок). Не интегрирован в клиенты; ограничения
прототипа честно задокументированы в модуле.
**Rust-ядро: фиксы компиляции + skip-store** (7576e65 + f1faf96 + d033eeb): ratchet.rs не
компилировался — E0034 (неоднозначность KeyInit/Mac в new_from_slice → дисамбигуация
<HmacSha256 as Mac>::new_from_slice) и E0308 (byte string вместо u8-литерала в тестах),
починено 7576e65; f1faf96 добавил диагностический extra-объект в падающую проверку
smoke [12]; d033eeb — skip-store: буфер одноразовых message keys
HashMap(([u8;KEY_SIZE], u32) → [u8;32]), skip_message_keys с лимитами
MAX_SKIP=2000/MAX_SKIPPED_KEYS=500, decrypt в 3 шага (одноразовый ключ из skip-store →
DH-шаг со skip до pn → skip до n), тесты out_of_order_decoded_via_skip_store и
too_many_skipped_rejected — итог 10 тестов.
**Критический фикс: сервер не запускался** (ad575d3): a508fda внёс в models/Message.js
синтаксическую ошибку — строка 21 заканчивалась «;» вместо «,» после свойства comment
поля content → SyntaxError при загрузке модели → seed:test падал → e2e-smoke не доходила
до smoke-теста. ВАЖНЫЙ УРОК ДИАГНОСТИКИ: ci-smoke.log в репо оставался от прогона ДО
a508fda (устаревший), из-за чего «детерминированное падение проверки [12]» было
артефактом устаревшего лога. Всегда сверяй метку времени в заголовке ci-logs/*.log
с коммитом прогона, прежде чем доверять логу.
**Rust-ядро: wire-формат RatchetMessage** (a43102d): to_wire()/from_wire() для
передачи зашифрованных ratchet-сообщений между платформами (header 40 байт
dh_pub(32)+pn(4)+n(4) LE || nonce 12 || ciphertext), BadHeader на границах,
HEADER_SIZE стал pub — подготовка к napi-rs/UniFFI-биндингам; 3 новых теста
(итого 13).
**Кросс-платформенные контракт-векторы** (1ce9516): DoD Этапа 2 «тест-векторы
байт-в-байт» закрыт для примитива NaCl box — общая фикстура
core/tests/nacl_box_vector.hex (канонический вектор из дистрибуции NaCl,
public domain: ключи Alice/Bob, nonce, m 131 байт, c 147 байт) проверяется
в двух джобах: core-tests (interop_vectors.rs: SalsaBox шифрует и
расшифровывает вектор) и server-tests (coreInterop.test.js: nacl.box /
nacl.box.open на tweetnacl — библиотеке мобильного клиента). tweetnacl уже
был в dependencies сервера — новых зависимостей не потребовалось.
**Мобильный клиент: E2E файлов/голосовых** (42e5a1d → 631b324 → ed9a661):
sendFile шифрует payload на устройстве (secretbox случайным ключом; wire =
nonce || ciphertext грузится как payload.bin/octet-stream), ключ файла едет
внутри конверта сообщения (JSON { mc:2, t, k, m } — имя, ключ, исходный MIME).
Расшифровка при просмотре: fetchAndDecryptFile (Bearer обязателен — эндпоинт
/api/files/:id/download аутентифицированный) → plaintext в кэш → локальный
file:// URI для плеера/expo-sharing; кэш расшифрованных файлов на сообщение;
legacy-файлы (без ключа) качаются downloadAsync с Authorization — плеер сам
заголовок прикрепить не мог. Fallback-логика идентична тексту.
**Мобильный клиент: fingerprint чата / safety number** (347bc9d + ec1a0de):
chatFingerprint в e2eCryptoService (SHA-512 nacl.hash по отсортированным
тройкам userId|keyId|publicKey, 60 цифр группами по 5) + шапка ChatScreen
(иконка verified-user → Alert с кодом и инструкцией сверки; только для чатов
с E2E-ключами). Закрывает «верификацию fingerprint-кодов» этапа 7 в части
мобильного клиента.
**Rust-ядро: napi-rs-биндинги Node** (754f677 → 2bb38f2): src/node.rs —
тонкие обёртки (Buffer ↔ Vec<u8>, CoreError → napi::Error, длины аргументов →
InvalidArg) над generate_keypair/seal_for_recipients/open_sealed + класс
JsRatchetState (фабрики вместо constructor: две схемы инициализации;
encrypt/decrypt/decryptWire — wire a43102d) и wire-хелперы ratchetMessage
To/FromWire. Cargo.toml: crate-type cdylib+rlib, napi 2 (compat-mode, без
tokio), napi-derive 2, build.rs с napi_build::setup(). 3+3 юнит-теста
обёрток (итого 20 тестов крейта). Ограничение честно: сборка .node-артефакта
(napi-cli) в CI не настроена — core-tests проверяет компиляцию биндингов
(cargo check --tests) и тесты логики (cargo test --no-default-features).
**Контракт-векторы AES-256-GCM** (e7879a7): DoD Этапа 2 «тест-векторы
байт-в-байт» закрыт и для AEAD-пути (message keys Double Ratchet шифруются
AES-256-GCM, серверный cryptoService — тоже): три KAT-вектора из тестов
BoringSSL aes_256_gcm_tests.txt (public domain) на общей фикстуре
core/tests/aes_gcm_vector.hex (формат «key = hex», пустые значения —
«v1_pt =»; векторы: v1 — пустой pt/AAD, проверяется только tag;
v2 — 5-байтовые pt+AAD; v3 — 37-байтовый pt с 35-байтовым AAD).
Rust-сторона: aes-gcm 0.10 (core/tests/aes_gcm_vector.rs, парсер
split_once('=')) обязана воспроизвести ct||tag байт-в-байт; Node-сторона:
server/tests/coreAesGcm.test.js (crypto aes-256-gcm, authTagLength 16,
setAAD, парсер indexOf('=')) — 4+3 test.each кейсов, включая негативные
(битый tag/nonce). Обе стороны в CI: core-tests + server-tests.
**Стабилизация napi-сборки в CI** (30c3f5e → a1061cd → e411a54; серия
754f677 → bfa904f была красной, каждый фикс открывал следующий слой):
(1) 754f677: napi-build 2.6 эмитит инструкции билд-скрипта синтаксисом
cargo:: (Rust ≥ 1.77), а заявленный rust-version 1.65 заставлял cargo
отвергать билд-скрипт → MSRV поднят до 1.77 (30c3f5e) с комментарием в
Cargo.toml, чтобы не опустили обратно; (2) a1061cd: Result<Buffer,_>::
unwrap_err() не компилируется (E0277 — у napi Buffer нет Debug) →
.err().unwrap() в двух тестах node.rs; (3) e7879a7/a1061cd: cargo test
падал уже на линковке — тестовый бинарник требует napi_*-символы
(napi_create_error, napi_delete_reference, napi_reference_unref, ...),
которые в рантайме даёт только процесс Node; libnode.so в дистрибутиве
Node нет (napi-rs issue #1099), noop-рецепт из документации napi.rs не
подходит (noop не создаёт фейковый JS engine, а наши обёртки целиком на
Buffer). Решение: feature napi-bind (default) + cfg-гейт pub mod node;
CI: cargo check --tests (type-check биндингов и их тестов — ловит
E0277-класс без линковки) + cargo test --no-default-features (тесты
логики). e411a54 — зелёный во всех трёх джобах. УРОК: N-API-крейт нельзя
полноценно гонять cargo test без Node — feature-гейт планируй с самого
начала; юнит-тесты обёрток выполнимы только в Node-интеграции с .node.
**Контракт-векторы bcrypt** (8776f7c): DoD Этапа 2 закрыт и для хэшей паролей —
4 KAT-вектора из тестов OpenBSD/crypt_blowfish (Solar Designer, public domain;
cost 5, формат $2a$: U*U, U*U*, U*U*U и 72+-символьный пароль с пробелами) на
общей фикстуре core/tests/bcrypt_vector.txt (формат «ключ = значение», значение
БЕЗ тримминга — пароль v4 с внутренними пробелами). Rust-сторона: крейт bcrypt
0.15 (pure Rust, доступен и без napi-bind) + bcrypt_verify(password, hash) в
lib.rs с новым вариантом CoreError::BadHash (битый хэш — различимая ошибка, а
не Ok(false)); core/tests/bcrypt_vector.rs — все 4 вектора Ok(true), неверный
пароль Ok(false), «not-a-bcrypt-hash» → Err(BadHash). Node-сторона:
server/tests/bcryptInterop.test.js — нативный bcrypt сервера (compareSync;
authService хэширует пароли с cost 12) на той же фикстуре. 8-битные векторы
($2x$, баг 2a) осознанно исключены — реализации расходятся. УРОК: вектор по
памяти был неверен (E5YPOq... вместо E5YPO9...) — KAT-значения всегда сверять
по первоисточнику (Openwall wiki), не по памяти.
**Бенчмарки крипто-пути** (d2db23e + f79de00): DoD Этапа 2 «бенчмарк
≥ x10 к Node». Rust-сторона: benches/crypto.rs (criterion 0.5 — dev-зависимость,
target [[bench]] harness=false, в обычные прогоны ядра не входит): конверты
x25519-box (seal+open 1/3 получателя, seal; payload 30 байт), Double Ratchet
(encrypt+decrypt и полный wire-цикл), bcrypt_verify (cost 5 KAT «U*U» +
production cost 12, sample_size 10). Node-зеркало: server/bench/coreBench.js
(npm run bench:core) — tweetnacl-box мобильного клиента (эфемерная пара +
боксы по числу получателей, как seal_for_recipients), Node crypto AES-256-GCM,
нативный bcrypt compareSync; те же payload и cost, sanity-проверки (roundtrip
и KAT обязаны сходиться, иначе бенчмарк некорректен). Джоба CI core-bench
гоняет cargo bench --no-default-features и Node-референс на ОДНОМ раннере и
публикует ci-logs/ci-bench.log всегда (не только при падении): свёртка DoD
«≥ x10» читается из лога, тайминги не гейтятся автоматикой (машины
шатательны). Честно: AES-GCM в Node — нативный OpenSSL, ratchet в Node нет —
поэтому эталон сравнения — конвертный x25519-box-путь (JS tweetnacl), по нему
и ожидается ≥ x10. Первый прогон (run 42474787549, ci-logs/ci-bench.log):
Rust быстрее конвертного пути в 11.6–15.2 раза (seal+open/1: 116.8 µs
против 1.53 мс; seal+open/3: 218.4 µs против 2.53 мс; seal: 66.5 µs против
1.01 мс) — DoD «≥ x10» закрыт по эталонному пути. Double Ratchet
encrypt+decrypt: 1.92 µs (в Node реализации нет — сравнивать не с чем).
bcrypt: обе стороны нативные, Rust-крейт чуть медленнее (cost 5: 1.86 против
1.64 мс; cost 12: 233 против 206 мс) — DoD на bcrypt-путь не заявлялся.
**Fuzz-цели cargo-fuzz** (этот коммит): DoD Этапа 2 «устойчивость к мусорным
данным». Крейт fuzz/ (libfuzzer-sys 0.4, nightly, ASan): open_sealed_fuzz —
конверт из враждебных байтов (epk+nonce из входа, боксы по 64 байта):
open_sealed обязан вернуть Ok/Err, не панику; ratchet_wire_fuzz — from_wire
на произвольных байтах (Err(BadHeader) на границе) + decrypt валидного формата
отвечающей стороной (ошибки допускаются, паники нет); ratchet_roundtrip_fuzz —
сессия на настоящей X25519-паре (generate_keypair; фиктивная несогласованная
пара была причиной красных прогонов #104/#105, см. ниже), произвольный
plaintext (включая пустой) обязан вернуться байт-в-байт через to_wire/from_wire. bcrypt_verify в fuzz НЕ включена
осознанно: хэш cost 31 валиден по формату и вешает проверку на минуты (при
необходимости — отдельная цель с гейтом cost). Джоба CI fuzz-smoke: cargo
install --locked cargo-fuzz, -runs=5000 на цель (libFuzzer-флаги — после «--»),
лог ci-logs/ci-fuzz.log.
Прогоны #102 и #103 (42475946800) красные до первого запуска целей:
(1) #102 — имена шагов «fuzz: ...» содержали «: » — plain-scalar с
«двоеточие+пробел» невалиден, GitHub отверг весь workflow (Invalid workflow
file ci.yml#L401), ни одна джоба не стартовала и ci-лог не создавался вовсе —
статус видно только аннотацией на странице прогона; имена переименованы
«fuzz <target>» (6a15ca7). (2) #103 — cargo-fuzz парсит -runs=5000 как
свой аргумент (clap: unexpected argument -r): libFuzzer-флаги передаются
ПОСЛЕ «--» (cargo fuzz run <target> -- -runs=5000). УРОК: cargo-fuzz-CLI
и флаги libFuzzer-бинаря разделены «--»; «: » в name шагов GH Actions
недопустим.
Прогоны #104/#105: ratchet_roundtrip_fuzz паниковал на первом же входе
(пустой crash-файл, sha1 пустой строки) — roundtrip decrypt: Aead. Причина
в harness-е цели, НЕ в ядре: фиксированная пара
KeyPair{public_key:[0;32], secret_key:[1;32]} невалидна по построению —
public_key не соответствует secret_key (x25519([1;32]) != [0;32]):
DH-выход инициатора (DH с [0;32]) и респондента (DH с secret [1;32])
не совпадают, decrypt обязан отвечать Aead на любом входе. Фикс —
generate_keypair(), как в юнит-тестах ratchet.rs. УРОК: в X25519-паре
обе половины обязаны быть согласованы (public = x25519(secret));
фиксированные байтовые константы для ОБЕИХ половин «пары» — ошибка
по построению, а детерминированный краш на пустом входе — признак бага
в setup-е цели.
**UniFFI-биндинги Swift/Kotlin** (этот коммит): последний пункт Этапа 2
(биндинги). feature uniffi-bind (НЕ default, как napi-bind) + модуль
src/uniffi_iface.rs: MedKeyPair/MedSealedMessage/MedRatchetMessage (Record),
MedCryptoError (uniffi::Error: варианты CoreError + InvalidArgument для длин),
обёртки generate_keypair/seal_for_recipients/open_sealed/bcrypt_verify/
ratchet_message_to_wire/from_wire + константы (32/24/40/12). Отличие от
napi: uniffi-методы Object иммутабельны — MedRatchetState держит
Mutex<RatchetState> (poison обходится into_inner). Джоба CI uniffi-bindings:
cargo build --release --no-default-features --features uniffi-bind (cdylib с
setup_scaffolding!-метаданными), uniffi-bindgen 0.32.2 (library mode) генерирует
Kotlin- и Swift-обвязку в uniffi-out/ (артефакт upload-artifact), плюс
cargo test обёрток — в отличие от napi, uniffi-код линкуется в тестовый
бинарник чисто (metadata — обычный Rust). Версия 0.32.2 закреплена с обеих сторон: крейт и CLI берутся из
git-тега v0.32.2 репозитория mozilla/uniffi-rs (формат metadata меняется
между minor — CLI обязан совпадать с крейтом). Прогоны #105–#107:
установка CLI падала — «could not find uniffi-bindgen in registry
crates-io» на любую версию. Причина (диагностируемый ci-uniffi.log +
ручные пробы sparse-индекса): семейство uniffi-крейтов ОТСУТСТВУЕТ
в sparse-индексе crates.io — index.crates.io/un/iff/uniffi* отвечает
NoSuchKey (контроль: serde/crypto_box/x25519-dalek/generic-array
отдаются), при живых метаданных crates.io API (0.32.2 существует, не
yanked, линейка до 0.32.2). cargo не может разрешить зависимость из
отсутствующей индексной записи — ни --version, ни фолбэк без --locked
не спасают. Фикс: зависимость крейта и установка CLI переведены на
git-тег v0.32.2 (внутренние зависимости uniffi — uniffi-macro,
uniffi-meta — path-депы того же workspace, обращений к отсутствующим
индекс-записям не остаётся; Cargo.lock в gitignore). Прогон #108: cargo install --tag v0.32.2 uniffi-bindgen упал «could not find» уже НА git-источнике — имя пакета crates.io НЕ обязано совпадать с именем в git-workspace: CLI на теге v0.32.2 — это пакет uniffi-bindgen-cli (member examples/app/uniffi-bindgen-cli, publish=false, [[bin]] name = uniffi-bindgen); cargo install выбирает пакет по имени, бинарь может называться иначе (фикс: uniffi-bindgen-cli). УРОКИ:
(1) шаги ДО первого tee невидимы для ci-reporter — потенциально
капризный шаг обязан писать лог с самого начала (#105: причина была
недиагностируема, пока лог не стал писаться с первой команды;
заголовок прогона — для сверки метки времени, cargo --version —
контекст); (2) «крейта нет в реестре» ≠ «крейт не существует»:
crates.io API и sparse-индекс cargo расходятся — при «could not find
in registry» проверять index.crates.io/<2 буквы>/<2 буквы>/<имя>
напрямую (NoSuchKey) и держать в голове git-тег как альтернативный
источник пина версии; (3) cargo install из git ищет ПАКЕТ по имени среди workspace-мемберов: имя пакета в реестре может отсутствовать в git-workspace, а бинарь может называться не как пакет (фикс: uniffi-bindgen-cli → бинарь uniffi-bindgen). Прогон #109 (run 42479915852): установка uniffi-bindgen-cli из git прошла (159 пакетов залочено, uniffi 0.32.2 скомпилировался), но сборка cdylib упала с 8 ошибками E0277 — uniffi::Error (0.28) требует std::fmt::Display у ошибок экспортов (LowerReturn для Result: E: LowerError + Display + Debug; derive даёт LowerError, Display пишется руками) — добавлен ручной impl Display для MedCryptoError. Прогон #111 (run
42480547136): Display-фикс снял E0277 — cdylib собрался, bindgen
сгенерировал Kotlin/Swift-обвязку, 19/20 тестов зелёные; единственный
красный — ratchet_wire_roundtrip_and_replay (unwrap на Err(Aead),
uniffi_iface.rs:366): тест обёртки повторил баг #104/#105-класса —
фиктивная пара [0;32]/[1;32] несогласована по построению. Фикс —
generate_keypair() в тесте (как в harness ratchet_roundtrip_fuzz,
856b636): правило «в X25519-паре public = x25519(secret); фиктивные
константы для обеих половин — ошибка по построению» касается и тестов
обёрток, не только fuzz-целей. Честное ограничение:
компиляция сгенерированного кода в Xcode/Gradle — этапы 3/4 (на ubuntu их
нет); джоба гейтит сборку, тесты обёрток и генерацию.
**Desktop: каркас этапа 5 (Tauri 2)** (этот коммит): medchat-v2/desktop — src-tauri (tauri 2, wry = системный webview) + статическая обвязка ui/index.html (app.withGlobalTauri — invoke без npm-сборки фронтенда). Крипто-ядро подключено напрямую path-депом (Rust → Rust, без FFI: desktop — единственный клиент без биндингов napi/UniFFI; default-features = false, napi-bind не нужен). Tauri-команды-пробы: core_probe (roundtrip конверта x25519-box) и ratchet_probe (Double Ratchet: init_initiator/init_responder на согласованной паре generate_keypair — урок #104/#105/#111; encrypt → to_wire → from_wire → decrypt). Джоба CI desktop-check: apt libwebkit2gtk-4.1-dev (-sys-крейты wry/tao проверяют системные библиотеки pkg-config'ом уже на cargo check) + cargo check --all-targets. Честные ограничения: сборка установщиков (.deb/AppImage/exe, подписи, matrix windows/ubuntu) — следующий шаг этапа 5; UI — заглушка-пробы, не клиент (заменена рабочим клиентом — см. запись ниже); TLS-pinning и секреты в Credential Manager/libsecret — по мере роста каркаса.
Прогон #113 (run 42481634795) — единственная красная джоба (desktop-check): generate_context! паниковал
«failed to open icon icons/icon.png» — при отсутствии поля bundle.icon tauri-utils применяет ДЕФОЛТНЫЙ
список иконок, и кодген открывает их с диска даже при bundle.active=false (иконка идёт в default_window_icon).
Первый фикс — явный пустой массив "icon": [] (bfe1dad) — оказался НЕДОСТАТОЧНЫМ: прогоны #114–#116
красные с той же паникой — на ПУСТОМ списке tauri-codegen также подставляет дефолтные пути
(icons/icon.png, 32x32.png, ...). Рабочий фикс: build.rs генерирует валидный PNG (32x32 RGBA,
solid #0E7490; CRC32/Adler32 считаются в build.rs, zlib-поток — один stored-deflate блок)
в icons/icon.png ДО tauri_build::build() — build-скрипт крейта выполняется раньше его
proc-макросов; tauri.conf.json указывает "icon": ["icons/icon.png"] — непустой список без
дефолтного фолбэка. Генерация только при отсутствии файла: настоящие иконки установщиков
этапа 5 (бинарные, иной канал коммита) build.rs не перезапишет. УРОК: «отсутствие значения»
и «явный пустой список» для serde-default полей — НЕ одно и то же, если потребитель
применяет дефолт и к пустому значению; проверяй поведение потребителя на обоих вариантах.
**Сервер: идентификация пользователей 149-ФЗ ст. 10.1** (этот коммит): эндпоинты POST /api/auth/phone/request-code и /phone/verify (оба под authenticate): одноразовый 6-значный код (crypto.randomInt), хранится в VerificationToken (type=phone, формат hex:код, срок 10 минут), повторный запрос инвалидирует предыдущие коды (update usedAt), успешная сверка ставит user.phoneVerified=true, смена номера сбрасывает phoneVerified; Joi-схемы phoneRequestSchema/phoneVerifySchema; интеграционные тесты (успешный флоу, неверный/истёкший код, 400 без номера, 401 без токена, 400 на невалидное тело). Честно: SMS-доставка — заглушка (logger.info), реальный SMS-гейт/Госуслуги — оператору перед продом; NODE_ENV != production возвращает devCode в ответе.
**Double Ratchet: сериализация состояния (serde)** (этот коммит): feature serde
(derive на KeyPair и RatchetState) — персистентность сессий между запусками
(этап 7: клиент сохраняет состояние в secure storage). Тесты: диалог продолжается
после serialize→deserialize обеих сторон; skip-store переживает сериализацию
(внеочередное сообщение расшифровывается после «перезапуска», replay по-прежнему
отклонён); сериализованный blob содержит СЕКРЕТЫ — честно зафиксировано тестом
(только secure storage). CI: cargo test --no-default-features --features serde.
Честно: JSON не подходит — ключи skip-store HashMap(([u8;32], u32)) нестроковые;
формат персистентности — postcard-класс (бинарный).
**Установщики desktop в CI + иконки бандлера (этот коммит)**: джоба desktop-bundle
(matrix ubuntu-latest/windows-latest) собирает .deb (Ubuntu) и NSIS .exe (Windows)
через tauri CLI из npm (npx @tauri-apps/cli@2 — без глобальной установки), артефакты
upload-artifact, лог падений — ci-logs/ci-desktop-bundle.log. Иконки бандлера
генерирует build.rs: 32x32.png/128x128.png/128x128@2x.png (deb требует размеры в
ИМЕНИ файла — hicolor-паттерны) + icon.ico (NSIS; классический BMP-ICO 32bpp,
PNG-записи в ICO официально валидны только для 256x256 — не рискуем);
stored-deflate блоками по <=65535 байт (4128 у 32x32 — один блок, 65664 у 128x128 —
два, 262400 у 256x256 — пять). bundle.active=true, targets [deb, nsis]; AppImage,
подписи (Authenticode), автоапдейт — далее. Плейсхолдер — сплошной тил #0E7490;
настоящие иконки должны лечь в репо бинарным каналом: build.rs НЕ перезаписывает
существующие. Честно: сборка NSIS/.deb в CI выполняется ВПЕРВЫЕ — джоба новая,
возможны красные прогоны (компиляция tauri на windows ~20+ мин, dpkg-инструменты,
NSIS-загрузка) — чинить по ci-desktop-bundle.log.
**AppImage в CI (этот коммит)**: ubuntu-лег джобы desktop-bundle собирает .deb и AppImage одним вызовом (--bundles deb,appimage; таргет добавлен и в tauri.conf.json — локальная сборка делает то же), артефакт переименован в medchat-desktop-linux (.deb + .AppImage вместе; windows-лег medchat-desktop-nsis не тронут); в Linux build deps добавлен libfuse2 — скачанный бандлером AppImage-тулинг (linuxdeploy/appimagetool) иначе не запускается на свежих Ubuntu. Честно: AppImage в CI только собирается, запуск установщика на чистой VM — за пределами CI (smoke установки вручную).
**Desktop secure storage (этот коммит)**: обёртка secure_store (крейт keyring 3) над системными хранилищами — Windows Credential Manager (feature windows-native) / libsecret = GNOME Keyring (feature sync-secret-service: dbus-secret-service — чистый Rust на zbus, системных -dev-пакетов не требует; crypto-rust — шифрование секрета в D-Bus-транспорте без системного OpenSSL); депы платформо-специфичны через target-зависимости Cargo.toml — на прочих ОС команды дают явную ошибку. tauri-команды ratchet_save/ratchet_load/ratchet_delete (сервис medchat.ratchet, аккаунт = идентификатор сессии) + ratchet_storage_probe: полный цикл персистентности (init → encrypt → save → drop → load → restore → продолжение диалога) прямо из приложения; medchat-core теперь с feature serde (postcard-сериализация RatchetState — тот же формат, что у napi/UniFFI-биндингов). Blob состояния содержит СЕКРЕТЫ — только системное хранилище, никогда файлы/логи/сервер. Честно: в CI ключи не гоняются (на раннере нет D-Bus-сессии/реестра с ключами) — desktop-check гейтит компиляцию, smoke-probe запускается вручную на целевой ОС.
**Desktop release-гайд (этот коммит)**: docs/DESKTOP_RELEASE.md — честная фиксация границы CI/оператор: CI собирает .deb/AppImage/.exe, но НЕ подписывает (секреты оператора — Authenticode/GPG, в репо их нет и быть не должно); автоапдейт — Tauri updater (HTTPS-endpoint latest.json + пара ключей minisign, приватный — только GitHub Secrets), пока ключей нет — обновления вручную; чек-лист релиза (smoke-кнопки на целевой ОС, version bump, release notes, LEGAL §2) в том же файле.
**Серверные горячие пути, этап 6 начат (этот коммит)**: модуль core/src/hotpath.rs — sha256_hex/sha256_verify (sha2 уже в дереве ядра; KAT FIPS 180-4: «abc» и пустая строка в юнит-тестах), napi-обёртки sha256Checksum/sha256Verify (node.rs) едут в том же .node-артефакте napi-build; parity с node:crypto проверяет napi-smoke.js. Сервер пока НЕ вызывает — интеграция (обёртка с fallback на node:crypto) следующий шаг; сжатие бэкапов и k6-нагрузочный (DoD этапа 6) — после неё.
**Серверная интеграция hot-path (этот коммит)**: server/src/utils/checksum.js — нативный .node-аддон (путь по MEDCHAT_CORE_NODE либо артефакт napi-build рядом с core) с честным fallback на node:crypto; экспорт backend (native|fallback) для диагностики. jest-тест tests/checksum.test.js — KAT FIPS 180-4 + parity с node:crypto; честно: в server-tests артефакта нет, гоняется fallback-путь, нативный гейтит napi-build (napi-smoke.js). Вызова из бизнес-кода пока нет — точку подключения (чексуммы бэкапов/файлов) выбирает следующий шаг этапа 6.
**Чексуммы целостности бэкапов (этот коммит)**: backupService.createBackup фиксирует metadata.checksum (SHA-256 шифротекста через hot-path обёртку); restoreBackup и verifyBackupPassword сверяют ДО расшифровки (битый/подменённый файл → 422 INTEGRITY_ERROR / valid:false — без траты PBKDF2); старые бэкапы без чексуммы пропускают проверку (обратная совместимость). Тест tests/backupIntegrity.test.js на моках моделей (без БД, реальный файл в server/backups с очисткой): positive restore, битый файл отклонён, legacy-формат пропускается, verify честен в обе стороны.
**Сжатие бэкапов (этот коммит)**: hotpath.rs — gzip_compress/gzip_decompress (flate2/miniz_oxide, RFC 1952, битый поток — Err, не паника; юнит-тесты roundtrip/заголовок/битый), napi backupCompress/backupDecompress (node.rs, Err → JS-исключение), napi-smoke — cross-parity с node:zlib в обе стороны. Сервер: utils/compress.js (native-аддон с честным fallback на node:zlib, поиск аддона как в checksum.js) + backupService: createBackup сжимает JSON ДО шифрования (AES-CBC не сжимается), metadata.compressed=true; restoreBackup разжимает ПОСЛЕ расшифровки; старые бэкапы без флага — как раньше. Тесты: compress.test.js (roundtrip/заголовок/parity/битый) и сжатый кейс в backupIntegrity.test.js. Этап 6 закрыт полностью: k6-нагрузочный сделан (server/load/k6-smoke.js:
/health + /api/auth/login (bcrypt cost 12), ramping 2→10 VUs ~60 с,
гейт http_req_failed<1% и p95<2500 мс; джоба CI k6-load: Postgres + Redis +
seed на раннере, сервер в фоне, лог ci-logs/ci-k6.log публикуется всегда —
деградация видна от прогона к прогону; RATE_LIMIT_AUTH_MAX/RATE_LIMIT_WINDOW_MS
повышены только внутри env CI-стенда, прод-дефолты rateLimiter.js не тронуты).
**Биндинги save/restore (этот коммит)**: JsRatchetState.save()/restore() (napi,
feature serde) и MedRatchetState.save()/restore() (UniFFI) — postcard-буфер
состояния наружу и обратно; оба блока — отдельные cfg-гейтые impl (cfg вырезает
блок ДО раскрытия napi/uniffi-макросов: без serde методов в API нет начисто).
Буфер содержит СЕКРЕТЫ (root key, цепочки, приватный ratchet-ключ) — только
secure storage устройства (Keychain/Keystore), никогда логи/сервер. CI:
napi-build собирает .node с napi-bind,serde (napi-smoke.js: save → restore →
decrypt, replay после restore, битый буфер); uniffi-bindings гоняет
uniffi-bind,serde (юнит-тест roundtrip + генерация обвязки); core-tests
проверяет компиляцию тестов save/restore (check --tests с napi-bind,serde —
без линковки, napi_* даёт только Node).
**Поиск по сообщениям: pg_trgm + GIN** (этот коммит): роут /api/messages/search существовал и
был корректен, но каждый запрос — seq scan по всей messages. Индекс
messages_content_trgm_idx (gin, gin_trgm_ops) создаётся raw-SQL в seed-скрипте
(CREATE EXTENSION/INDEX IF NOT EXISTS, non-fatal warn), а НЕ в модели Message:
gin_trgm_ops требует расширение pg_trgm — sync() с таким индексом падал бы в
окружениях без него (не-postgres диалекты gin не знают). ILIKE по GIN-trgm-индексу
ускоряется сам — контроллер не менялся, только комментарий. Честные ограничения:
E2E-сообщения (content='') не ищутся — plaintext у сервера отсутствует (свойство E2E,
не баг); similarity-ранжирование и Tantivy — «затем» по ROADMAP §1.

**Desktop: рабочий UI-клиент (этот коммит)**: ui/index.html заменяет заглушку-пробы полноценным клиентом без сборки фронтенда (vanilla JS + fetch, app.withGlobalTauri): экран подключения (адрес API-сервера, проверка GET /health, localStorage), экран логина (POST /api/auth/login; accessToken в localStorage, refresh НЕ хранится — честно: при протухании access пользователь входит заново), главный экран (GET /api/chats?limit=50, GET /api/chats/:id/messages?limit=50, POST /api/chats/:id/messages с clientType=desktop; 402 → статус «недостаточно средств»; E2E-конверты отображаются 🔒 с пометкой «расшифровка на устройстве — этап 7»; 401 в api() → сброс токена и возврат на логин). Пробы ядра сохранены панелью «Ядро» в сайдбаре (core_probe/ratchet_probe/ratchet_storage_probe через window.__TAURI__.core.invoke). CORS: сервер отвечает origin=* (дефолт CORS_ORIGIN), отдельные tauri-плагины (http) не нужны. Честно: Double Ratchet в desktop — этап 7 (ratchet_save/load + secure_store готовы); E2E-конверты x25519-box — рабочий путь этапа 7 (запись «Desktop: E2E-конверты x25519-box» ниже).
**CI**: npm workspaces тянул expo/RN при установке сервера (ERESOLVE) → workspaces удалены;
несуществующие версии пакетов (yookassa ^3.0.0 убран, rate-limit-redis ^7 → ^4.0.0).
**Security** (1fafeb9): self-registration clinic_admin; клиентская цена платежа; JWT без
пиннинга HS256 — всё исправлено, покрыто tests/security/.

**Урок k6/429 (этап 6, env-фикс CI)**: базовый rateLimiter (middleware/rateLimiter.js,
дефолт 300/окно) считает /api/auth/login НАРЯДУ с authRateLimiter (двойной учёт) —
k6-профиль без RATE_LIMIT_MAX_REQUESTS=100000 в env CI-стенда упирался ровно в 300
логинов (run 42509394124: 300 ok / 543 429, http_req_failed 32% > 1%, p95 54 мс — путь
быстрый, резал лимит); прод-дефолты не тронуты, цифра поднята только в env джобы
k6-load. Урок: при 429 в нагрузочном тесте сначала считать, чьи лимиты режут — у нас
два независимых лимита на одном маршруте.

**Desktop: E2E-конверты x25519-box (этап 7)**: полный клиентский путь в desktop без
сборки фронтенда. main.rs — tauri-команды e2e_get_or_create_key (пара X25519 через
generate_keypair() ядра; приватный ключ — ТОЛЬКО системный secure storage: отдельный
сервис medchat.e2e, аккаунт e2e.<userId>, запись JSON {keyId, publicKey, secretKey};
keyId = desktop- + hex-отпечаток публичного ключа — ротация пары меняет keyId),
e2e_seal (plaintext + получатели {userId, publicKey(base64)} → {epk, nonce, boxes[]},
порядок boxes = порядку recipients — JS собирает объект boxes по userId), e2e_open
(свой приватный ключ из secure storage; open_sealed ядра перебирает боксы; decode
base64 принимает паддинг и без). UI: после логина POST /api/keys (upsert публичного
ключа, deviceName=desktop); при открытии чата GET /api/chats/:id/keys; E2E-режим
только при полном покрытии участников активными ключами (на участника — самый
свежий ключ, реестр ASC); отправка POST /api/chats/:id/messages {content:"",
envelope:{v:1, alg:"x25519-box", epk, nonce, boxes}} (content обязан быть пуст, бокс
отправителя обязателен — сервер валидирует); приём — расшифровка metadata.e2e на
устройстве (🔒 в мета). Честные ограничения: без Tauri (ui/index.html в браузере) криптографические команды недоступны,
поэтому отправка блокируется; без полного покрытия ключами также fail-closed,
plaintext не отправляется. Файловые/голосовые конверты desktop не шифрует (текстовые боксы — UTF-8, не-UTF-8 — честная ошибка);
Double Ratchet в desktop не интегрирован. Wire-формат байт-в-байт совместим с
мобильным клиентом (tweetnacl, вектор 1ce9516).
**iOS: инструментальная цепочка биндингов в CI (этап 3, ч.1)**: джоба ios-smoke
(macos-latest — первые macOS-раннеры в CI): uniffi-bindgen 0.32.2 генерирует
Swift-обвязку, swiftc компилирует её вместе с ios/MedchatCoreSmoke.swift
(runtime-зеркало napi-smoke.js: конверт roundtrip, бокс отправителя, битые
длины, Double Ratchet in-order/wire/skip-store/replay/NotInitialized,
save/restore, bcrypt KAT) против host-cdylib и запускает бинарник;
кросс-компиляция aarch64-apple-ios + aarch64-apple-ios-sim через cargo rustc
-- --crate-type staticlib (Cargo.toml ядра не тронут); MedchatCore.xcframework
(device+sim, заголовки внутри) — артефакт medchat-core-xcframework для
Xcode-проекта оператора. Честно: компиляция SwiftUI-клиента, TestFlight,
подписи и APNs — Xcode-проект и аккаунт оператора (как Authenticode в
desktop, DESKTOP_RELEASE.md); здесь гейтится всё, что не требует секретов.
Риски первой версии джобы: имя сгенерированного *.swift не фиксируется
(шаг использует glob и ls по маске *.h), case-имена MedCryptoError в Swift
взяты по конвенции uniffi (варианты Rust UpperCamelCase) — при расхождении
джоба покраснеет, читать ci-logs/ci-ios.log и править smoke-файл.

**iOS: каркас SwiftUI-клиента (этап 3, ч.2)**: medchat-v2/ios/*.swift (кроме
CI-файла MedchatCoreSmoke.swift): экраны connect/login/main — зеркало desktop
ui/index.html; ApiService — REST-контракты (Bearer accessToken; refresh
сознательно НЕ хранится, 401 сбрасывает сессию → экран входа); KeychainStore —
kSecClassGenericPassword + AfterFirstUnlockThisDeviceOnly, три сервиса:
medchat.app (токен/сервер/email), medchat.e2e (пары ключей), medchat.ratchet
(блобы Double Ratchet) — зеркало secure_store desktop; CryptoService — конверты
x25519-box через ядро (generateKeypair/sealForRecipients/openSealed; keyId
вида ios-<uuid>; POST /api/keys; E2E при полном покрытии участников, иначе отправка блокируется
  без plaintext-fallback); RatchetService — save/restore
MedRatchetState в Keychain (в кнопку отправки не вклеен: этап 7). Джоба
ios-smoke дополнена шагом typecheck: исходники клиента компилируются вместе со
сгенерированной обвязкой (один модуль, без import MedchatCore — тот же путь,
что в README_IOS.md для Xcode), гейт компиляции каркаса до появления
Xcode-проекта.

**iOS: урок swiftc top-level (этап 3, фикс ч.1-джобы после прогона #136)**:
swiftc запрещает top-level-выражения вне файла с именем main.swift
(expressions are not allowed at the top level — десятки ошибок в
MedchatCoreSmoke.swift при ПОЛНОСТЬЮ корректных именах UniFFI-API:
generateKeypair, sealForRecipients, openSealed, MedRatchetState и
case-варианты MedCryptoError разрешились — контрактная поверхность
uniffi-bind 0.32.2 верная). Фикс: шаг Swift smoke копирует
ios/MedchatCoreSmoke.swift в smoke-main/main.swift и компилирует под
этим именем (сгенерированная обвязка top-level-кода не содержит).
Для шага typecheck ч.2 неактуально: исходники клиента — декларации
+ @main, top-level-кода нет.

**Android: инструментальная цепочка биндингов в CI (этап 4, ч.1)**: джоба
android-smoke (ubuntu) — зеркало ios-smoke: uniffi-bindgen v0.32.2 генерирует
Kotlin-обвязку, kotlinc 2.4.21 (zip из GitHub Releases JetBrains) + JNA 5.19.1
компилируют её вместе с android/MedchatCoreSmoke.kt (зеркало napi-smoke.js:
конверт roundtrip, бокс отправителя, битые длины, Double Ratchet
in-order/wire/skip-store/replay, save/restore, bcrypt KAT; в файле нет
package-строки — CI подставляет пакет сгенерированной обвязки; конвенция имён
uniffi 0.28: keySize/generateKeypair/sealForRecipients/openSealed/
MedRatchetState.initInitiator/initResponder/restore, case-варианты
MedCryptoError.Aead/NoBoxForRecipient/OutOfOrder/InvalidArgument и т.д.),
smoke исполняется JVM против host-cdylib (jna.library.path=target/release).
Кросс-компиляция: NDK r30 LTS + cargo-ndk (arm64-v8a / armeabi-v7a / x86_64,
api 21) — артефакт medchat-core-android (.so для jniLibs). Gradle-сборка
приложения, Play Console и подписи — оператор (паттерн честности
DESKTOP_RELEASE.md). Риски первого прогона: конвенция uniffi-имён в Kotlin
(sealed class MedCryptoError наследует Exception), версия JNA, пути NDK —
при падении читать ci-logs/ci-android.log по свежему run id.
Попутный фикс урока про хвостовой перенос: коммит 7028935 вставлял
комментарий перед шагом Swift smoke без завершающего переноса — имя шага
прилипло к комментарию одной строкой (шаг остался валидным run-only, все
команды на месте); перенос восстановлен этим же коммитом: замены
комментариев обязаны сохранять хвостовой \n.

**CI-телеметрия и молчаливые смерти шагов (ios/android-smoke, run 42515929507)**:
    GitHub исполняет run-скрипты как bash -e: падение команды внутри
    присваивания под $() гасит шаг МОЛЧА — сообщение уходит в stderr шага,
    мимо { …; } 2>&1 | tee, и ci-*.log обрывается без единой строки
    ошибки. Первый прогон джоб ios-smoke/android-smoke пал именно так
    (android-лог кончался на kotlinc -version, ios-лог — на Finished
    host-cdylib): кандидаты — HEADER=$(ls uniffi-out/swift/*.h …)
    без .h-файла и PKG=$(grep ^package …) без совпадения; curl -sSL
    без -f принял бы и 404 за успех. Фикс: в начале каждого шага
    exec > >(tee -a ../../ci-<job>.log) 2>&1 — весь вывод шага (включая
    сообщения самого шелла: Killed, cp: no such file, сетевые ошибки)
    пишется в лог; присваивания под || true + явная if -z диагностика
    (ls -la каталогов в лог перед выходом); curl -fsSL. Попутно вскрыто:
    коммит 7028935 делал workflow невалидным — склеенный комментарий
    уводил «- name: Swift smoke…» внутрь комментария, следующий
    «run: |» становился дублирующимся ключом YAML → GitHub не запускал
    НИ ОДНОЙ джобы прогона (полная тишина bench/k6 после пуша = маркер
    мёртвого workflow). Урок: после правок ci.yml проверять файл на
    дублирующиеся ключи, а не только глазами на diff.

**uniffi out-dir и cargo rustc crate-type override (ios/android-smoke, run 42518440522)**:
    Телеметрия 27aaf0c окупилась сразу: обе причины найдены по логам.
    1) uniffi-bindgen 0.28 кладёт Kotlin-обвязку в подкаталог пакета
    uniffi-out/kotlin/uniffi/<ns>/, а не в сам out-dir (Swift, в
    отличие от Kotlin, кладёт .h/.swift прямо в out-dir): глоб
    uniffi-out/kotlin/*.kt пуст — package-строку и файлы искать
    рекурсивно (grep --include, find). 2) cargo rustc с флагом
    --crate-type staticlib КОМПИЛИРУЕТСЯ, но артефакт НЕ продвигается
    в target/<triple>/release/: cargo продвигает только crate-types
    из [lib] манифеста (у нас cdylib+rlib), override-тип остаётся в
    deps/ с hash-суффиксом. Решение: find + cp в ожидаемый путь
    (альтернатива — добавить staticlib в crate-type манифеста, но
    тогда cdylib собирается и для iOS-target). Урок: пусть шаг сам
    докладывает, ГДЕ лежит артефакт, прежде чем ls по угаданному пути.

**uniffi 0.32.2: поле ошибки с именем message ломает Kotlin-обвязку
    (android-smoke, run 42519176935)**: gen_kotlin генерирует для варианта
    ошибки class InvalidArgument(val message: String) : Exception() —
    свойство message скрывает Throwable.message, и kotlinc падает
    (conflicting declarations / needs an override modifier).
    Unresolved MedCryptoError в smoke-файле тогда казался каскадом —
    ошибочно: см. следующую запись. Поле переименовано в detail (uniffi_iface.rs); Swift не
    задет: у NSError нет message, лейбл в обвязке сменился, но ни один
    smoke не биндит поле. Урок: имена полей ошибок uniffi проверять на
    конфликты с базовыми классами целевых языков (Kotlin Throwable,
    Swift NSError) — codegen-тест ловит это только на компиляции обвязки.

**uniffi gen_kotlin: суффикс Error переименовывается в Exception
    (android-smoke, run 42519636579)**: KotlinCodeOracle.class_name
    применяет convert_error_suffix — enum MedCryptoError (Rust) в
    Kotlin-обвязке называется MedCryptoException; Swift имя НЕ
    меняет (асимметрия между языками). Smoke-файл ссылался на
    MedCryptoError — kotlinc: unresolved reference (это и была
    «каскадная» причина из предыдущей записи, на деле отдельная).
    Урок: имена в smoke под СГЕНЕРИРОВАННУЮ обвязку сверять с
    шаблонами генератора (gen_kotlin/mod.rs, gen_swift), а не
    угадывать по Rust-имени; диагноз «каскад» — тоже гипотеза,
    требующая проверки.

**kotlin-stdlib вне рантайм-класспаса (android-smoke, run 42520064455)**:
    kotlinc компилирует против stdlib сам (она в его lib/), но
    java -cp без неё падает в рантайме NoClassDefFoundError
    kotlin/jvm/functions/Function0 прямо в clinit обвязки
    (UniffiLib.<clinit>) — компиляция зелёная, падение только при
    исполнении. Решение: find kotlin-stdlib.jar в дистрибутиве
    kotlinc и добавить в -cp ЗАРАНЕЕ. Урок: для JVM-смоуков
    класспас КОМПИЛЯЦИИ и класспас РАНТАЙМА — разные вещи; stdlib
    (и JNA) обязаны быть в обоих.

**cargo-ndk 4.x: платформа — это --platform (заглавная -P), а НЕ
    строчная -p (android-smoke, run 42520309135)**: в cargo-ndk 3.x
    платформа задавалась строчной -p; в 4.x (BuildArgs: short = P)
    строчная -p больше не принадлежит CLI и уезжает в trailing
    cargo_args, где код выбора манифеста честно ищет пакет 21 и падает
    паникой «unknown package: 21» (падает сам cargo-ndk ДО запуска
    cargo: он сканирует cargo_args на -p/--package). Kotlin-smoke при
    этом был полностью зелёным (32 проверки) — падение только на шаге
    кросс-компиляции. Решение: --platform 21 (у 4.x default 21 — можно
    опускать); заодно ANDROID_NDK_ROOT выровнен с нашей зафиксированной
    NDK r30 LTS — иначе cargo-ndk предупреждает о несовпадении с
    предустановленной NDK раннера (warning не фатален, но шумит).
    Урок: синтаксис CLI-инструментов проверять по исходникам
    установленной MAJOR-версии; env-предупреждения чистить сразу —
    иначе настоящий сигнал тонет в шуме.

**KAT-константа по памяти — опечатка в один ниббл роняет пять джоб
    (core-tests/napi-build/uniffi-bindings/ios-smoke/android-smoke, run 42523833174)**:
    приватный ключ Alice из RFC 7748 §6.1 был набран по памяти как ...df4c2e87...,
    а в RFC — ...df4c2f87... (один ниббл в байте 18). Реализация x25519_dh
    корректна (x25519-dalek + явный клампинг по RFC), но первый же KAT-ассерт
    падал: X25519(clamp(a), 9) честно вернуло bbd2128b... — и та же цифра в логе
    CI показала, что код считает роверно, а вектор неверен. Диагноз поставила
    эталонная лестница RFC 7748 (30 строк на BigInt): исправленная константа
    даёт и A_pub, и K, опечатанная — ровно значение из падения CI. ios-smoke
    упал дополнительно на Swift-синтаксисе: try! справа от оператора == не
    компилируется, оба вызова вынесены в let. Опечатка наследовалась во все
    зеркала теста (6 файлов) одной заменой.
    Урок: 1) KAT-константы не набирать по памяти — сверять с первоисточником
    посимвольно (текст RFC открыт — читай сам вектор); 2) при «вектор не
    сходится» сначала проверить ВЕКТОР независимой эталонной реализацией,
    потом подозревать код — здесь код был прав, а константа нет; 3) зеркала
    теста на других языках наследуют опечатку константы целиком — правка
    расходится по всем файлам осознанной серией замен.

## 9. Лаунчер («запуск по кнопке»)

`medchat-v2/launcher/`:
```
node launch.js clinic|doctor|patient|all   # или без аргумента — меню 1-4
node stop.js [--docker]                     # остановить процессы (и контейнеры)
```
- Поднимает docker postgres/redis/minio, npm install + seed:test при первом запуске,
  health-check :3000, web-клиент на :3002 (VITE_API_URL, BROWSER=none),
  Expo для пациента, PID-файл `launcher/.run/pids.json`.
- **Удаление папки безопасно**: `launcher/` — самостоятельный модуль, код проекта на него
  не ссылается. Порядок: `node stop.js` → `rm -rf medchat-v2/launcher` → `docker compose down`
  (если поднимал контейнеры). Подробно — launcher/README.md.

## 10. CI (.github/workflows/ci.yml)

Пятнадцать джоб на каждый пуш в main:
- **server-tests**: `npm ci` + `jest --ci --runInBand` (unit + integration + security;
  БД мокается, Postgres не нужен; с 02dc969 включает tests/e2eEnvelope.test.js — 8 юнит-кейсов
  валидации E2E-конвертов; с 1ce9516 — tests/coreInterop.test.js: канонический
  вектор NaCl crypto_box на фикстуре core/tests/nacl_box_vector.hex — tweetnacl
  обязан совпадать с эталоном и с Rust-ядром байт-в-байт; с e7879a7 —
  tests/coreAesGcm.test.js: KAT-векторы AES-256-GCM из BoringSSL на фикстуре
  core/tests/aes_gcm_vector.hex — Node crypto обязан совпасть с Rust байт-в-байт.
  С 8776f7c — tests/bcryptInterop.test.js: KAT-векторы bcrypt из
  OpenBSD/crypt_blowfish на фикстуре core/tests/bcrypt_vector.txt — серверный
  нативный bcrypt обязан совпасть с bcrypt_verify ядра.
  При ошибке установки grep npm error выводится в annotations.
- **e2e-smoke**: services Postgres (db medchat_test) + Redis; `npm run seed:test` +
  `npm run test:smoke` (сервер на :3990, сам поднимается). С 623d777 включает секцию [12] E2E:
  +13 проверок реестра ключей и конвертов (ротация, 403 на чужие ключи, plaintext-защита).
  С этого коммита — секция [13] «Поиск по сообщениям»: 6 проверок: глобальный поиск
  врача находит seed-сообщение «…анализов»; 400 на query < 2; пустой результат на
  мусорный запрос; скоуп по chatId («лекарство» в своём чате); 403 на поиск в чужом
  чате; глобальный поиск изолирован по доступным чатам. Сид (seed:test) создаёт
  pg_trgm + GIN-индекс по content (non-fatal warn при отсутствии прав).
- **web-build** (этап 7, web-клиент): npm install (lock-файла нет — deps
  управляются вручную) + npm run build (Vite) в medchat-v2/web;
  статический бандл build/ — артефакт medchat-web-static (релизный ассет
  Loomed-Web-static.zip через workflow Release). E2E-конверты web-клиента
  байт-в-байт совместимы с остальными клиентами (tweetnacl).
- **core-tests**: Rust-ядро medchat-v2/core — stable-тулчейн, кэш (Swatinem/rust-cache),
  два шага (с e411a54): `cargo check --tests --no-default-features
  --features napi-bind,serde` (компиляция ядра + napi-биндингов src/node.rs
  и их #[cfg(test)]-кода; с feature serde — и методы save/restore JsRatchetState
  с их тестами; type-check без линковки — napi_*-символы
  тестовому бинарнику дать некому, их даёт только процесс Node, napi-rs issue
  #1099) и `cargo test --no-default-features --features serde` (тесты логики ядра: lib + ratchet
  (Double Ratchet, 13 кейсов с skip-store + 3 сериализационных при feature serde) + контрактные векторы
  interop_vectors.rs, aes_gcm_vector.rs и bcrypt_vector.rs). Лог падений публикуется в
  ci-logs/ci-rust.log. 6 юнит-тестов самих napi-обёрток компилируются
  (check), а в настоящем Node они выполняются джобой napi-build (napi-smoke.js
  — JS-зеркало тех же проверок против собранного .node-артефакта).
- **core-bench** (f79de00): cargo bench --no-default-features (criterion,
  release+LTO; benches/crypto.rs — d2db23e) + Node-референс npm run
  bench:core на том же раннере; лог ci-bench.log публикуется в ci-logs/
  ВСЕГДА (числа для сверки DoD «≥ x10»; тайминги машин шатательны — не
  автогейт). Джоба гейтит сборку и прогон бенчмарков (паника в бенче =
  красный прогон).
- **napi-build**: cargo build --release --no-default-features --features napi-bind,serde (cdylib) →
  rename в medchat-core.linux-x64-gnu.node; node napi-smoke.js — Node-интеграция
  обёрток (то, что cargo test дать не может: линковка napi_*, issue #1099);
  артефакт через actions/upload-artifact@v4; лог падений — ci-logs/ci-napi.log.
- **fuzz-smoke**: cargo-fuzz (nightly + ASan) — три цели: open_sealed_fuzz
  (враждебный конверт с сети: Ok/Err без паники), ratchet_wire_fuzz (мусорный
  wire: Err(BadHeader) на границе формата, decrypt валидного — ошибки допустимы),
  ratchet_roundtrip_fuzz (произвольный plaintext, включая пустой, обязан вернуться
  байт-в-байт); -runs=5000 на цель — smoke, суточный DoD-прогон — отдельный запуск
  по требованию; лог падений — ci-logs/ci-fuzz.log.
- **uniffi-bindings**: UniFFI-биндинги Swift/Kotlin (этап 2): сборка cdylib
  с scaffolding (--no-default-features --features uniffi-bind,serde —
  serde даёт MedRatchetState.save()/restore(), персистентность этапа 7)
  → uniffi-bindgen
  0.32.2 из git-тега v0.32.2 (library mode) генерирует Kotlin/Swift-обвязку
  (uniffi-out/, артефакт);
  cargo тестов обёрток (uniffi-метаданные — обычный Rust, линкуются чисто,
  в отличие от napi); лог падений — ci-logs/ci-uniffi.log. Компиляция
  сгенерированного кода гейтится отдельно: Swift — джоба ios-smoke (macOS),
  Kotlin — джоба android-smoke (ubuntu).
- **desktop-check**: каркас этапа 5 (Tauri 2) — apt libwebkit2gtk-4.1-dev, cargo
  check --all-targets в medchat-v2/desktop/src-tauri (гейтит валидность
  tauri.conf.json, резолв дерева tauri, типо-совместимость tauri-команд с
  medchat-core path-депом Rust→Rust; secure storage — keyring 3: sync-secret-service/dbus-secret-service — чистый Rust на zbus, системных -dev-пакетов не требует); лог падений — ci-logs/ci-desktop.log. Прогон #113
(run 42481634795): паника generate_context! на дефолтных иконках tauri (bundle.icon отсутствовал в conf —
tauri подставлял icons/icon.png); пустой "icon": [] (bfe1dad) дефолтный фолбэк НЕ отменил (прогоны
#114–#116 красные); фикс — генерация icons/icon.png в build.rs (PNG 32x32 RGBA валиден по построению:
CRC32/Adler32/stored-deflate собираются кодом) + явный "icon": ["icons/icon.png"].
- **desktop-bundle** (этап 5, этот коммит): matrix ubuntu-latest (.deb + AppImage) /
  windows-latest (NSIS .exe) — tauri CLI из npm (npx @tauri-apps/cli@2),
  rust-toolchain@stable + rust-cache, артефакты upload-artifact
  (if-no-files-found: warn), лог падений — ci-logs/ci-desktop-bundle.log;
  иконки бандлера генерирует build.rs (см. §8); AppImage — с этого же
  коммита (см. §8). Подписи (Authenticode), автоапдейт — далее.
- **ios-smoke** (этап 3): macOS-раннер — uniffi-bindgen 0.32.2 генерирует Swift-обвязку;  swiftc + ios/MedchatCoreSmoke.swift (runtime-зеркало napi-smoke.js) против host-cdylib;  кросс-компиляция aarch64-apple-ios и aarch64-apple-ios-sim (staticlib) →  MedchatCore.xcframework (артефакт medchat-core-xcframework); лог падений —  ci-logs/ci-ios.log.
- **android-smoke** (этап 4): ubuntu-раннер — uniffi-bindgen 0.32.2 генерирует
  Kotlin-обвязку; kotlinc 2.4.21 + JNA 5.19.1 компилируют её вместе с
  android/MedchatCoreSmoke.kt (runtime-зеркало napi-smoke.js) и исполняют
  в JVM против host-cdylib (jna.library.path); кросс-компиляция NDK r30 LTS
  через cargo-ndk (arm64-v8a / armeabi-v7a / x86_64, api 21) → артефакт
  medchat-core-android (.so для jniLibs); лог падений — ci-logs/ci-android.log.
- **android-build**: артефакты uniffi-bindings (Kotlin-обвязка → src/main/java/uniffi) и android-smoke
  (.so 3 ABI → jniLibs) раскладываются в Gradle-проект (API 37.0,
  JDK 25, Kotlin 2.4.21, AGP 9.3.1, Gradle 9.7.1, Compose BOM 2026.09.00,
  JNA 5.19.1 aar, minSdk 24); запускается :app:testDebugUnitTest, APK не создаётся.
  10.0.2.2); лог падений — ci-logs/ci-android-build.log. Release-подпись,
  internal testing и Play Console — оператор (секреты оператора).
- **k6-load** (этап 6): нагрузочный k6-профиль против стенда Postgres+Redis+seed  на том же раннере (сервер в фоне), гейты http_req_failed<1% и p95<2500 мс;  лог ci-logs/ci-k6.log публикуется ВСЕГДА (базлайн деградации от прогона к прогону).
- **core-audit** (§4 ROADMAP): cargo-audit против advisory-базы RUSTSEC —
  Cargo.lock в джобе генерируется свежим (лок не в репо, библиотечный
  крейт); уязвимости роняют джобу, unmaintained-предупреждения — нет
  (печатаются в лог); лог падений — ci-logs/ci-audit.log. Dependabot
  (.github/dependabot.yml: cargo ядро, npm server, github-actions; группы —
  один PR на экосистему, RN-мобилка заморожена — обновления вручную)
  открывает PR — тот же CI проверяет обновление до слияния. Concurrency-
  группа workflow отменяет устаревшие прогоны того же ref (урок первого
  запуска: 20 одиночных dependabot-PR переполнили очередь раннеров, прогон
  main стоял около часа; PR закрыты, Dependabot пересоздаёт их группами).
- env: NODE_ENV=test, JWT_SECRET=ci-e2e-secret, MESSAGE_PRICE_RUB=50,
  FREE_MESSAGE_DAYS=30, DOCTOR_SHARE_PERCENT=80.
- CI зелёный: 3ef9ff0/#30, 65ec99c/#31, E2E-серия d11762c → 596c4a3 (runs #38–#43),
  ee76670/#52 (все три джобы, включая core-tests), 02dc969/#57 (E2E-конверты под юнит-тестами).
  623d777/#58 красный (опечатка в smoke, см. историю фиксов), починен 7cb0832;
  #59/#60 красные (легаси-дефолт isEncrypted=true ловил сид-plaintext в проверке [12]),
  починено 815f6cb (маркер metadata.e2e; #61 зелёный, 63/63) + a508fda (честный дефолт false).
  СЕРИЯ #62–#69 красная, две независимые причины: (1) a508fda внёс синтаксическую
  ошибку в models/Message.js (см. историю фиксов) — seed падал раньше smoke, а
  ci-smoke.log в репо оставался УСТАРЕВШИМ (от прогона до a508fda), из-за чего падение
  проверки [12] казалось детерминированным — артефакт устаревшего лога; фикс ad575d3.
  (2) ratchet.rs не компилировался (E0034/E0308) — починено 7576e65; d033eeb добавил
  skip-store (10 тестов), f1faf96 — диагностический extra в smoke [12]. После ad575d3 серия зелёная:
  ad575d3, 9fdae90 (доки), a43102d (wire-формат ratchet, 13 тестов),
  42e5a1d (E2E файлов; 631b324/ed9a661 меняют только mobile — в CI
  не тестируется). Серия napi-биндингов с 754f677 была красной по цепочке
  причин (MSRV билд-скрипта → Debug у Buffer → линковка napi_*-символов,
  см. историю фиксов): 754f677, 2bb38f2, bfa904f, 30c3f5e, e7879a7,
  a1061cd — красные; e411a54 (feature napi-bind) — зелёный во всех трёх
  джобах, серия закрыта. Далее eed2ddb/e2e42c3/edc65e2 (доки), 8776f7c добавил
  векторные тесты bcrypt в server-tests и core-tests (см. выше). Серия бенчмарков:
  d2db23e (criterion, benches/crypto.rs) и f79de00 (Node-зеркало + джоба
  core-bench, лог публикуется при любом исходе; первый прогон 42474787549 — DoD
  «≥ x10» закрыт: конвертный x25519-box-путь 11.6–15.2x в пользу Rust). Джоба napi-build — сборка .node-артефакта + Node-интеграция
  обёрток (napi-smoke.js). Джоба fuzz-smoke — cargo-fuzz (три цели,
  ограниченные итерации; прогоны #102/#103 красные по мелочи — «: » в именах
  шагов YAML и libFuzzer-флаги после «--»; #104/#105 — фиктивная X25519-пара
  в harness ratchet_roundtrip_fuzz (decrypt Aead на любом входе; фикс
  856b636 — generate_keypair, урок в §8; прогоны #106/#107 — fuzz-smoke
  зелёная, все три цели проходят smoke-итерации). Джоба uniffi-bindings —
  генерация Swift/Kotlin-обвязки ядра (этап 2 закрыт; прогоны #105–#107:
  uniffi-крейтов нет в sparse-индексе crates.io — крейт и CLI переведены
  на git-тег v0.32.2; #108 — пакет CLI в git-workspace зовётся uniffi-bindgen-cli (бинарь uniffi-bindgen), уроки в §8); #109 — uniffi::Error требует Display у ошибок экспортов (фикс: impl Display для MedCryptoError, §8); #111 — тест обёртки uniffi повторил баг фиктивной X25519-пары #104/#105 (Aead; фикс — generate_keypair() в тесте), §8. Логи
  падений бот ci-reporter
  коммитит в `ci-logs/` (ci-web-build.log / ci-smoke.log / ci-jest.log / ci-rust.log / ci-seed.log / ci-napi.log / ci-fuzz.log / ci-uniffi.log / ci-ios.log / ci-android.log / ci-android-build.log / ci-desktop.log / ci-desktop-bundle.log / ci-audit.log; ci-bench.log и ci-k6.log пишутся при любом исходе) — при
  красном прогоне читать оттуда.

Релизы (.github/workflows/release.yml): пуш ветки release/<tag> публикует GitHub
Release с бинарными ассетами всех платформ из артефактов последнего зелёного
прогона CI на main: Linux .deb + AppImage, Windows
NSIS exe, Loomed-Web-static.zip (статика web-клиента), MedchatCore.xcframework.zip
(iOS — для .ipa-сборки оператором, устанавливаемого .ipa нет: подпись Apple
требует секретов), .node-ядро + UniFFI-обвязка, SHA256SUMS. Подписи (Authenticode,
GPG, Android release-key) — оператор, паттерн честности DESKTOP_RELEASE.md.

## 11. Что осталось сделать (roadmap)

1. ~~Добить CI до зелёного~~ — зелёный с 3ef9ff0/#30 и 65ec99c/#31; держать зелёным.
2. ~~E2E-шифрование~~ — **реализовано** (d11762c → 596c4a3): X25519 + NaCl box, реестр
   ключей UserKey, конверты в Message.metadata, graceful fallback. Остаточное (в порядке
   приоритета): интеграция Double Ratchet (прототип в ядре готов — ratchet.rs, 6aff983;
   wire-формат заголовков готов (a43102d), napi-биндинги JsRatchetState готовы;
   skip-store сделан d033eeb); сериализация состояния и биндинги save/restore (napi/UniFFI) — сделано: feature serde, персистентность сессий между запусками готова; ~~E2E для файлов/голосовых~~ — сделано
   (42e5a1d → ed9a661: гибридное шифрование, ключ файла в конверте,
   расшифровка при просмотре); ~~верификация fingerprint-кодов~~ — сделано
   (347bc9d + ec1a0de: safety number в шапке чата); идентификация
   пользователей 149-ФЗ ст. 10.1 — серверная основа сделана (эндпоинты
   POST /api/auth/phone/request-code и /phone/verify: одноразовый код в
   VerificationToken type=phone, срок 10 минут; реальный SMS-гейт/Госуслуги —
   оператору перед продом, LEGAL.md §5). ~~Secure storage приватных ключей~~ —
   сделано (3ab5cf6: expo-secure-store / Keychain / Keystore, миграция из AsyncStorage).
3. ~~Фейл-фаст валидация JWT_SECRET при старте сервера~~ — сделано (65ec99c).
4. ~~Вырезать privateKey из req.user~~ — сделано (65ec99c).
5. Подписи вебхуков (когда/если появятся реальные шлюзы).
6. Прод-инфраструктура: nginx, TLS, регулярные бэкапы (backupService есть, cron нет).
7. UI-полировка мобилки, локализация, тёмная тема.
8. Пагинация/виртуализация длинных чатов в мобильном клиенте.
9. Webhook-заглушки (п. 8.4) — при подключении реальных шлюзов.
10. Нативные клиенты и Rust-ядро — см. ROADMAP_NATIVE.md (iOS/Android native, Tauri
    desktop Windows/Linux, крипто-ядро на Rust/C++). **Этап 2 начат**: крейт medchat-core
    (3a70911 → ee76670) + джоба core-tests в CI. **Контракт-векторы DoD**: NaCl box
    (1ce9516), AES-256-GCM (e7879a7) и bcrypt (8776f7c: KAT-векторы
    OpenBSD/crypt_blowfish, bcrypt_verify ядра + нативный bcrypt сервера на
    общей фикстуре) — все три пути закрыты. **Double Ratchet: прототип готов**
    (6aff983 + d033eeb: ratchet.rs с skip-store, 13 тестов, forward secrecy + break-in
    recovery + внеочередная доставка; в клиенты не интегрирован). ~~napi-rs-биндинги
    для Node~~ — сделано (754f677 → 2bb38f2 → e411a54: src/node.rs, конверты +
    JsRatchetState, feature napi-bind — CI зелёный). ~~UniFFI для Swift/Kotlin~~ — сделано (feature uniffi-bind: src/uniffi_iface.rs,
    обёртки конвертов + bcrypt + MedRatchetState (Mutex), генерация обвязки —
    джоба uniffi-bindings; гайд подключения — docs/INTEGRATION_BINDINGS.md; склейка в Xcode/Gradle — этапы 3/4). Дальше:
    интеграция ratchet в клиенты (~~сериализация состояния + биндинги save/restore (napi/UniFFI)~~ — сделано: feature serde + JsRatchetState.save()/restore() (napi) и MedRatchetState.save()/restore() (UniFFI); осталась склейка с клиентским UI/secure storage), ~~cargo-fuzz~~ (scaffold: fuzz/ с тремя целями + джоба fuzz-smoke;
    суточный DoD-прогон — отдельный запуск по требованию), ~~бенчмарки (DoD ≥ x10
    к Node)~~ — сделано (d2db23e + f79de00: criterion + Node-зеркало + джоба
    core-bench; первый прогон 42474787549: конвертный путь 11.6–15.2x — DoD закрыт),
    ~~сборка .node-артефакта в CI + Node-интеграция юнит-тестов обёрток~~ —
    сделано (джоба napi-build: medchat-core.linux-x64-gnu.node + napi-smoke.js,
    артефакт через upload-artifact). Этап 5 начат: каркас desktop (Tauri 2,
    medchat-v2/desktop) — ядро path-депом без FFI, tauri-команды-пробы, джоба
    CI desktop-check; установщики собирает джоба desktop-bundle (matrix ubuntu .deb + AppImage / windows NSIS .exe, артефакты Actions); подписи и автоапдейт — далее.
    Этап 7 (desktop) сделан: E2E-конверты x25519-box — рабочий путь
    (e2e_get_or_create_key/e2e_seal/e2e_open в main.rs, ключ устройства в
    secure storage medchat.e2e; UI регистрирует ключ POST /api/keys, шифрует
    и расшифровывает конверты; при неполном покрытии отправка блокируется
  (без plaintext-fallback).
    Raw X25519-DH для склейки Double Ratchet экспортирован из ядра во все
    три поверхности (x25519_dh / napi x25519Dh / UniFFI): shared secret из
    identity-ключей реестра UserKey, клампинг по RFC 7748; KAT-вектор §6.1
    сверяют Rust-тесты, napi-smoke.js, swift-smoke и kotlin-smoke.
    Склейка Double Ratchet в desktop-клиенте сделана (ratchet_encrypt/
    ratchet_decrypt в main.rs: сессия с устройством собеседника, ss =
    x25519_dh(identity-ключи реестра UserKey — X3DH-lite без prekeys),
    начальная роль детерминирована сравнением keyId (лексикографически
    меньший — инициатор, без рукопожатия), ленивая инициализация,
    состояние — postcard в secure storage, аккаунт
    ratchet.<chatId>.<remoteKeyId>; UI: per-chat тумблер, plaintext
    конверта — payload {"t":"r1","k":keyId,"w":wire}, honest-fallback
    на обычный E2E при любой ошибке, входящие расшифровываются лениво,
    при неудаче — честная плашка; чат никогда не ломается). iOS-склейка сделана (фаза 3: RatchetService.ensureSession — X3DH-lite
    ss = x25519Dh от identity-ключей UserKey, роль по keyId, аккаунт
    ratchet.<chatId>.<remoteKeyId> в Keychain; ChatView — per-chat тумблер
    в UserDefaults (не секрет), payload {"t":"r1","k":keyId,"w":wire}
    внутри конверта, honest-fallback на обычный E2E, входящие
    расшифровываются лениво, при неудаче — честная плашка). RN-плашка сделана (ChatScreen:
    isRatchetPayload — честный бейдж вместо JSON-мусора, RN ratchet-сессию
    не держит; web держит — JS-порт ядра в services/ratchetService.js). Этап 7 закрыт полностью: Double Ratchet склеен во всех клиентах, кроме RN-референса — desktop (ratchet_encrypt/ratchet_decrypt), iOS
    (RatchetService.ensureSession + ChatView), Android
    (RatchetService.ensureSession: аккаунт ratchet.<chatId>.<remoteKeyId>
    в Android Keystore; MedchatApp: тумблер per-chat + ленивая
    расшифровка входящих, honest-fallback). RN — честная плашка
    (reference-клиент, без склейки). Сервер не менялся: payload
    {"t":"r1","k","w"} внутри plaintext E2E-конверта, content пуст.
    Этап 3 начат (ч.1 — инструментальная цепочка): джоба CI ios-smoke (macos-latest):
    runtime-smoke Swift-обвязки (ios/MedchatCoreSmoke.swift — зеркало napi-smoke.js
    на host-cdylib), кросс-компиляция iOS device/sim (staticlib), артефакт
    MedchatCore.xcframework; SwiftUI-каркас, Keychain-слой и склейка ratchet —
    следующие шаги; TestFlight/подписи/APNs — оператор (DESKTOP_RELEASE.md-паттерн).
    Этап 3 ч.2: каркас SwiftUI-источников ios/ (экраны, ApiService, KeychainStore,
    CryptoService, RatchetService, README_IOS.md) + typecheck в ios-smoke; сборка
    .ipa/TestFlight/подписи — оператор (README_IOS.md); склейка Double Ratchet сделана (этап 7, фаза 3: RatchetService +
    ChatView — тумблер, payload {"t":"r1","k","w"} внутри E2E-конверта,
    honest-fallback).
    Этап 4 начат (ч.1 — инструментальная цепочка): джоба CI android-smoke (ubuntu) —
    runtime-smoke Kotlin-обвязки (android/MedchatCoreSmoke.kt — зеркало napi-smoke.js,
    kotlinc 2.4.21 + JNA против host-cdylib), кросс-компиляция NDK r30 LTS (cargo-ndk,
    arm64-v8a / armeabi-v7a / x86_64) — артефакт medchat-core-android (.so jniLibs);
    каркас источников этапа 4 ч.2 сделан (ApiService / SecureStore (Android Keystore) / CryptoService / RatchetService + README_ANDROID.md; typecheck в android-smoke против android.jar, без androidx), Gradle-проект + Compose UI (ч.3) сделаны (Kotlin 2.4.21, AGP 8.5.2,
    Compose BOM, JNA 5.19.1 aar; сервисы переехали в
    app/src/main/java/medchat/android — package medchat.android, import
    uniffi.medchat_core, typecheck в android-smoke остался; новая джоба CI
    android-build запускает :app:testDebugUnitTest (Gradle 9.7.1; без assembleDebug и без APK)
    из артефактов uniffi-bindings + android-smoke; Compose-экраны
    connect/login/chats/chat — зеркало desktop-клиента, отправка E2E при
    полном покрытии ключами, honest-fallback, ratchet-payload — честная
    плашка как в RN;
    склейка Double Ratchet в Android сделана (зеркало iOS/desktop:
    per-remote сессии, роль по keyId, тумблер + ленивая расшифровка,
    honest-fallback) — этап 7 закрыт: desktop, iOS, Android; RN —
    reference-клиент с честной плашкой); Play Console и
    подписи — оператор.

## Дополнения (ноябрь 2026)

- **Тестовый сервер Android ServerMock (APK packaging disabled)** (medchat-v2/server-mock-android, отдельный
  Gradle-проект): лёгкая эмуляция MedChat API (NanoHTTPD) для проверки
  клиентов с телефона: вход с любыми данными, 2 демо-чата (один в окне
  бесплатных сообщений), история/отправка сообщений, check-free/pricing.
  Без БД, Rust-ядра, E2E-криптографии и платежей. CI выполняет только compile/unit tests для ServerMock; APK packaging отключён. Подробнее
  medchat-v2/server-mock-android/README.md.

- **Cleartext HTTP и адреса тестового сервера** (f912f38): каркасный Android-клиент
  разрешает HTTP (usesCleartextTraffic в манифесте), иначе Android 9+ режет
  подключение к тестовому серверу с ошибкой "Cleartext HTTP traffic not
  permitted". ServerMock показывает ВСЕ IPv4 с именами интерфейсов: адрес
  10.x/100.x это мобильная сеть оператора (CGNAT), с другого телефона
  недоступна; для точки доступа брать адрес 192.168.x.x.

- **Бесплатное окно нового чата: подводный камень ENUM** (коммиты 78e4ecf + 1f9d033):
  reason new_chat_window нужно добавлять СРАЗУ в ENUM freeMessageReason модели
  Message: sequelize sync() НЕ расширяет Postgres ENUM у существующей таблицы
  (Message.create падает "invalid input value for enum"), поэтому сид расширяет
  тип raw SQL (ALTER TYPE ... ADD VALUE IF NOT EXISTS, ensureEnumValue).
  Второй урок: instance.update() не перезаписывает автотаймстампы Sequelize
  (createdAt) надёжно, бэктейт тестовых данных делается raw SQL UPDATE по
  chat_id (сид пациента 2, чат test-chat-0002 старше 40 дней, иначе окно
  24ч делает платный сценарий бесплатным и ломает smoke [3]).

- **Подключение клиента к тестовому серверу (кнопки на ConnectScreen Android)**:
  «Этот телефон» подставляет http://127.0.0.1:8080 (сервер и клиент на одном
  устройстве: к собственному IP 10.x/13.x телефон по TCP сам к себе не
  подключится, будет connect timeout 15с), «Шлюз Wi-Fi» читает
  WifiManager.dhcpInfo.gateway (новое разрешение ACCESS_WIFI_STATE) и
  подставляет адрес сервера в hotspot-сети (192.168.x.x). Телефон клиента
  обязан быть в Wi-Fi точки доступа сервера, не в мобильном интернете.
  ServerMock выровнен с контрактом ApiService: /socket.io fast-fail 400,
  /api/chats отдаёт title/lastMessageText/doctor.userId/patient.userId,
  messages — pagination.total, у сообщений sender.firstName.

- **Таймаут «failed to connect to /127.0.0.1 (port 8080) after 15000ms» при
  сервере на этом же телефоне**: сервер без foreground-сервиса система
  выгружает в фоне (клиент успевает пройти /health при подключении, а вход
  после переключения приложений уже падает по таймауту). Фикс:
  ServerFGService (foreground-сервис, type specialUse) держит процесс,
  пока работает сервер. Диагностика: ApiService пишет каждый запрос в
  in-memory ApiLog (метод, URL, статус/ошибка, длительность, последние 200
  записей); кнопка «Логи» на экранах подключения/входа/чатов открывает
  журнал и копирует его в буфер одним нажатием; health() проверяет
  status=ok, чужой сервис на 8080 больше не считается «сервером»;
  в приложении сервера адреса (вместе с портом) копируются нажатием на
  строку, журнал копируется кнопкой «Скопировать». Спиннеры загрузки на
  кнопках «Подключиться»/«Войти».

## Текущий статус и обязательные оговорки (10 ноября 2026)

Этот блок актуальнее исторических описаний этапов выше. Перед любым релизом сверяй фактический CI и GitHub Releases.

### Проверенное состояние репозитория
- Серверный runtime: Node.js 26 LTS (минимум 26.14); Express 5; Multer 2.5; native crypto.randomUUID (пакет uuid удалён); Jest 30 / Supertest 7. Переход на Node 26 LTS (полная модернизация #57), Jest/Supertest (#30), Multer (#37), исправление retention (#36) и ядра 2.0.1 (#26) влиты.
- Rust core, N-API, UniFFI, Android Kotlin smoke/type-check, iOS Swift smoke/xcframework,
  Tauri desktop bundles и web build проверяются в CI. APK packaging отключён во всех CI/release workflows; Android проходит только smoke + compile/unit tests.
  iOS TestFlight/IPA и Android APK не собираются в CI и не подписываются.
- CI теперь должен работать с `contents: read`; диагностические логи загружаются Actions Artifacts на 7 дней, не коммитятся в main (#39).
- PR #40 исправляет local Docker Compose, добавляет Dockerfile для web, ограничивает порты баз/кэша/S3 localhost'ом, заменяет удалённый MinIO image на закреплённый PGSTY SILO и добавляет docs/FIRST_TEST_RUN.md. До merge и зелёного нового Compose smoke job считать изменения незавершёнными.
- Массовые Dependabot PR #23/#34 и rand_core PR #25 закрыты без merge. Не вливать их повторно целиком. Зависимости обновлять малыми PR с проверкой совместимости.
- Текущий тестовый релиз v0.0.1-alpha содержит приложение версии 2.0.1, но APK/Windows installer — unsigned/debug. На GitHub release объект пока помечен как обычный release, а не prerelease; не путать наличие тега alpha с production-ready публикацией.

### Ограничения безопасности, которые нельзя скрывать
- Отправка fail-closed (закрыто): клиенты (mobile, web, Android, iOS, desktop) не отправляют plaintext при отсутствии ключа у участника, а показывают «У собеседника нет ключа шифрования, сообщение не отправлено» (для файлов и голосовых так же, mobile). Сервер: `E2E_REQUIRED` включён по умолчанию (выкл. только при `NODE_ENV=test` или явном `false`), plaintext text/audio/file/image/video отклоняется кодом `E2E_REQUIRED`. Гость по QR регистрирует свой ключ сразу после `/api/guest/join` (web, desktop); до этого врач не может ему писать. Старые plaintext-сообщения в истории читаются. Не проверено: сборка Android/iOS/desktop, E2E-отправка файлов на web/Android/iOS/desktop (в этих клиентах её нет).
- Ratchet bootstrap сейчас описан как X3DH-lite без prekeys: общий секрет получается из долгосрочных identity keys UserKey. Не называть реализацию эквивалентом Signal/X3DH и не обещать полную forward secrecy до независимого криптографического аудита и проверки протокола.
- Web хранит зашифрованную запись приватного E2E-ключа в IndexedDB; wrapping key
  также находится в IndexedDB. Это браузерный компромисс и требует отдельной
  оценки, он не эквивалентен аппаратному Keychain/Keystore.
- Android debug manifest разрешает cleartext HTTP для локальных тестов. Не выставлять такой клиент в публичный интернет; release-профиль должен использовать HTTPS и ограничить cleartext.
- SMS-проверка — только серверная основа/devCode, реальный SMS/Госуслуги не подключены. Платежи — тестовый баланс; webhook handlers — заглушки. Подпись e-рецепта в приложении не означает квалифицированную/юридически значимую электронную подпись.
- Внешний pentest/криптографический аудит, ФСТЭК-аттестация и юридическое подтверждение соответствия не проводились. LEGAL.md — технический checklist, не юридическое заключение.
- Бесплатные/public demo-хостинги допустимы только с синтетическими данными. Для целевого запуска в РФ до обработки данных определить российскую локализацию и юридическую модель.

### Путь к первому тесту
- Начинать с docs/FIRST_TEST_RUN.md: основной путь — Docker Compose на Windows + синтетические тестовые аккаунты + Android-клиент по LAN IP; ServerMock в CI проверяется без APK и не публикуется.
- Для первого полного теста не покупать домен/VPS: localhost + Wi-Fi LAN достаточно. Не открывать наружу PostgreSQL/Redis/S3/MinIO Console; API порт на LAN открывать только в частной Wi-Fi сети и только для синтетических данных.
- Перед любым публичным staging deployment отдельная задача: TLS, секреты, резервное копирование PostgreSQL И object storage, restore drill, мониторинг, firewall, домен и регион размещения.

---

*Документ поддерживай актуальным при крупных изменениях: он — первое, что читает
следующий ИИ-агент (или человек) перед продолжением работы.*


## Дополнение — 10 ноября 2026: обратная связь первого Android smoke-теста

Тестировался не замороженный React Native reference-клиент, а отдельный нативный Android-клиент на Kotlin/Jetpack Compose из `android/app`, подключённый к отдельному Android ServerMock из `server-mock-android` на том же устройстве. ServerMock содержит два фиктивных чата; это не настоящая БД и не полноценный backend.

Зафиксированные замечания владельца после ручного теста:
- загрузчик слишком мал на планшете и перемещался сверху вниз с резким падением в конце;
- в карточке чата отображалось только имя врача без специальности;
- не хватало свайпа назад, настроек, сброса/смены сервера;
- русский текст отображался вопросительными знаками;
- владелец увидел отправленное сообщение в двух демо-чатах, хотя тестировал один чат на одном устройстве;
- QR-приглашения: серверный invite-flow реализован; в Android Compose есть
  создание QR, сканирование камерой, выбор фото QR из галереи и нативный
  гостевой экран. Полный сценарий прогнан на эмуляторе; физическое устройство
  всё ещё желательно для проверки камеры. Автоматического переноса приватных
  ключей между устройствами нет: есть ручной бэкап ключа (`/keys/backup`) и
  импорт в веб-настройках; гостевой аккаунт переносится токеном `/guest/transfer`.

### Android UX / ServerMock: актуальный статус ветки PR #51

- Compose показывает имя врача и специальность в списке чатов и шапке переписки.
- Android-врач может создать серверное одноразовое QR-приглашение, показать QR, скопировать/поделиться ссылкой; обновление приглашения отзывает предыдущую ссылку.
- Android-пациент сканирует QR камерой, выбирает фото QR из галереи или открывает
  ссылку — приглашение открывается нативным гостевым экраном в приложении:
  превью врача и клиники, согласие 152-ФЗ, имя, затем гостевой чат. Веб `/connect`
  остаётся альтернативой. Гостевой аккаунт переносится на другое устройство
  одноразовым токеном (`/guest/transfer`), история продолжается.
- MockServer хранит сообщения в потокобезопасном хранилище, разделённом по chatId. JVM-тесты проверяют отсутствие пересечения историй, независимое обновление и конкурентную запись; отдельный исходник standalone ServerMock синхронизирован с тем же контрактом.
- Compose использует epoch выбранного чата, чтобы поздние ответы от предыдущего запроса не заменяли активную переписку.
- Реальный E2E обмен между двумя физическими Android-устройствами, проверка invite/consent на устройстве и диагностический лог реального POST требуют ручного smoke-теста. Store-level unit tests не заменяют его.
- Безопасный перенос истории и приватных ключей между устройствами намеренно не реализован. Нельзя добавлять такую кнопку до отдельного протокола восстановления/передачи ключей, threat model и независимого review; plaintext export private keys запрещён.
Для тестового хостинга в РФ добавлен `docs/dock/TEST_HOSTING_RU.md`: локальный запуск остаётся бесплатным и предпочтительным; VPS-ориентиры указаны с датой и источниками, только для синтетических данных.


## Дополнение — 29 декабря 2026: актуальная карта модулей и проверок

### Серверные маршруты (кроме перечисленных выше)

`server/src/routes/` содержит 32 файла; новые модули:

- `ai.js` — `/api/ai/models`, `/chat-summary` (явное согласие), `/transcribe`,
  `/prescription-draft` (без автоподписи); трассы — `services/aiTrace.js`.
- `vitals.js` — `/api/vitals` (список/создание/импорт/сводка/удаление),
  `controllers/vitalsController.js`, `services/rpmService.js`.
- `waitingRoom.js` — `/api/waiting-room` (join/my/queue/call/status),
  `services/triageService.js` (правило-based триаж).
- `insurance.js` — `/api/insurance-claims` (list/create/get/review),
  переходы `submitted → in_review → approved/rejected → paid`.
- `fhir.js` — `/api/fhir/metadata`, `/api/fhir/Patient/:id/$everything`.
- `mls.js` — `/api/mls` (key-packages, groups, messages, ack); только полный
  аккаунт (`requireFullAccount`).
- `devices.js` — `/api/devices` (POST регистрация push-токена, DELETE);
  `services/expoPushService.js` отправляет через Expo Push API и деактивирует
  невалидные токены; один push-токен активен только у одного пользователя.
- `devicePairing.js` — `/api/devices/pairing` (сессии привязки, публичные
  claim/poll/exchange/preview, transfer-report «перенесено / осталось»).
- `notifications.js` — `/api/notifications` (список, unread-count,
  mark-all-read, send-test, read, delete).
- `partner.js` / `partnerKeys.js` — партнёрский API по ключам (scope `read`)
  и управление ключами (сырой ключ выдаётся один раз).
- `paymentGateway.js` — `/api/payments/gateway/providers`, `/checkout`.
- `trace.js` — `/api/trace/events` (приём/выборка журнала, полный аккаунт).
- `backups.js` — экспорт/импорт/авто/очистка/проверка пароля, настройки,
  CRUD, download, restore.
- `files.js` — кроме обычных загрузок: MCF2 chunked (`POST /chunked`,
  `PUT /:id/chunks/:index`, `POST /:id/chunks/complete`, `GET /:id/chunks[/:index]`),
  `POST /:id/ack`, metadata/preview.
- `messages.js` — `POST /relay/sweep`, `POST /:id/ack`,
  `POST /:id/delete-everywhere`, `POST /deletions/pending`,
  `POST /deletions/:id/ack`, поиск/флаги/непрочитанные.
- `chats.js` — группы (`POST /group`), участники, `POST /:id/olm-claim`,
  приглашения (`POST /invites`), слияние (`POST /:id/merge`), настройки,
  `POST /:id/message-status`.
- `keys.js` — Olm-ключи (`POST /olm`, `GET /olm/:keyId/otk-count`),
  шифрованные бэкапы ключей (`/backup`) и верификации.
- `users.js` — региональные политики (`/me/regional-policy`,
  `/me/jurisdiction-confirm`), soft-delete (`DELETE /me`, `DELETE /:id`),
  роли (`PUT /:id/role`, `/:id/status`).
- Дополнительные действия: приёмы (calendar/statistics/confirm/cancel/
  reschedule/complete), рецепты (sign/cancel/fulfill/pdf/print/send),
  напоминания (complete/cancel/send-test/statistics), отзывы (respond/
  like/dislike/approve/reject/publish), клиники (admin, guest-invites,
  invite-doctor, verify, statistics, settings), врачи (me/profile,
  me/settings, online, working-hours, patients, public-key,
  encryption-keys), пациенты (medical-info, files, public-key,
  encryption-keys).

### Клиентские модули

- `web/src/services/envelopeV3.mjs` — конверт v3 (классический и гибридный
  X25519+ML-KEM-768), зеркало `mobile/modules/medcore-crypto/src/envelopeV3.mjs`
  и `core/src/pq_envelope.rs`; кросс-языковые векторы в `core/test-vectors/`.
- `web/src/services/bluetoothProtocol.js` — BLE только для обнаружения и
  спаривания (6-значный SAS); `mobile/modules/loomed-direct/src/directProtocol.js`
  — QR `medchat-direct://v1?k=&h=&s=` и uint64 big-endian; `chunkedFile.mjs` —
  возобновляемая MCF2-передача.
- `web/src/services/mlsClient.mjs`, `mlsChat.mjs`, `mobile/src/services/mlsChat.js`
  — MLS (RFC 9420) поверх `/api/mls`.
- `mobile/src/services/transferService.js`, `directTransfer.js` — перенос
  истории/файлов; отчёт переноса хранится на сервере (devicePairing).
- `mobile/src/services/directTransfer.js` — Wi-Fi Direct / MultipeerConnectivity;
  BLE GATT и relay-fallback для прямого переноса в мобильном клиенте не
  реализованы (см. `LOOMED_COMPLETION_MATRIX.md`).

### Проверки (локально, 29.12.2026)

- `cd medchat-v2/server && npm test -- --ci --runInBand` — 84 набора,
  901 тест pass, 9 skipped (PG-тесты без живой БД), 1 набор skipped.
- `cd medchat-v2/web && node --test scripts/*.test.mjs` — проходят, включая
  `bluetooth.test.mjs`, `envelopeV3.test.mjs`, `mcf2Transfer.test.mjs`,
  `fileCrypto.test.mjs`.
- `node --test medchat-v2/mobile/modules/loomed-direct/src/__tests__/directProtocol.test.mjs`
  — 7/7; `medcore-crypto` (`envelopeV3`, `crypto`, `fileCrypto`, `v3Chat`) —
  30/30 (через web `node_modules` для `@noble/*`).
- `python3 -m unittest medchat-v2/deploy/tests/test_validate_minio_archive.py`
  — 9/9.
- Rust `pq-envelope`: юнит-тесты не компилируются из-за несовместимой пары
  `ml-kem 0.2.1` / `kem 0.3.0` (нужен пин `kem` или апгрейд `ml-kem`);
  JS-сторона сверена с Rust-векторами `envelope_v3.json`.
- Не проверено локально: сборки Android/iOS/desktop, реальный FCM/APNs
  (нет ключей), staging-контур (нет хостинга), физические устройства.

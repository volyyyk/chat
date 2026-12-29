# Архитектура MedChat v2.0

## Обзор

```
 Пациент (mobile)   Врач (mobile+web)   Админ клиники (web)
        \                |                  /
         \               |                 /
          (HTTPS/WSS, TLS 1.2+)
                    |
        [ API Gateway: Express ]
        [ WebSocket: Socket.IO ]
                    |
   +----------------+----------------+
   |   Business logic (services)    |
   | auth, chat, file, payment,     |
   | backup, notification, cleanup  |
   +----------------+----------------+
   |     PostgreSQL    Redis    MinIO|
   +--------------------------------+
```

## Компоненты

### Сервер (medchat-v2/server)
- **Routes**: auth, users, clinics, doctors, patients, chats, messages,
  files, payments, transactions, backups, specialties, reviews,
  appointments, eprescriptions, reminders, webhooks, а также декабрьские
  модули — `ai`, `vitals`, `waitingRoom`, `insurance`, `fhir`, `mls`,
  `devices`, `devicePairing`, `notifications`, `partner`, `partnerKeys`,
  `paymentGateway`, `trace`.
- **Middleware**: authenticate/authorize (роли), guestScope (полный аккаунт
  vs гость), validation (Joi), rateLimiter (Redis, отдельные лимитеры
  sync/guest/auth), partnerAuth (API-ключи с правами), upload
  (multer → MinIO), regional policy, errorHandler.
- **Services**: authService (JWT+refresh, bcrypt), cryptoService
  (X25519 ECDH + XChaCha20-Poly1305), paymentService и balanceService
  (тестовый баланс, разделение 80/20 врач/клиника), fileCleanupService
  (автоудаление файлов через 3 дня), chunkedFileService (MCF2-чанки),
  notificationService + expoPushService (Expo Push API, деактивация
  невалидных токенов), backupService, aiService/aiTrace,
  prescriptionDraftService, rpmService, triageService, mlsRelayService,
  regional/policyEngine, callSignaling, retention-очистки.
- **Realtime**: Socket.IO, комнаты user/clinic/chat, typing, read,
  сигналинг звонков (WebRTC offer/answer/ICE через сервер).
- **Доставка**: `MessageDelivery` учитывает доставку по адресатам и
  устройствам; relay-строки удаляются жёстко после ACK/истечения;
  удаление «везде» подписывается ключом отправителя; ACK — после
  надёжной записи на устройстве.

### Мобильное приложение (medchat-v2/mobile, Expo)
- Экраны: Splash, ModeSelection, PatientSetup (QR), AddChat (сканер
  QR + ручной код), ChatList (поиск, QR, настройки), Chat, DoctorInfo,
  Payment (тестовый баланс), PatientFiles (сортировка время/название),
  Consent (152-ФЗ), Backup (облачные копии с паролем), Settings,
  DoctorLogin/Register (код клиники + подтверждение клиникой).
- Локальное хранение: SQLite (expo-sqlite) + AsyncStorage.

### Веб-кабинет (medchat-v2/web, React 19 + Vite 8)
- Вход: логин + пароль + код клиники; регистрация врача (аккаунт
  активируется после подтверждения клиникой, иначе сообщение
  «обратитесь к руководству клиники»).
- Дашборд, чаты (Socket.IO), файлы (сортировка/поиск/загрузка),
  настройки (профиль, тарифы, удобное время, бэкапы с паролем,
  экспорт/импорт локально, смена пароля).

## Поток обмена ключами

1. При регистрации/входе клиент генерирует пару X25519.
2. Открытые ключи участников чата обмениваются через сервер.
3. Общий секрет ECDH → ключ шифрования (SHA-256).
4. Сообщения шифруются XChaCha20-Poly1305 на устройстве; сервер видит
   только шифротекст и метаданные доставки.

## Платежи (тестовый режим)

- Бесплатное окно: N дней после последнего приема (по умолчанию 30).
- После окна: цена за сообщение (по умолчанию 50 ₽), распределение
  80% врачу / 20% клинике.
- Пакеты: 10/50/100 сообщений и безлимит на месяц.
- Все операции — через тестовый баланс; реальные шлюзы отключены.

## Шифрование и протоколы

- **Конверт v3** (`core/src/pq_envelope.rs`, зеркала
  `web/src/services/envelopeV3.mjs` и
  `mobile/modules/medcore-crypto/src/envelopeV3.mjs`): Ed25519-подпись
  и XChaCha20-Poly1305 с каноническим AAD; опциональный гибридный режим
  X25519 + ML-KEM-768 (wire-версия 1, `pqct = [1][epk][ct]`, HKDF-SHA256
  с info `medchat/envelope/v3`). Классический конверт не открывается
  получателем с PQ-ключом (защита от downgrade).
- **Olm v1** (водоземак через UniFFI в Android/iOS/десктопе и
  JS-реализация в `medchat-v2/web/src/services/olm*`): account/session
  pickle шифруется мастер-ключом устройства fail-closed; one-time keys
  выдаются через `/api/chats/:id/olm-claim`; бэкап ключей — только
  шифрованный (`/api/keys/backup`).
- **MLS** (RFC 9420, `web/src/services/mlsClient.mjs`, `mlsChat.mjs`):
  клиентская реализация + непрозрачный релей `/api/mls`; KeyPackage,
  группы, сообщения по epoch и ACK.
- **Прямой перенос** между устройствами: QR
  `medchat-direct://v1?k=<key>&h=<sha512>&s=<bytes>`, BLE только для
  обнаружения/спаривания (6-значный SAS), сами данные — по relay с
  chunked resume; отчёт «перенесено / осталось» —
  `/api/devices/pairing/sessions/:id/transfer-report`.
- **Файлы**: MCF2-чанки с возобновляемой загрузкой, шифрование на
  клиенте, ACK доставки; relay-манифест не раскрывает содержимое.

## Клинические и вспомогательные модули

- **ИИ** (`/api/ai`): сводка чата только с явным согласием, черновики
  рецептов без автоподписи, расшифровка аудио; трассы пишутся в
  `/api/trace`.
- **RPM** (`/api/vitals`): ручные измерения и импорт носимых устройств,
  сводки; доступ только к своим/своим пациентам.
- **Виртуальная приёмная** (`/api/waiting-room`): очередь с
  правило-based триажем, вызовы и переходы статусов для staff.
- **Страховые случаи** (`/api/insurance-claims`): заявки пациентов,
  явные переходы статусов для staff.
- **FHIR R4** (`/api/fhir`, партнёрский `/api/partner`): экспорт
  Patient/$everything, API-ключи с областью видимости.
- **Push** (`/api/devices`, `/api/notifications`): Expo Push API; один
  push-токен активен только у одного пользователя; невалидные токены
  деактивируются.
- **Региональные политики** (`src/regional/policyEngine.js`): проверка
  юрисдикции/retention в чувствительных контроллерах.

## Хранение данных

- PostgreSQL (РФ): учетные записи, чаты, метаданные, транзакции.
- MinIO: файлы (TTL 3 дня для загрузок врача), зашифрованные бэкапы.
- Redis: сессии, rate limiting, кэш.
- Устройства: локальная история (SQLite), ключи шифрования в защищённом
  хранилище ОС (Keychain/Keystore/SecureStore).

## Проверка

- Сервер: `cd medchat-v2/server && npm test` — Jest (unit + интеграционные
  маршруты с замоканной БД) и `npm run lint`.
- Веб: `cd medchat-v2/web && npm test` (node --test) и `npm run build`.
- Мобильные модули: `node --test` для `loomed-direct` и
  `medcore-crypto` (Olm/MCF2/конверт v3), компонентные контрактные тесты
  в `mobile/src/**/*.contract.test.mjs`.
- Rust: `cargo test --manifest-path medchat-v2/core/Cargo.toml` (Olm,
  конверт, файловый крипто); кросс-языковые векторы —
  `core/test-vectors/*.json`.

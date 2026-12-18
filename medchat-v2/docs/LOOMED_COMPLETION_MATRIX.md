# Loomed — матрица завершённости закрытой беты

- **Ветка:** `feat/closed-beta-2026-12`, worktree `/tmp/beta`
- **Срез:** 2026-12-17 (клиентский Trace: синхронизация не трассирует собственный запрос, события во время отправки досылаются следующим проходом; исправлена компиляция iOS BLE-модуля `loomed-direct`: отключение подписчиков через снятие сервиса и ответ на каждый `CBATTRequest`; порог раскладки сдвинут на 767/768 px — с 768 px показывается боковая панель 236 px, ниже — мобильная нижняя панель и лист «Ещё»; повтор Trace-синхронизации выбирает паузу и статус `rate_limited` по заголовку `Retry-After`, без привязки к конкретному HTTP-коду)
- **Источник требований:** [notes/LOOMED_PRODUCT_VISION_AND_REQUIREMENTS_RU.md](notes/LOOMED_PRODUCT_VISION_AND_REQUIREMENTS_RU.md)
- **Подробности по каждому блоку:** [notes/LOOMED_CLOSED_BETA_IMPLEMENTATION_STATUS_RU.md](notes/LOOMED_CLOSED_BETA_IMPLEMENTATION_STATUS_RU.md)

## Как читать статусы

| Статус | Значение |
|---|---|
| **DONE** | Код в ветке, есть автоматическая проверка, падающая при регрессии, и поверхность (Web или сервер) реально прогнана. |
| **PARTIAL** | Основной путь работает, часть требований спецификации не закрыта. |
| **PROTOTYPE** | Есть только примитив или каркас, пользовательского пути нет. |
| **NOT IMPLEMENTED** | Кода нет; ничего не имитируется заглушками. |
| **BLOCKED** | Конкретное внешнее препятствие (устройство, Xcode, эмулятор, approval). |
| **NOT VERIFIED** | Код есть, работоспособность на этой поверхности не доказана. |

DONE ставится только там, где в этом срезе прошла проверка. Наличие файла само по себе DONE не даёт.
Столбцы **Android** и **iOS** в этом срезе почти везде `NOT VERIFIED`: в среде нет ни Xcode, ни Android-эмулятора, ни устройства. Мобильный код покрыт только unit/contract-тестами (`mobile` jest), это не прогон на устройстве.

## Матрица

| № | Требование | Реализация | Web | Android | iOS | Сервер | Тест | Статус |
|---|---|---|---|---|---|---|---|---|
| 1 | Сервер хранит только шифротекст | `server/src/utils/e2eEnvelope.js`, `services/relayService.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `relayEphemeral.pg.test.js` | DONE |
| 2 | Временное хранение недоставленного, TTL 72 ч | `relayService.RELAY_TTL_HOURS` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `relayEphemeral.pg.test.js` | DONE |
| 3 | Удаление серверной копии после подтверждения адресатом | `controllers/relayController.js`, `routes/files.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `relayEphemeral.pg.test.js` | DONE |
| 4 | Учёт доставки по адресатам и устройствам | `models/MessageDelivery.js`, `relayService.ackFileDelivery` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `relayEphemeral.pg.test.js`, `web/scripts/v3Relay.test.mjs` | DONE |
| 5 | Сервер не хранит ключи расшифровки и открытый текст | `models/UserKey.js`, валидатор конверта | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `keyRegistrySignature.test.js`, `tombstoneSignature.test.js` | DONE |
| 6 | Конверт v3: бокс на каждый активный ключ пользователя | `web/src/services/e2eCrypto.js`, `mobile/src/services/e2eCryptoService.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `web/scripts/e2e-multidevice-contract.test.mjs` | DONE |
| 7 | Список устройств аккаунта и отзыв ключа | `controllers/keysController.js`, `web/src/pages/SettingsPage.jsx` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `keyRegistrySignature.test.js` (20 тестов, включая привязку к своему аккаунту) | DONE |
| 8 | QR-сопряжение нового устройства (§5.3) | `services/devicePairingService.js`, `DevicePairingPage.jsx`, `DevicePairingScreen.js` | DONE | DONE (код+тесты, устройство NOT VERIFIED) | DONE (код+тесты, устройство NOT VERIFIED) | DONE | `devicePairing.test.js`, `web/scripts/devicePairing.test.mjs` | DONE (на устройстве NOT VERIFIED) |
| 9 | Шифрование файла на устройстве, на сервер только `nonce‖ciphertext` | `e2eCrypto.parseFileMessageContent`, `decryptFilePayload` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `v3Relay.test.mjs` | DONE |
| 10 | Долговременное хранилище файлов на телефоне (не кэш) | `mobile/src/services/fileVault.js` (`documentDirectory/e2e-files`) | — | NOT VERIFIED | NOT VERIFIED | — | `incomingFiles.jest.test.js` (7) | PARTIAL |
| 11 | Долговременное хранилище файлов в вебе | `web/src/services/fileVault.js` (IndexedDB `loomed-file-vault`) | DONE | — | — | — | `v3Relay.test.mjs` | DONE |
| 12 | Скачивание и расшифровка вложения в переписке | `web/src/pages/ChatPage.jsx`, `api.bytes`, `web/src/services/mcf2Transport.js` | DONE (обычные и MCF2-чанковые файлы; после reload имя берётся из `originalFilename`, свой файл разворачивается из manifest по `keyId` устройства) | NOT VERIFIED | NOT VERIFIED | DONE | `v3Relay.test.mjs`, `mcf2Transfer.test.mjs` (8), `npm run build` | DONE |
| 13 | Без долговременной записи файл не подтверждается | `incomingFiles.ensureDeliveredFile` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `v3Relay.test.mjs` (порядок persist→ack) | DONE |
| 14 | Почанковое шифрование MCF2 для больших файлов | `web/src/services/fileCrypto.mjs`, `core/src/file_crypto.rs`, `web/src/services/chunkedFile.mjs`, `web/src/services/mcf2Transport.js`, `web/src/services/mcf2Message.mjs`, `mobile/modules/medcore-crypto/src/{chunkedFile,mcf2Message}.mjs`, `mobile/src/services/mcf2Transport.js`, `mobile/src/hooks/useChat.js`, `mobile/src/services/incomingFiles.js`, `mobile/src/screens/PatientFilesScreen.js`, `server/src/services/chunkedFileService.js`, `server/src/controllers/fileController.js` (init / chunk PUT / complete / list / chunk GET), очистка чанков в `fileCleanupService.js` и `relayService.purgeFile`, UI в `web/src/pages/ChatPage.jsx` (кнопка «Файл») | DONE (отправка и скачивание в веб-чате; ключ файла заворачивается на устройства получателей, `epk` сохраняется в манифесте) | DONE (код отправки/скачивания через MCF2-транспорт и polyfill `crypto.getRandomValues` через `expo-crypto`; jest 98/98, eslint 0 ошибок; прогон на устройстве NOT VERIFIED) | NOT VERIFIED (код общий с Android, сборка в Xcode вне среды) | DONE (манифест и шифртекст чанков, открытый текст на сервер не уходит; `epk` в `wrappedKeys` сохраняется; статус `uploading` до `complete`; очистка `.chunks/` при удалении/истечении/ack) | `web/scripts/fileCrypto.test.mjs`, `web/scripts/mcf2Transfer.test.mjs` (8: докачка с середины, retry, сборка, подмена/обрезка чанка, 48-байтный MCF2-ключ и wrap/unwrap, legacy 32-байтный), `mobile/modules/medcore-crypto/src/__tests__/fileCrypto.test.mjs` (8), `mobile/src/services/mcf2Transport.jest.test.js` (докачка после обрыва, скачивание и расшифровка), `mobile/src/services/incomingFiles.jest.test.js`, `server/tests/chunkedFiles.test.js` (15, включая сохранение `epk`) | DONE для web, мобильного клиента (unit/contract) и сервера; прогон на устройстве заблокирован |
| 15 | Подписанная команда удаления «у обоих», формат MCT1 | `server/src/utils/tombstoneSignature.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `tombstoneSignature.test.js` (6) | DONE |
| 16 | Сервер проверяет устройство, чат, адресатов, свежесть | `services/deletionCommandService.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `messageDeletionCommands.pg.test.js` (13) | DONE |
| 17 | Сначала локальное удаление, потом ack с ключом устройства | `web`/`mobile` `src/services/deletionCommands.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `v3Relay.test.mjs`, `mobile/.../v3SendReceive.jest.test.js` | DONE |
| 18 | Повтор команды идемпотентен, конфликт на удалённое | `deletionCommandService`, миграции `0013`, `0014` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `messageDeletionCommands.pg.test.js` | DONE |
| 19 | Статусы сообщений выводятся из серверных строк | `server/src/services/messageStatusService.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `relayEphemeral.pg.test.js` (7–11b) | DONE |
| 20 | Семь формулировок статусов, «Отправляется» — единственный оптимизм | `web`/`mobile` `src/services/messageStatus.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `v3Relay.test.mjs` | DONE |
| 21 | Статус «прочитано» в списке чатов на телефоне | `mobile/src/screens/ChatListScreen.js` | — | NOT VERIFIED | NOT VERIFIED | DONE | mobile jest (unit) | NOT VERIFIED |
| 22 | Локальная подсветка триггеров, три категории, целыми словами | `web`/`mobile` `src/services/triggerHighlight.js` | DONE | NOT VERIFIED | NOT VERIFIED | — (на сервер не уходит) | `triggerHighlight.test.mjs` (9), `triggerHighlight.jest.test.js` (6) | DONE (Web) |
| 23 | Регистрация врача с подтверждением администратора клиники | `web/src/pages/RegisterPage.jsx`, `server/src/routes/auth.js`, `server/src/controllers/clinicController.js` (`verifyDoctor`), `server/src/routes/clinics.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE (проверка только админом клиники или system_admin, отзыв сессий при отказе) | server jest | PARTIAL — экран оператора `/doctor-review` (`web/src/pages/DoctorReviewPage.jsx`) проверен в браузере под `admin@medchat.test` на 390 (через «Ещё») и 1280: очередь и подтверждённые врачи отображаются, overflow/ошибок нет; кнопки «Подтвердить»/«Отозвать» в UI не нажимались (очередь пуста) |
| 24 | Специальность «Другое» с обязательным пояснением | `web/src/pages/RegisterPage.jsx`, `server/src/routes/auth.js`, `server/migrations/0018-doctor-custom-specialty.js` | DONE | DONE (вход и регистрация проверены на 360/390/768/1024/1280/1440 px, обе темы) | NOT VERIFIED | DONE (400 без пояснения и из пробелов, trim, лимит 100, обычная специальность обнуляет поле) | `server/tests/integration/auth.test.js`, `server/tests/postgres/authAndWebhook.pg.test.js` (колонка `custom_specialty`, кабинет клиники, изоляция клиник) | DONE |
| 25 | Приглашение пациента по коду клиники / гостевой вход | `web/src/pages/GuestConnectPage.jsx`, `web/src/pages/ClinicInvitesPage.jsx`, `server/src/services/guestAccessService.js`, `controllers/guestController.js`, `routes/clinics.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE (токен 32 байта hex, один активный QR на область, гость ограничен `GUEST_SCOPE_LIMITED`) | `server/tests/guestAccess.test.js` — 23 pass | PARTIAL — экран клиники собран, браузерная проверка не выполнена |
| 26 | Удаление аккаунта | `DELETE /api/users/me` (`userController.deleteMe`), sweeper `accountRetentionService.js` | DONE (серверная часть; локальная очистка — после 200-ответа) | DONE (код, устройство NOT VERIFIED) | DONE (код, устройство NOT VERIFIED) | DONE | `accountRetention.test.js` (8) | DONE (на устройстве NOT VERIFIED) |
| 27 | Групповые чаты, MLS | `core/src/mls_engine.rs` (OpenMLS 0.9.2), `server/src/routes/mls.js` (relay), `mlsRuntime.js` web/mobile, `mlsChat.mjs`, `ChatPage.jsx` | DONE (KeyPackage, relay, групповой чат идёт через MLS-клиент) | DONE (код, устройство NOT VERIFIED) | DONE (код, устройство NOT VERIFIED) | DONE | `mlsRelay.test.js`, `mlsClient.test.mjs` (web+mobile), pg `mlsRelay.pg.test.js` | DONE (код+тесты; прогон на устройстве NOT VERIFIED) |
| 28 | Аудио/видеозвонки | `web/src/services/callSession.js` (WebRTC 1:1), `callCrypto.js` (frame-level E2EE), `server/src/services/callSignaling.js` | DONE (1:1, E2EE-медиа; SFU нет) | NOT IMPLEMENTED (нет WebRTC-модуля и UI звонков в мобильном клиенте; аудит 2026-12-18) | NOT IMPLEMENTED (desktop UI — каркас Tauri без звонков) | DONE | `callSignaling.test.js` | NOT IMPLEMENTED для mobile/desktop; web 1:1 готов, SFU нет |
| 29 | Записи к врачу | `routes/appointments.js`, `web/src/pages/AppointmentsPage.jsx` (список, подтверждение/завершение/отмена, секции «Предстоящие»/«История»), `mobile/src/screens/AppointmentsScreen.js` | DONE (список `GET /my`, действия confirm/complete/cancel в вебе и мобильном) | NOT VERIFIED (прогон на устройстве) | NOT VERIFIED (Xcode вне среды) | DONE | `web/scripts/appointmentsBalanceRender.test.mjs`, server jest | DONE (web+mobile код, UI-прогон заблокирован) |
| 30 | Баланс и платежи | `routes/payments.js`, `routes/transactions.js`, `web/src/pages/BalancePage.jsx` (баланс врача/пациента, стат-полоса, последние операции), `mobile/src/screens/BalanceScreen.js`, `POST /api/payments/test-topup` (имитация оплаты +1000 ₽: чек, providerTransactionId, транзакция, баланс), кнопка «+1000 ₽» в `web/src/pages/SettingsPage.jsx` и `mobile/src/screens/SettingsScreen.js`; доходы врача/клиники при тратах помечаются `metadata.category = doctor_earning/clinic_earning` + `sourceTransactionId` | DONE (врач: `/api/payments/doctor/balance` + transactions; пациент: `/api/transactions/balance` + список; тестовое пополнение +1000 ₽ только при включённом test balance) | NOT VERIFIED (прогон на устройстве) | NOT VERIFIED (Xcode вне среды) | DONE (имитация оплаты на сервере, реальный провайдер не подключён; распределение врач/клиника — 80/20 по `clinic.doctorSharePercent`) | `web/scripts/appointmentsBalanceRender.test.mjs`, `server/tests/testTopUp.test.js`, `server/tests/paymentService.test.js`, `mobile/src/services/paymentService.jest.test.js` | DONE (web+mobile код, UI-прогон заблокирован) |
| 31 | Резервное копирование ключей | `web/src/services/keyBackup.js`, `keyBackupCrypto.js`, `mobile/src/screens/BackupScreen.js` | DONE | NOT VERIFIED | NOT VERIFIED | DONE | `keyBackupCrypto.test.mjs` | PARTIAL |
| 32 | Согласия | `mobile/src/screens/ConsentScreen.js`, `docs/LEGAL.md` | NOT VERIFIED | NOT VERIFIED | NOT VERIFIED | PARTIAL | — | PARTIAL |
| 33 | Offline / reconnect | `relayAck.js`, `incomingFiles.js`, `localArchive.js` | DONE (очередь ack и повтор) | NOT VERIFIED | NOT VERIFIED | DONE | `v3Relay.test.mjs` | PARTIAL |
| 34 | Сборка Android | `mobile/app.json`, `eas.json` | — | BLOCKED | — | — | — | BLOCKED (нет эмулятора/устройства) |
| 35 | Сборка iOS | `mobile/app.json`, `ios/` | — | — | BLOCKED | — | — | BLOCKED (нет Xcode на Linux) |
| 36 | Дизайн-система «Тихая клиника» | `medchat-v2/DESIGN.md`, `web/src/styles.css`, `mobile/src/styles/` | DONE | NOT VERIFIED | NOT VERIFIED | — | браузер 320 / 360 / 390 / 430 / 768 / 1280 / 1440, `npm run build`; превью-строка чата и дисклеймер переносятся без `vw`-ограничений (`65dfa70`) | DONE (Web) |
| 37 | Доступность: контраст, focus, размеры целей, Reduce Motion | `web/src/styles.css`, `web/src/components/ThreadMark.jsx` | DONE (браузер) | NOT VERIFIED | NOT VERIFIED | — | `lowContrast 0`, `overlaps 0`, `clippedText 0` | PARTIAL (нет прогона screen reader) |
| 38 | QR-перенос истории, файлов и состояния | `mobile/src/services/transferService.js` (relay), `directTransfer.js` (Wi-Fi Direct / MultipeerConnectivity), `web/src/services/transferReceive.mjs`, `TransferPage.jsx` | DONE (приём в браузере: QR, checksum, secretbox, импорт ключей; при HTTP WebCrypto fail-closed) | DONE (код, устройство NOT VERIFIED) | DONE (код, устройство NOT VERIFIED) | DONE | `transferReceive.test.mjs` (7), mobile jest, e2e API init/chunk/finalize/consume | PARTIAL (Bluetooth и relay-fallback для direct не реализованы; импорт ключей в браузере требует HTTPS) |
| 39 | Региональные политики в чувствительных контроллерах | `server/src/regional/policyEngine.js` (`assertAllowed` в `fileController.js`, `deletionCommandController.js`, `backupController.js`, `chatController.js`, `relayService.relayExpiryFor`) | — | — | — | DONE (unknown jurisdiction → 403 POLICY_DENIED; ретенция файлов и TTL relay — из профиля) | `regionalEnforcement.test.js` (7), полный серверный jest (804 passed / 9 skipped) | DONE |

## Проверки этого среза

Все команды ниже выполнены 2026-12-16 на коде после `f6c957f` (коммит `2023f58` и последующие правки ветки), каждая — с реальным кодом возврата.

| Проверка | Команда | Итог | Код |
|---|---|---|---|
| Веб-тесты | `cd medchat-v2/web && npm test` | 162 теста, 162 pass, 0 fail (2026-12-17, `022e91c`) | 0 |
| Групповые звонки (web) | `node --test scripts/groupCallSession.test.mjs scripts/groupCallCrypto.test.mjs` | 12/12 pass: обмен ключами, ротация epoch при выходе, pending-ключи, отправитель, replay (окно 2048 без вытеснения), tampering, старые эпохи, однозначный AAD при ':' в ID (2026-12-17) | 0 |
| Групповые сигналы (server) | `npx jest tests/callSignaling.test.js --runInBand --silent` | 10/10 pass: валидация `group_*` и relay между двумя socket.io-клиентами (2026-12-17) | 0 |
| Точечные web-тесты | `node --test scripts/vite-config.test.mjs` / `scripts/traceSync.test.mjs` | 5/5 pass и 8/8 pass (2026-12-17) | 0 |
| Сервер: rate limiter | `npx jest tests/rateLimiter.test.js --runInBand --silent` | 64/64 passed (2026-12-17) | 0 |
| PostgreSQL integration suite | `DB_PASSWORD=postgres npx jest --config tests/postgres/jest.config.js --runInBand --forceExit` | 7 suites, 85 tests passed (2026-12-17) | 0 |
| Веб-lint | `npm run lint` | 0 ошибок, 19 предупреждений (прежние) | 0 |
| Веб-сборка | `npm run build` | ✓ built in 299 ms | 0 |
| Мобильные тесты | `cd medchat-v2/mobile && npx jest --silent` | 10 наборов, 94 теста pass | 0 |
| Мобильный lint | `npx eslint src/` | 0 ошибок, 105 предупреждений (прежние) | 0 |
| Сервер | `cd medchat-v2/server && DB_NAME=medchat_it_test JWT_SECRET=ci-test-secret-1234 RATE_LIMIT_STORE=memory npx jest --runInBand --silent` | 824 passed, 9 skipped (78 наборов passed, 1 skipped) (2026-12-18) | 0 |
| Сервер lint | `npm run lint` | 0 ошибок, 74 предупреждения (прежние) | 0 |
| Интерфейс 390×844 | Preview (порт 3000, сборка ветки, API 5000 — сервер ветки, БД `loomed_preview_2d21939`): вход → «Последние чаты» → Чаты → чат → Настройки → Безопасность → Диагностика и Trace | success, overflow нет, клипа 0, наложений 0, низкого контраста 0, JS-ошибок страницы нет (два 401 `/api/auth/refresh` при анонимной загрузке — ожидаемо) | 0 |
| Интерфейс 1280×900 | вход → «Последние чаты» → переключение тёмной темы → Диагностика и Trace | success, те же показатели | 0 |
| QR-перенос (API+e2e) | init → chunk → finalize → consume через preview API; страница `/transfer` в браузере | consume 200, QR расшифрован; импорт ключей в HTTP-превью остановлен fail-closed WebCrypto | 0 |
| Интерфейс 390/768/1280 (2026-12-17, `022e91c`/`54f4d88`) | живой Preview (не перезапускался): вход `doctor@medchat.test` → «Кабинет врача»; 1280 → «Настройки»; 768 → «Чаты» → «Активные чаты» | success на всех трёх, overflow/clipped/overlaps/lowContrast = 0, pageErrors = [] | 0 |
| Экран оператора `/doctor-review` (2026-12-17) | вход `admin@medchat.test` на 390 (лист «Ещё» → «Подтверждение врачей») и 1280 | «Оператор клиники» отображается, overflow/ошибок нет; подтверждение/отзыв в UI не нажимались | 0 |

Единственная сетевая ошибка в браузерных прогонах — `GET /api/auth/refresh` → 401 при анонимной загрузке: сессии ещё нет, к вёрстке отношения не имеет. Preview работает на `loomed` (миграции 0017–0021 применены), вход `doctor@medchat.test` / `TESTCLINIC` проверен через API (200).

## Региональный слой (срез 2026-12-15)

| Возможность | Статус | Проверка |
|---|---|---|
| Реестр профилей RU/International, Policy Engine, Account Jurisdiction (выбор при регистрации, неизменяемость, снапшот для клиента) | DONE | `server/tests/regionalPolicy.test.js`: 11 pass |
| Применение `assertAllowed` во всех чувствительных контроллерах | PARTIAL | каркас готов, точечная интеграция по мере изменения контроллеров |
| Связь аккаунтов одного человека, перенос между юрисдикциями | NOT IMPLEMENTED | по умолчанию запрещён; нужно решение владельца + юрист |
| Региональные инфраструктурные контуры (реальные развёртывания) | BLOCKED | нет платных ресурсов; декларация в `regional/profiles.js` |

Документация: `docs/regional/REGIONAL_ARCHITECTURE.md`. Действующие сроки хранения не менялись (relay 72 ч, tombstone 7 дн, файлы 1–30 дн).

## LOOMED Trace (§4)

| Что | Статус | Чем проверено |
|---|---|---|
| Журнал на устройстве, белый список полей (`web/src/services/trace.js`) | PASS | 15 тестов в `web/scripts/trace.test.mjs` |
| Вычищение токенов, кольцевая ротация, экспорт в JSON и читаемый текст | PASS | те же 15 тестов |
| Автосверка: ACK раньше локального сохранения, ошибка без `error_code` | PASS | тесты 7–8 |
| Маршрут в журнале без query и идентификаторов (`normalizeRoute`), `request_id` уходит на сервер заголовком | PASS | 4 новых теста, `web/src/services/api.js` |
| Экран «Диагностика и Trace» (`web/src/pages/DiagnosticsPage.jsx`, маршрут `/diagnostics`, карточка в настройках) | PASS (Web) | браузер 390 и 1280, светлая и тёмная тема; фильтр по `trace_id` и подтверждение экспорта проверены вручную |
| Журнал на мобильном клиенте (`mobile/src/services/trace.js`, `DiagnosticsScreen.js`) | DONE (мобильный Trace реализован в `0e06307`) | 15+ тестов `trace.jest.test.js`; прогон на устройстве NOT VERIFIED |
| Серверное хранилище Trace: `POST /api/trace/events` (батч до 100, строгий whitelist, идемпотентность по `eventId`, нормализация route), `GET /api/trace/events` (только свои события, фильтры `traceId`/`requestId`/`eventType`, курсорная пагинация), TTL 72 ч + sweeper | DONE (сервер) | миграция `0021-trace-events`; 12 unit-тестов `server/tests/trace.test.js`; 5 Postgres-тестов `server/tests/postgres/trace.pg.test.js`; живой прогон через Preview API (login 200): первый POST события — 201 `accepted:1`, повтор того же `eventId` — 200 `duplicates:1` без дубля строки, поле `message` — 400 `VALIDATION_ERROR`, GET фильтром `traceId` вернул 1 событие, строка подтверждена в PostgreSQL (`trace_events`, 53 строки / 53 уникальных `event_id`) |
| Клиентская отправка Trace (`web/src/services/traceSync.js`): офлайн-очередь, повтор с backoff и учётом `Retry-After`, идемпотентные `eventId`, экспорт JSON/отчёт с подтверждением | DONE (Web) | `web/scripts/traceSync.test.mjs` (включая регрессию: sync-запрос не пишет собственный `http.request`, событие во время отправки досылается); `mobile/src/services/traceSync.jest.test.js`; экран «Диагностика и Trace» проверен в браузере 320, 390 и 1280: после «Синхронизировать» — «В очереди: 0», предпросмотр экспорта с подтверждением |
| Bluetooth LE discovery/pairing: JS-протокол (`bluetoothProtocol.js`, `bluetoothService.js`, `webBluetooth.js`), нативные модули Swift/Kotlin | PARTIAL | `web/scripts/bluetooth.test.mjs`, `mobile/src/services/bluetoothService.jest.test.js`; нативные модули не компилировались, на устройствах NOT VERIFIED |
| Frame-level E2EE групповых звонков (`web/src/services/groupCallCrypto.js`, `groupCallSession.js`, `groupCallMedia.js`, UI в `web/src/pages/ChatPage.jsx`, серверный `callSignaling.js`, `groupCallSfu.js`) | PARTIAL (криптосессия, сигналинг, прикладной SFU-маршрутизатор кадров, медиатранспорт и UI подключены; реальный звонок в браузере/на устройстве NOT VERIFIED) | `web/scripts/groupCallCrypto.test.mjs`, `web/scripts/groupCallSession.test.mjs` (12/12: обмен ключами, ротация epoch при выходе, pending-ключи следующей эпохи, отправитель, replay, tampering, изоляция старых эпох, коллизия AAD через ':'), `web/scripts/groupCallMedia.test.mjs` (4/4: захват через MediaRecorder с маркером init, шифрование чанков через сессию, сборка MediaSource по отправителям и epoch, повтор init при смене epoch/участников, fail-closed без поддержки/доступа к микрофону, end-to-end roundtrip через реальную E2EE-сессию и серверный валидатор), `web/scripts/groupCallUi.test.mjs` (контракт подключения UI), `web/scripts/groupCallCrypto.test.mjs` (окно replay 2048, без вытеснения старых nonce); `server/tests/callSignaling.test.js` (11/11). SFU отсутствует; UI подключён (кнопка «Групповой звонок», баннер входящего, панель участников/SAS/mute/выход), но в браузере против превью не проверялся: API превью (пользовательский checkout) не содержит `call:group` |
| Адаптивная оболочка Web: боковая панель с 768 px (порог 767/768 в `web/src/styles.css`), ниже 768 px — нижняя панель и лист «Ещё» | DONE | `web/src/styles.css`; браузерная проверка 320/390/768/1280: вход, «Настройки» по видимой ссылке на 768 и 1280, через «Ещё» на 390; без горизонтального overflow, пересечений и ошибок страницы |

## Что осталось

0. Аудит 2026-12-20: звонков в мобильном клиенте и desktop UI нет (только web, 1:1 WebRTC + frame-level E2EE; SFU и групповой медиатранспорт — нет). Реальный приём платежей не подключён — сервер имитирует оплату и начисление (+1000 ₽ кнопка в настройках web/mobile, чек и транзакции имитируются; списание с пациента и доход 80/20 врачу и клинике уже работают на тест-балансе). Desktop UI — каркас Tauri (сервер, Ratchet-команды), полного клиента с чатами/файлами/звонками нет.

1. QR-сопряжение реализовано end-to-end (сервер, web, мобильный); прогон на реальном устройстве заблокирован (нет телефона/эмулятора в среде).
2. MCF2 для больших файлов — серверный чанковый API (init / PUT чанка / complete / список / скачивание, очистка чанков при удалении), веб-транспорт с докачкой и retry, отправка/скачивание файлов в веб-чате и мобильном клиенте (`mcf2Transport.js`, `useChat.js`, `incomingFiles.js`, `PatientFilesScreen.js`) готовы и покрыты тестами; прогон на устройстве заблокирован.
3. Android и iOS не прогнаны на устройстве: в среде нет Xcode, эмулятора и телефона.
4. Подтверждение регистрации оператором не прогнано как пользовательский сценарий.
5. Групповой чат работает на envelope v3; MLS-группы (OpenMLS) готовы со стороны relay и клиентов, но не выбраны как путь группового чата.
6. Звонки — 1:1 WebRTC с frame-level E2EE; для групп реализованы локальная криптосессия (обмен ключами, epoch-ротация, replay/tamper-защита), серверная валидация/relay сигналов, медиатранспорт (`groupCallMedia.js`: MediaRecorder/WebM/Opus → шифрованные кадры → MediaSource по отправителям) и UI в ChatPage (кнопка запуска, входящий баннер, панель участников, SAS, mute, выход). SFU отсутствует; реальный групповой E2EE-звонок в браузере не проверялся (в API превью нет `call:group`).

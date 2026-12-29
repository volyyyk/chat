# Olm-v1: фактический статус интеграции

Обновлено: 2026-12-27. Документ дополняет [E2E_PROTOCOL.md](E2E_PROTOCOL.md),
[CLIENT_STATUS.md](CLIENT_STATUS.md) и roadmap. Он фиксирует состояние рабочей
ветки; наличие кода не считается доказательством готовности к реальной
эксплуатации.

## Решение владельца (2026-12-27)

Olm-v1 включается **по умолчанию везде, где он совместим**: клиент и адресат
опубликовали Olm identity key и хотя бы один OTK, и проверка возможностей
(capability negotiation) подтверждает поддержку. Где Olm недоступен у одной
из сторон, используется прежний `x25519-box` — смешивать схемы в одном конверте
нельзя. Постквантовый режим (PQ, гибрид ML-KEM-768 в конверте v3) — отдельная
кнопка в настройках, по умолчанию включён, выключается осознанно. Перенос
аккаунта на новое устройство через QR-код сохраняется. Восстановление после
потери устройства: список переписок (с кем общался, последнее сообщение, его
дата/время) восстанавливается из серверных метаданных; расшифровать старые
сообщения без локального ключа нельзя по построению.

## Краткий статус

- **Olm-v1 включён по умолчанию там, где совместим.** Выбор алгоритма:
  `web/src/services/e2eCrypto.js` и
  `mobile/modules/medcore-crypto/src/v3Chat.js` — отправка идёт `olm-v1`
  только если у **каждого** участника есть активный olm-ключ и все остальные
  его активные ключи принадлежат устройству этого olm-ключа (протокол
  «одно устройство на пользователя»); иначе — `x25519-box`.
- **Выключатели сохранились как diagnostics-флаги:** веб — `medchat.olm=0`
  в localStorage, мобильный — `EXPO_PUBLIC_OLM=0` / `extra.olm=false`,
  desktop — `medchat.olm=0`. По умолчанию везде включено.
- **Серверная поддержка OTK существует:** публикация/claim one-time keys и
  получение остатка OTK реализованы отдельным API. Claim требует 128-bit
  `claimId`; повтор с тем же ID возвращает тот же OTK и сохранённый snapshot
  identity key. Web/Mobile/Android сохраняют claimId до durable-записи сессии.
- **Rust core:** `core/src/olm.rs` оборачивает `vodozemac::olm`; UniFFI
  интерфейс — `core/src/uniffi_olm.rs`. Аккаунт и сессии поддерживают
  зашифрованный pickle. Ключ pickle и сами pickle содержат секреты и должны
  оставаться только в системном secure storage.
- **Android (Kotlin/Compose):** OlmService публикует identity + 50 OTK,
  принимает и расшифровывает `olm-v1`, отправляет исходящие в `olm-v1`.
  Состояние fail-closed: повреждённый/пропавший pickle key или account/session
  pickle не приводит к автоматической генерации новой identity.
- **Web:** olmCrypto.js (wasm-ядро), выбор алгоритма и отправка `olm-v1`
  включены по умолчанию.
- **Expo/RN bridge** (`medcore-crypto`, `olmCrypto.js`) — legacy-клиент,
  включён по умолчанию, но runtime-проверки на устройстве не было.
- **Desktop/Tauri:** команды ядра и UI-переключатель подключены; живой запуск
  Tauri с двумя аккаунтами не подтверждён.

## Проверено вживую (Android-эмулятор + веб, 2026-12-27)

- Android-сборка (`medchat.android`, `deviceName=android`) публикует ключ
  `olm-v1` и 50 одноразовых ключей.
- Сообщение веб → Android в конверте `olm-v1` (pre-key, type 0) расшифровано
  и отображено на эмуляторе (экран `OLM_web_to_android_*`, конверт в БД:
  `alg=olm-v1`, `from=olm-…`, `types[android]=0` pre-key).
- Сообщение Android → веб отправлено в конверте `olm-v1` (type 1, два
  получателя: web-сессия доктора и android-сессия пациента) и сохранено
  сервером (`alg=olm-v1`, `client=mobile`).
- Расшифровка конверта Android → веб в браузере на этом ПК не проверена:
  headless-браузер в песочнице не стартует. Требуется ручной прогон
  `node qa-cdp.mjs doctorweb` в обычном профиле браузера.
- QR-перенос аккаунта (старое устройство → новое) и восстановление списка
  переписок из серверных метаданных проверены живыми сценариями.
- Штатный опрос чата (GET `/api/chats/.../messages`, `/api/keys`) вынесен из
  общего лимита в отдельный `syncRateLimiter` (`RATE_LIMIT_SYNC_MAX`,
  по умолчанию 3000 на то же окно 15 мин); глобальный лимитер пропускает
  такие GET. Иначе обычная сессия выедала 100 запросов за 15 минут
  и получала 429. Тесты: `tests/rateLimiter.test.js`,
  `tests/rateLimiterStoreFailure.test.js` (4 лимитера, префиксы
  `rl:global/auth/guest/sync`).

## Правила безопасности и совместимости

0. **Протокол устройства привязан к `keyId`.** Один и тот же `(userId, keyId)`
   нельзя переключить между `x25519-box` и `olm-v1`. Обычная регистрация и Olm
   upload проверяют существующий алгоритм и сериализуют изменение блокировкой
   строки устройства. Это предотвращает перезапись identity-ключа Olm обычным
   ключом и обратную подмену.
1. Выбор Olm — по фактической совместимости участников, а не по флагу
   «включено»: перед отправкой клиент обязан убедиться, что у адресата есть
   активный olm-ключ и опубликованный OTK. Одного наличия identity key
   недостаточно.
2. Если адресат не поддерживает Olm, клиент использует согласованный
   `x25519-box` путь, а не отправляет ему Olm ciphertext.
3. Нельзя автоматически переключаться с неудачного Olm decrypt на plaintext.
   Допустим только другой E2E-алгоритм, явно согласованный с адресатом.
4. OTK расходуется атомарно на сервере и в vodozemac. Повторное использование
   OTK должно завершаться ошибкой, а не созданием второй сессии. Серверный
   claim API идемпотентен по `claimId`: потерянный ответ можно запросить снова
   без расходования следующего OTK. Клиент обязан хранить этот ID до durable
   сохранения сессии; иначе гарантия retry теряется.
5. Аккаунт pickle, session pickle и ключ шифрования pickle не логировать,
   не отправлять на сервер и не сохранять в обычных preferences/AsyncStorage.
   Android REST-клиент сериализует refresh-token rotation для параллельных
   запросов. Logout очищает связанные credentials одним commit.
   Android Olm state сохраняется fail-closed: если мастер-ключ Android
   Keystore отсутствует, а зашифрованные preferences сохранились, новый
   мастер-ключ не создаётся. Состояние аккаунта помечается явным ready-marker.
   Создание Android identity сериализовано меж экземплярами CryptoService,
   а генерация мастер-ключа — на уровне SecureStore.
   Состояние Double Ratchet использует общий синхронизированный cache между
   экземплярами Android RatchetService. При приёме pre-key сообщения расход
   OTK и pickle новой сессии записываются одним SharedPreferences commit
   (AES-GCM для каждой записи). При ошибке сериализации/записи изменённый
   объект удаляется из памяти, чтобы следующая операция загрузила последнее
   устойчивое состояние.
6. Диагностика может содержать только алгоритм, этап операции, тип ошибки и
   безопасные идентификаторы. Никакого plaintext, ключей, pickle или токенов.
7. Olm и самописный Double Ratchet остаются без независимого
   криптографического аудита. Не использовать с реальными медицинскими
   данными до аудита.

## Что проверено в исходниках / CI-контрактах

- Rust Olm unit tests: двусторонний обмен, тип pre-key сообщения, отклонение
  повторного использования OTK, восстановление аккаунта с ещё не
  израсходованным OTK после перезапуска, pickle сессии, неверные аргументы.
- Тот же сценарий восстановления аккаунта и pending OTK проверяется через
  публичную UniFFI-обёртку.
- CI: сборка N-API с feature `olm`, smoke `napi-smoke-olm.js`,
  Kotlin/Swift smoke-поверхности, отдельная проверка `olm-core-tests`
  (`cargo test --no-default-features --features serde,olm --lib`).
- Серверные тесты: unit 901 passed / 9 skipped, Postgres-сьют 85 passed
  (2026-12-27). Веб: `npm test` и production-сборка проходят (2026-12-27).
- Эти проверки не заменяют тест реального обмена между двумя физическими
  устройствами и не подтверждают корректную интеграцию в production UI.

## Оставшиеся шаги

1. Ручной прогон расшифровки Android → веб в обычном профиле браузера
   (`node qa-cdp.mjs doctorweb`): headless-проверка в песочнице не стартует.
2. Runtime-тест iOS и desktop (Tauri) с двумя аккаунтами; отдельная проверка
   несовместимого клиента.
3. Контрактные векторы и round-trip между реальными Kotlin/Swift UniFFI
   binding и Rust core (не только зеркальные mock-тесты).
4. Конкурентные claim-запросы с одинаковым и разными claimId на реальной
   PostgreSQL, включая рестарт процесса между claim и записью сессии.
5. Проверка account/session pickle в установленном приложении после
   принудительного завершения процесса; ротация/исчерпание OTK и удаление
   старых сессий.
6. Независимый аудит протокола и модели хранения ключей до реальных данных.

## Политика сборки в этой рабочей ветке

Разрешены unit tests, Kotlin/Swift compile/smoke, Rust checks и web/server
tests. Не запускать `assembleDebug`, не создавать APK и не публиковать
мобильные артефакты. APK job остаётся только для main/release по действующим
правилам.

## Обновление 2026-12-29: локальные проверки E2EE и push

- Сервер: `npx jest tests/e2eEnvelope.test.js tests/e2eOlmSend.test.js tests/e2eRequired.test.js tests/olmKeys.test.js tests/expoPushService.test.js tests/notificationService.test.js tests/devicePairing.test.js tests/deviceUnregister.test.js tests/mlsRelay.test.js tests/tombstoneSignature.test.js --runInBand` — 10 сьютов, 99 тестов, все прошли.
- Веб: `node --test scripts/envelopeV3.test.mjs scripts/v3Relay.test.mjs scripts/callCrypto.test.mjs scripts/callSession.test.mjs scripts/groupCallCrypto.test.mjs scripts/groupCallMedia.test.mjs scripts/groupCallMesh.test.mjs scripts/groupCallSession.test.mjs scripts/groupCallUi.test.mjs src/services/keyBackupCrypto.test.mjs` — 65 тестов, 65 прошли.
- `web/src/services/mlsClient.test.mjs` и `web/src/services/olmCrypto.test.mjs` локально не запускаются: нет собранного артефакта `core/olm-wasm/pkg-node/medchat_olm_wasm.js` (в локальной среде нет `wasm-pack` и wasm-цели Rust; артефакт собирается в CI). Это не регрессия кода.
- Rust `pq-envelope`: после перехода на `ml-kem 0.3` (в `core/Cargo.toml`, `core/src/pq.rs`) `cargo test --no-default-features --features pq-envelope --lib` проходит локально — 56 тестов, 0 ошибок, включая `opens_a_js_produced_hybrid_envelope` (байтовая совместимость с JS). Этот прогон добавлен в `.github/workflows/olm-core-tests.yml`.
- Реальный обмен Android → web в обычном профиле браузера, runtime iOS/desktop и тест на двух физических устройствах по-прежнему остаются ручными шагами (см. «Оставшиеся шаги» выше).
- Push для Kotlin-клиента (FCM/APNs) не подключён: нужны ключи провайдеров от владельца; Expo Push на сервере покрыт тестами выше.

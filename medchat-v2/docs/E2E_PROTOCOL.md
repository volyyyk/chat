# E2E_PROTOCOL: спецификация сквозного шифрования MedChat v2

> Нормативный документ протокола E2E: конверты x25519-box, реестр ключей
> UserKey, Double Ratchet поверх конверта, интеграционный контракт клиентов.
> Закрывает пункт DoD этапа 7 ROADMAP_NATIVE.md («спецификация»). Внешний аудит
> и ГОСТ СКЗИ — операторские позиции (УЗ-1, LEGAL.md). Реализация — medchat-v2/core
> (Rust) + клиенты; контракт-векторы и негативные тесты гоняются в CI на каждый пуш.

## 1. Модель угроз

Гарантии:
- Сервер (и любой, скомпрометировавший его БД/MinIO) не может прочитать содержимое
  E2E-сообщений, файлов и голосовых: в БД только шифротекст (content пуст, конверт
  в metadata.e2e), файлы в MinIO — wire = nonce(24) || ciphertext без имени и MIME.
- Forward secrecy: компрометация текущего состояния Double Ratchet устройства
  не раскрывает прошлые сообщения — message keys одноразовые и стираются при
  выводе (в skip-store ключ изымается при первом использовании). Break-in
  recovery: DH-шаг ratchet восстанавливает безопасность после компрометации,
  как только собеседник отвечает на новом ключе.
- Replay и tamper: повтор номера сообщения отклоняется (OutOfOrder), AEAD-тег
  AES-256-GCM ловит подделку шифротекста (Aead), структура заголовка и длины
  проверяются на границе формата (BadHeader/InvalidArgument).
- DoS-границы skip-store: не более MAX_SKIP=2000 ключей за один шаг и
  MAX_SKIPPED_KEYS=500 одноразовых ключей в хранилище (превышение — OutOfOrder).

Честные ограничения (осознанные, не скрываются):
- Метаданные видимы серверу: участники чата, время, размеры конвертов, открытый
  заголовок ratchet-сообщения (dh_pub, pn, n — как в Signal), факт наличия
  legacy plaintext-записей в истории (новые plaintext-отправки блокируются).
- Identity-ключи проверяются только вручную: safety number (60 цифр, SHA-512)
  участники сверяют лично; автоматического TOFU/прозрачности ключей нет.
- Нет prekeys/асинхронного старта: ratchet-сессия стартует, когда у обеих сторон
  зарегистрированы identity-ключи (X3DH-lite, см. §4.1).
- Нет пост-квантовой стойкости; нет групповых MLS-сессий — ratchet попарный,
  per-remote (устройство с устройством).
- Админы (clinic_admin/system_admin) не являются участниками E2E-переписки и
  содержимое прочитать не могут — свойство end-to-end модели.
- Fail-closed: если хотя бы у одного участника нет активного совместимого ключа,
  клиент не отправляет сообщение. Автоматического plaintext-fallback нет.
  Сервер по умолчанию требует E2E-конверт вне тестового окружения; старые
  plaintext-записи могут оставаться в истории как legacy-данные.

## 2. Реестр ключей UserKey и конверты x25519-box

Ключи устройства:
- Каждое устройство генерирует X25519 keypair. Приватный ключ никогда не покидает
  устройство: только системный secure storage (iOS Keychain / Android Keystore /
  Windows Credential Manager / libsecret; RN-клиент: expo-secure-store, fallback
  на AsyncStorage только на платформах без secure storage — LEGAL.md §2).
- API реестра (все под authenticate(), чужие ключи — 403): POST /api/keys
  {keyId, publicKey, deviceName?} — upsert (регистрация/ротация); GET /api/keys —
  свои; DELETE /api/keys/:keyId — деактивация (is_active=false, история
  сохраняется); GET /api/chats/:id/keys — активные ключи всех участников чата.

Конверт (envelope) — единица E2E-транспорта:
- JSON { v:1, alg:"x25519-box", epk:<эфемерный pubkey b64>, nonce:<24 байта b64>,
  boxes:{ [userId]: <шифротекст b64> } } — по боксу на каждого участника плюс
  бокс отправителя (обязателен, сервер проверяет). Поля base64, plaintext бокса —
  UTF-8. NaCl box: X25519 + XSalsa20-Poly1305, байт-в-байт совместим с tweetnacl
  (мобильный клиент) и Rust-ядром (crypto_box/SalsaBox) — сверен каноническим
  вектором NaCl на общей фикстуре в CI.
- Серверная валидация (validateE2EEnvelope): структура, не более 10 boxes, не более
  32 КБ/бокс и 256 КБ конверт, бокс отправителя обязателен, content обязан быть
  пуст. Валидный конверт: metadata.e2e = конверт, content пуст, isEncrypted=true,
  lastMessageText пуст — plaintext в БД отсутствует. Без конверта сервер
  отклоняет отправку при E2E_REQUIRED=true (значение по умолчанию вне NODE_ENV=test).
  Старые plaintext-записи в истории читаются как legacy-данные.
- Файлы и голосовые (гибридное шифрование): payload шифруется на устройстве
  случайным 32-байтным ключом (secretbox); в MinIO уходит только wire =
  nonce(24) || ciphertext; ключ файла едет ВНУТРИ того же конверта: payload
  бокса — JSON { mc:2, t:<имя>, k:<ключ b64>, m:<MIME> } (серверных изменений не
  требуется — валидатор содержимое боксов не трогает); расшифровка при просмотре.
- Получатель подтверждает получение файла только после записи расшифрованных
  байтов в долговременное хранилище устройства: телефон — `documentDirectory/e2e-files`
  (`mobile/src/services/fileVault.js`), веб — IndexedDB `loomed-file-vault`
  (`web/src/services/fileVault.js`). Подтверждение адресуется ключу устройства
  (`POST /api/files/:id/ack` с `deviceKeyId`), поэтому приём на одном устройстве
  не лишает остальные копии. Порядок держат `ensureDeliveredFile`/`ackFileSaved`
  в вебе и `incomingFiles` на телефоне; кэш и object URL копией не считаются.
- Safety number (fingerprint чата): 60 десятичных цифр (12 групп по 5) из SHA-512
  по отсортированным тройкам (userId, keyId, publicKey) активных ключей чата;
  вычисляется на устройстве из GET /api/chats/:id/keys, сервер в доверии не
  участвует. Несовпадение у участников = в реестре чужой ключ (MITM/подмена);
  любая ротация меняет код.

## 3. Поверхности ядра (биндинги)

- Rust lib (medchat-core): generate_keypair, seal_for_recipients / open_sealed,
  x25519_dh (raw DH, клампинг RFC 7748), RatchetState (init_initiator /
  init_responder, encrypt / decrypt), RatchetMessage to_wire / from_wire, CoreError.
- napi (Node, src/node.rs, feature napi-bind): generateKeypair, sealForRecipients,
  openSealed, x25519Dh, класс JsRatchetState (initInitiator / initResponder,
  encrypt / decrypt / decryptWire, ratchetMessageToWire / FromWire, save / restore),
  константы ratchetHeaderSize(40) / ratchetNonceSize(12).
- UniFFI (Swift/Kotlin, src/uniffi_iface.rs, feature uniffi-bind): конверты,
  bcrypt_verify, x25519Dh, MedRatchetState (Mutex — uniffi-методы Object
  иммутабельны; init/encrypt/decryptWire/save/restore), ratchetMessageToWire;
  ошибка MedCryptoException (поле detail — обход бага bindgen 0.28.3).
- Desktop: ядро напрямую path-депом (Rust к Rust, без FFI); tauri-команды
  e2e_get_or_create_key / e2e_seal / e2e_open, ratchet_encrypt / ratchet_decrypt,
  ratchet_save / load / delete; secure storage — keyring 3 (сервисы medchat.e2e,
  medchat.ratchet).
- Персистентность состояния: postcard (feature serde). Blob содержит СЕКРЕТЫ
  (приватный ratchet-ключ, цепочки, skip-store) — только secure storage устройства.

## 4. Double Ratchet (поверх конверта)

### 4.1. Согласование сессии — X3DH-lite, без prekeys

- ss = x25519(identity_priv_A, identity_pub_B) — raw X25519-DH identity-ключей
  из реестра UserKey (симметричен; клампинг RFC 7748; KAT-вектор §6.1 RFC 7748
  сверяют Rust-тесты и все smoke-зеркала).
- Роль детерминирована: лексикографически меньший keyId — инициатор. Обе стороны
  сходятся к ролям без рукопожатия.
- Инициатор: init_initiator(ss, публичный identity-ключ собеседника как первый
  ratchet-ключ): свежая ratchet-пара, KDF_RK(ss, DH(fresh, remote)) даёт root и
  исходящую цепочку; отправка возможна сразу.
- Ответчик: init_responder(ss, своя identity-пара как первый ratchet-ключ);
  root = ss; отправка до первого входящего невозможна (NotInitialized —
  honest-fallback на обычный конверт).
- Обмен: plaintext бокса конверта = JSON {"t":"r1","k":<keyId отправителя>,
  "w":<wire b64>}; content пуст. Слой над конвертом: сервер видит только конверт.

### 4.2. KDF (HMAC-SHA256)

- KDF_RK(root, dh_out) = (HMAC-SHA256(root, dh_out || 0x01),
  HMAC-SHA256(root, dh_out || 0x02)) — новый root и цепочка.
- KDF_CK(chain) = (HMAC-SHA256(chain, 0x01), HMAC-SHA256(chain, 0x02)) —
  следующая цепочка и одноразовый message key.
- Message key выводится, используется и стирается; хранится только в skip-store
  (до первого использования).

### 4.3. Формат сообщения

- header (40 байт, открытый): dh_pub(32) || pn(4, LE) || n(4, LE).
- AEAD: AES-256-GCM, message key 32 байта, nonce 12 байт (OsRng).
- wire = header(40) || nonce(12) || ciphertext(plaintext + 16 тег). from_wire
  валидирует минимальную длину (52) и структуру заголовка сразу — битые байты
  отклоняются на границе формата.

### 4.4. Алгоритмы

- encrypt: продвинуть chain_send через KDF_CK; header(dh_self, prev_send_count,
  send_count); n = send_count++.
- decrypt, по порядку: (1) hit в skip-store — ключ изымается, AEAD;
  (2) новый dh_pub — DH-ratchet: сначала skip ключей старой входящей цепочки до pn,
  затем root/chain_recv из KDF_RK, свежая своя ratchet-пара и вторая KDF_RK даёт
  новую исходящую цепочку, счётчики сбрасываются; (3) n > recv_count — skip до n
  в текущей цепочке (лимиты MAX_SKIP / MAX_SKIPPED_KEYS); n < recv_count — replay,
  OutOfOrder; продвинуть chain_recv, AEAD на одноразовом ключе.
- Decrypt транзакционен: работа идёт на копии RatchetState, исходное состояние
  заменяется только после успешной AEAD-проверки. Неверный тег не меняет DH/root/
  chain counters и не удаляет ключ из skip-store.

### 4.5. Персистентность и UI-контракт клиентов

- Аккаунт сессии: ratchet.<chatId>.<remoteUserId>.<remoteKeyId> в secure
  storage платформы; userId входит в ключ, поскольку keyId уникален только
  внутри аккаунта. Сессии per-remote (устройство с устройством), ленивая
  инициализация: отправка создаёт сессию инициатора, первый входящий — отвечающего.
- Ratchet поверх одного общего сообщения поддерживается только для диалогов
  один-на-один. В групповых чатах клиенты отправляют обычный x25519-box E2E-конверт
  всем участникам; нельзя шифровать единый payload ratchet-сессией только одного
  адресата. Старые экспериментальные записи ratchet.<chatId>.<remoteKeyId> не
  мигрируются: в них отсутствует remoteUserId, поэтому безопасно определить
  владельца сессии невозможно; новая user-scoped сессия создаётся отдельно.
- Per-chat тумблер: флаг "1"/"0" в secure storage (не секрет), default off.
- Ratchet fallback: ошибка Double Ratchet может вернуть отправку к обычному
  x25519-box E2E-конверту; plaintext при этом не используется.
  входящие расшифровываются лениво, при неудаче — честная плашка.
- Клиенты: desktop (ratchet_encrypt/ratchet_decrypt), iOS (RatchetService +
  ChatView), Android (RatchetService + MedchatApp), web (services/ratchetService.js
  + ratchetChat.js, тумблер у поля ввода; состояние сессии в IndexedDB, обёрнутое
  AES-256-GCM ключом устройства, как identity-ключ). RN (reference-клиент)
  ratchet-сессию НЕ держит: входящий payload {"t":"r1",...} рисуется честным
  бейджем (isRatchetPayload).
- Проверка совместимости web ⇄ ядро: `web/scripts/ratchet-core-compat.cjs`
  гоняет инициатора и ответчика в обе стороны против собранного .node-артефакта
  core (первое сообщение, DH-шаг, skip-store, replay, порча байта).

## 5. Негативные тесты и верификация (DoD)

- Ядро (core/src/ratchet.rs, CI core-tests): forward_secrecy_old_message_keys_gone
  (повтор старого n после продвижения цепочки — OutOfOrder: ключи уничтожены),
  out_of_order_decoded_via_skip_store (+ replay после изъятия ключа),
  too_many_skipped_rejected (анти-DoS), tampered_ciphertext_rejected_without_advancing_state
  и tampered_skipped_message_does_not_consume_skip_key (AEAD-ошибка не меняет
  состояние и не удаляет ключ skip-store),
  bad_header_rejected, wire_too_short_rejected,
  wire_tampered_ciphertext_rejected_by_aead, responder_cannot_send_before_first_receive,
  сериализация: диалог продолжается после restore, skip-store переживает
  сериализацию, serialized_blob_contains_secrets (честная пометка: blob —
  только secure storage).
- Fuzz (CI fuzz-smoke; суточный DoD-прогон — по требованию): open_sealed_fuzz
  (враждебный конверт), ratchet_wire_fuzz (мусорный wire + decrypt),
  ratchet_roundtrip_fuzz (произвольный plaintext байт-в-байт).
- Контракт-векторы (общие фикстуры, байт-в-байт между реализациями): NaCl box
  (nacl_box_vector.hex: Rust + tweetnacl в server-tests), AES-256-GCM KAT BoringSSL
  (aes_gcm_vector.hex: Rust + Node crypto), bcrypt KAT (bcrypt_vector.txt),
  X25519 KAT RFC 7748 §6.1 (Rust + все smoke-зеркала).
- Smoke-зеркала биндингов (runtime в CI): napi-smoke.js (настоящий Node-процесс),
  MedchatCoreSmoke.swift (ios-smoke), MedchatCoreSmoke.kt (android-smoke): конверт
  roundtrip, бокс отправителя, битые длины, ratchet in-order / wire / skip-store /
  replay, save/restore, bcrypt KAT.
- Сервер: юнит-тесты валидатора (tests/e2eEnvelope.test.js), smoke-секция E2E [12]
  (ротация ключей, 403 на чужие ключи, plaintext-защита).

## 6. Остаток (операторские позиции)

Внешний аудит (УЗ-1), ГОСТ СКЗИ (если аттестация ФСТЭК), TLS-пиннинг (вместе с
прод-сертификатом), суточный fuzz-прогон по требованию. См. ROADMAP_NATIVE.md §3–4,
LEGAL.md, DESKTOP_RELEASE.md (паттерн честности CI/оператор).


## Статус и политика (обновлено 2026-12-27)

> **Изменение от 2026-12-27.** По решению владельца Olm-v1 (`olm-v1`) включён
> по умолчанию везде, где совместим: если у всех участников есть активный
> olm-ключ и все их прочие активные ключи принадлежат устройству olm-ключа
> («одно устройство на пользователя»), клиент отправляет `olm-v1`; иначе
> используется `x25519-box`. Post-квантовый гибрид (ML-KEM-768 в конверте v3)
> включается и выключается кнопкой в настройках. QR-перенос аккаунта и
> восстановление списка переписок из серверных метаданных сохранены.
> Живая проверка: web → Android `olm-v1` расшифрован на эмуляторе; Android → web
> конверт `olm-v1` сохранён сервером, расшифровка в браузере не проверена.
> Подробности — [OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md).
> Ниже сохранены положения ноябрьского статуса как история; они действуют
> только там, где Olm недоступен у одной из сторон.

## Статус и политика (2026-11, историческая справка)

- Основной резервный протокол: конверты `x25519-box` (NaCl, готовые библиотеки tweetnacl / crypto_box). Используется, когда Olm несовместим у одного из участников; единый общий fallback-контракт всех клиентов.
- Double Ratchet (`core/src/ratchet.rs`) самодельный, без внешнего аудита. Он **экспериментальный**, выключен по умолчанию (тумблер на чат) и не должен включаться для реальных данных. Заменить на готовую реализацию (например, vodozemac) до любого реального использования.
- `E2E_REQUIRED` на сервере по умолчанию включён (выключен только при `NODE_ENV=test` или явном `E2E_REQUIRED=false`): сообщения типов text/audio/file/image/video без конверта отклоняются кодом `E2E_REQUIRED`. Клиенты тоже fail-closed: при отсутствии ключа у участника показывают «У собеседника нет ключа шифрования, сообщение не отправлено» и ничего не отправляют. Гость по QR генерирует и регистрирует свой ключ при входе (`POST /api/keys` после `/api/guest/join`: web при открытии чата, desktop в `enterMain`); пока гость не вошёл, врач не может ему писать. Старые plaintext-сообщения в истории читаются как раньше.

## Прототип Olm (vodozemac), feature `olm`

`core/src/olm.rs` оборачивает `vodozemac::olm` (Account, Session, one-time keys,
pickle с шифрованием). В отличие от самописного `ratchet.rs`, обмен ключами и
ratchet делает крейт. Статус: экспериментальный прототип. Серверные API для
публикации identity/OTK (`POST /api/keys/olm`), атомарного claim
(`POST /api/chats/:id/olm-claim`) и подсчёта остатка OTK реализованы; claim
возвращает identity key и OTK одного заблокированного snapshot. Регистрация
устройства не может переключить один `keyId` между `x25519-box` и `olm-v1`.
Rust/UniFFI account/session и encrypted pickle имеют unit/smoke-проверки
(`cargo test --no-default-features --features serde,olm --lib`).

Статус на 2026-12-27 (см. [OLM_INTEGRATION_STATUS.md](OLM_INTEGRATION_STATUS.md)):
web и Android подключены к `olm-v1` по умолчанию; живой обмен web → Android
расшифрован на эмуляторе, обратный конверт Android → web сохранён сервером
(расшифровка в браузере не проверена). iOS/RN/Desktop общего подтверждённого
runtime-пути по-прежнему не имеют. Независимого аудита нет; ни этот модуль,
ни `ratchet.rs` аудированными заявлять нельзя. С реальными медицинскими
данными не использовать до аудита.

## 7. Олм-протокол (WASM) — прототип

### 7.1. Статус
`core/olm-wasm/` — отдельный крейт для браузера (WASM). Собран, smoke-test прошёл.
Используется веб-клиентом по умолчанию там, где обе стороны совместимы (с
2026-12-27); `x25519-box` (tweetnacl) остаётся fallback.

### 7.2. Архитектура
- `olm-wasm/` — crate с `wasm-bindgen`, обёртка над `vodozemac::olm`.
- `pub struct WasmOlmAccount` — аккаунт с identity key и OTK.
- `pub struct WasmOlmSession` — сессия для шифрования/расшифровки.
- Хранение pickle сессий в IndexedDB: запланировано, клиентского кода пока нет.

### 7.3. API в браузере
```js
const { WasmOlmAccount, WasmOlmSession } = await import('./medchat_olm_wasm.js');
const account = new WasmOlmAccount();
const identityKey = account.identityKey(); // Uint8Array
const otks = account.publishOneTimeKeys(50); // Uint8Array (50*32 байт)

// Открыть сессию к собеседнику
const session = account.openOutbound(theirIdentity, theirOTK);
const msg = session.encrypt(plaintext); // { messageType, bytes }

// Принять входящее
const result = account.acceptInbound(theirIdentity, msgType, bytes);
```

### 7.4. Связь с сервером
- `POST /api/keys/olm` — загрузка identityKey + oneTimeKeys (50 шт).
- `POST /api/chats/:id/olm-claim` — получение OTK по userId/keyId с обязательным
  128-bit `claimId`. Повтор с тем же claimId возвращает тот же OTK и snapshot
  identityKey, даже если устройство успело ротировать identity; клиент хранит
  claimId до durable-сохранения созданной сессии.
- Wire-формат: `message_type` (0=pre-key, 1=обычное), `bytes` (зашифрованный текст).

### 7.5. Планы
- Клиентская интеграция: web и Android подключены (2026-12-27); iOS/RN/Desktop — нет.
- Завершить клиентскую интеграцию Olm в iOS (UniFFI binding уже есть) и desktop (Tauri), проверить runtime round-trip на двух устройствах.
- Независимый аудит vodozemac до реальных данных.

## 8. Конверт v3: подписанный AEAD и опциональный гибридный PQ-режим

Реализация: `core/src/pq_envelope.rs` (Rust), `core/src/pq.rs` (гибридный KEM),
`mobile/modules/medcore-crypto/src/envelopeV3.mjs` и
`web/src/services/envelopeV3.mjs` (JS, байт-в-байт с Rust по общим векторам
`core/test-vectors/envelope_v3.json`), проверка на сервере —
`server/src/utils/envelopeV3.js`.

Fan-out по устройствам: `web/src/services/v3Chat.js` и
`mobile/modules/medcore-crypto/src/v3Chat.js` — один контракт, что
подтверждают кросс-клиентские тесты
(`mobile/modules/medcore-crypto/src/__tests__/v3Chat.test.mjs`: bundle,
собранный web-модулем, открывается мобильным, и наоборот).

Wire-формат (JSON, camelCase, base64): `{ v: 3, alg, chat, fromUser, from, to,
seq, epk, pqct?, nonce, ct, sig }`.

- `alg`: `x25519-xchacha20poly1305-ed25519` (classic, mode 1) или
  `x25519-mlkem768-hkdf-xchacha20poly1305-ed25519` (hybrid, mode 2).
- KEM: classic — X25519 ephemeral-static; hybrid — тот же DH конкатенируется с
  ML-KEM-768 shared secret (FIPS 203) и сворачивается HKDF-SHA256 в `pq.rs`.
  Один производный симметричный ключ, двойного шифрования нет.
- `pqct` — контейнер 1121 байт: версия (1) ‖ эфемерный X25519 pub (32) ‖
  ML-KEM-768 ciphertext (1088).
- Ключ: HKDF-SHA256(salt = 32 нуля, ikm = KEM secret, info =
  `"medchat/envelope/v3" ‖ 0x00 ‖ mode ‖ context`); context привязывает chat,
  отправителя (userId/keyId) и получателя (keyId).
- AEAD: XChaCha20-Poly1305, случайный 24-байтный nonce,
  AAD = канонические байты всех метаданных (`"medchat/aad/v3"` + теги и
  length-prefixed поля).
- Подпись: Ed25519 по AAD ‖ ciphertext; сервер проверяет её по
  зарегистрированному `signingPublicKey` отправителя, приватный ключ ему не нужен.
- Anti-downgrade: конверт с `pqct` открывается только как hybrid; конверт для
  получателя, опубликовавшего PQ-ключ, отклоняется в classic-режиме, если
  вызывающий код явно не разрешил classic. Молчаливого fallback нет.
- Replay: `seq` — монотонный счётчик отправителя; получатель отбрасывает
  повторы. Сервер `seq` не переписывает.

Проверка на сервере (`evaluateEnvelopeV3`):
- сигнатура Ed25519 по AAD ‖ ct;
- привязка `chat`/`fromUser`/`from`/`to` к фактическому чату и отправителю;
- anti-downgrade для получателей с опубликованным PQ-ключом;
- для per-device bundle (`v:3, envelopes: [...]`) — полное покрытие активных
  устройств всех участников чата, кроме устройства отправителя;
- на чтении метаданные фильтруются до устройств читателя
  (`filterE2eMetadataForDevices`), socket-доставка v3 идёт только в
  `user:<id>`-комнаты с per-user копией.

Статус: classic-режим используется клиентами; hybrid включён и на web, и на
mobile. На mobile идентичность v3 (Ed25519 + ML-KEM-768) лежит в vault-записи
AsyncStorage, зашифрованной XSalsa20-Poly1305 ключом из SecureStore/Keystore
(ML-KEM-секрет 3168 байт в Keychain не помещается). При недоступном secure
storage (Expo Go, web-таргет) ключ хранится рядом с записью в AsyncStorage —
так же, как уже хранился x25519-секрет v1; отдельного нативного PQ key store на
UniFFI пока нет. Перезапуск приложения идентичность сохраняет; запись без
PQ-половины перегенерируется, а не публикуется неполной. Покрытие: мобильный
сервис проверен `mobile/src/services/v3SendReceive.jest.test.js` (публикация
ключей, отправка, приём, повтор, подмена шифротекста). Обмена между двумя
реальными аккаунтами и устройствами не было; внешнего аудита не было — заявлять
постквантовую защищённость продукта целиком нельзя.

## 9. Верификация устройств (safety numbers)

Ручное подтверждение, автоматического TOFU/прозрачности ключей нет:
- `POST /api/keys/verifications` `{ keyId, targetKeyId, safetyNumber, method? }`
  — требует собственный активный ключ и активный ключ собеседника, с которым
  есть общий чат (иначе 404, чтобы нельзя было перебором узнать чужие устройства);
- `GET /api/keys/verifications` — только собственные подтверждения;
- `DELETE /api/keys/verifications/:targetKeyId` — отзыв (смена ключа собеседника).
Хранение: таблица `device_verifications`, миграция `0009-device-verifications.js`
(аддитивная). Safety number по-прежнему вычисляется и сверяется клиентами
вручную; сервер лишь хранит факт подтверждения.

## 10. Групповые MLS-сессии — прототип

`core/src/group_mls.rs`, feature `mls-prototype`, OpenMLS `0.10.0-rc.2`
(ciphersuite `MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519` — те же X25519/Ed25519,
что и в 1:1).

Что проверено тестом на реальных state machine OpenMLS (без заглушек):
- группа из двух участников создаётся из KeyPackage и Welcome;
- application-сообщения шифруются и расшифровываются в обе стороны;
- удаление участника двигает эпоху, после чего удалённый не расшифровывает новый трафик;
- `epoch_authenticator()` совпадает у участников одной эпохи (детектор рассинхронизации).

Чего нет: серверных маршрутов групп, хранения состояния на устройствах,
клиентской интеграции, обработки офлайн-участников и повторной доставки на
уровне приложения. RC-зависимость и отсутствие аудита означают: это прототип,
а не production-протокол групп.

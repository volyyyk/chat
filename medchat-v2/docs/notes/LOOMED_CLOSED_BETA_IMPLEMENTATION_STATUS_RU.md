# Loomed — что реально реализовано в ветке закрытой беты

- **Путь:** `medchat-v2/docs/notes/LOOMED_CLOSED_BETA_IMPLEMENTATION_STATUS_RU.md`
- **Что это:** срез фактического состояния кода относительно продуктовой спецификации ([LOOMED_PRODUCT_VISION_AND_REQUIREMENTS_RU.md](LOOMED_PRODUCT_VISION_AND_REQUIREMENTS_RU.md)). Документ описывает только то, что есть в ветке `feat/closed-beta-2026-12`, и указывает, чем это проверено.
- **Чего это не заменяет:** саму спецификацию (источник требований) и `docs/PROJECT_STATUS_AND_PLAN_RU.md` (план работ).
- **Ветка и дата среза:** `feat/closed-beta-2026-12`, 2026-12-16 (сводная матрица — [../LOOMED_COMPLETION_MATRIX.md](../LOOMED_COMPLETION_MATRIX.md)).

## Как читать статусы

| Статус | Значение |
|---|---|
| **Реализовано** | Код в ветке, есть автоматическая проверка, которая падает при регрессии. |
| **Частично** | Основной путь работает, часть требований спецификации не закрыта; открытые пункты перечислены. |
| **Не реализовано** | Кода нет; ничего не имитируется заглушками и моками. |

## 1. Сервер как временный ретранслятор (§1)

| Требование | Статус | Где | Чем проверено |
|---|---|---|---|
| Только шифрованные данные | Реализовано | `server/src/utils/e2eEnvelope.js`, `server/src/services/relayService.js` | `server/tests/postgres/relayEphemeral.pg.test.js` |
| Временное хранение недоставленного с TTL 72 ч | Реализовано | `relayService.js` (`RELAY_TTL_HOURS`) | `relayEphemeral.pg.test.js` |
| Удаление копии после подтверждённого получения адресатом | Реализовано | `server/src/controllers/relayController.js`, `server/src/routes/files.js` (`POST /api/files/:id/ack`) | `relayEphemeral.pg.test.js` |
| Учёт доставки по адресатам и устройствам | Реализовано | `server/src/models/MessageDelivery.js`, `relayService.ackFileDelivery` | `relayEphemeral.pg.test.js` |
| Сервер не хранит ключи расшифровки и открытый текст | Реализовано | `server/src/models/UserKey.js` (только публичные поля), валидатор конверта | `server/tests/keyRegistrySignature.test.js`, `tests/tombstoneSignature.test.js` |

Порядок на клиенте (запись раньше ack) — в §3.

## 2. Несколько устройств и QR-сопряжение (§2, §5.3)

| Требование | Статус | Где | Чем проверено |
|---|---|---|---|
| Конверт содержит бокс на каждый активный ключ пользователя | Реализовано | `web/src/services/e2eCrypto.js`, `mobile/src/services/e2eCryptoService.js` | `web/scripts/e2e-multidevice-contract.test.mjs` |
| Список устройств аккаунта и отзыв ключа | Реализовано (веб: раздел «Устройства аккаунта» в настройках) | `server/src/controllers/keysController.js` (`listMyKeys`, `deactivateKey`), `web/src/pages/SettingsPage.jsx` | `server/tests/keyRegistrySignature.test.js` (3 новых теста: только свои ключи, чужой ключ не отозвать, отзыв помечает `isActive: false`) |
| Файл подтверждается по адресованному устройству, а не «за всех» | Реализовано | `relayService.ackFileDelivery` (`deviceKeyId`), `web/src/services/relayAck.js` | `relayEphemeral.pg.test.js`, `web/scripts/v3Relay.test.mjs` |
| QR-сопряжение нового устройства (§5.3 целиком) | Реализовано (на устройстве NOT VERIFIED) | `server/src/services/devicePairingService.js`, `web/src/services/devicePairing.js`, `web/src/pages/DevicePairingPage.jsx`, `mobile/src/services/devicePairing.js`, `mobile/src/screens/DevicePairingScreen.js` | `server/tests/devicePairing.test.js` (8), `web/scripts/devicePairing.test.mjs` (3, включая roundtrip и подмену) |

Протокол QR-сопряжения: одноразовая сессия с `pairingCode` и TTL; новое устройство генерирует эфемерную пару `nacl.box` в памяти и присылает публичную половину в `/claim`; старое шифрует identity-бандл к этому ключу и подтверждает сопряжение только вручную (`/approve`); обмен — по одноразовым `exchangeToken`/`claimToken`; флаг `device_pairing_create` в региональном профиле (выключенная юрисдикция получает 403 `POLICY_DENIED`). Сервер видит только шифротекст. Поля `code`, `exchangeToken`, `sealedPayload`, `channelSecretKey` запрещены в LOOMED Trace. Прогон на физическом устройстве не выполнялся (в среде нет телефона и камеры).

## 3. Файлы и карточка пациента (§3)

| Требование | Статус | Где | Чем проверено |
|---|---|---|---|
| Файл шифруется на устройстве, на сервер уходит только `nonce(24) || ciphertext` | Реализовано | `web/src/services/e2eCrypto.js` (`parseFileMessageContent`, `decryptFilePayload`), `mobile/src/services/e2eCryptoService.js` | `web/scripts/v3Relay.test.mjs` (ключ из текста расшифровывает файл) |
| Телефон: долговременное хранилище, а не кэш | Реализовано | `mobile/src/services/fileVault.js` (`documentDirectory/e2e-files`), `incomingFiles.js` | `mobile/src/services/incomingFiles.jest.test.js` (7 тестов) |
| Веб: долговременное хранилище полученных файлов | Реализовано | `web/src/services/fileVault.js` (IndexedDB `loomed-file-vault`), `incomingFiles.js` | `web/scripts/v3Relay.test.mjs`: запись раньше ack, отказ записи → нет ack, повторное открытие без сети |
| Скачивание и расшифровка файла в вебе | Реализовано | `web/src/pages/ChatPage.jsx` (`handleDownloadFile`), `web/src/services/api.js` (`api.bytes`) | `npm run build`, проверка интерфейса |
| Файл без долговременной записи не подтверждается | Реализовано | `incomingFiles.ensureDeliveredFile` (сначала `persistIncomingFile`, потом `ackFileSaved`) | `web/scripts/v3Relay.test.mjs` (порядок `['persist','ack']`), `mobile/.../v3SendReceive.jest.test.js` |
| Почанковое шифрование MCF2 для больших файлов | **Серверный API, веб- и мобильный транспорт** (докачка и retry реализованы; отправка и скачивание в веб-чате и мобильном клиенте) | `web/src/services/fileCrypto.mjs`, `web/src/services/chunkedFile.mjs`, `web/src/services/mcf2Transport.js`, `mobile/modules/medcore-crypto/src/{chunkedFile,mcf2Message}.mjs`, `mobile/src/services/mcf2Transport.js`, `mobile/src/hooks/useChat.js`, `mobile/src/services/incomingFiles.js`, `server/src/services/chunkedFileService.js`, `server/src/controllers/fileController.js` (chunked endpoints), очистка чанков в `fileCleanupService.js` / `relayService.purgeFile` | `web/scripts/fileCrypto.test.mjs`, `web/scripts/mcf2Transfer.test.mjs` (8), `mobile/modules/medcore-crypto/src/__tests__/fileCrypto.test.mjs` (8), `mobile/src/services/mcf2Transport.jest.test.js`, `mobile/src/services/incomingFiles.jest.test.js`, `server/tests/chunkedFiles.test.js` (15) |

MCF2 — честная оговорка: сервер принимает и отдаёт только шифртекст чанков (манифест без ключей расшифровки, до `complete` файл в статусе `uploading` и не виден получателям), веб- и мобильный транспорт докачивают с середины и повторяют временные сбои. В мобильном клиенте 48-байтный MCF2-ключ передаётся в сообщении (`mcf2Key`), legacy 32-байтный путь сохранён; прогон на реальном устройстве не выполнен.

## 4. Удаление «у обоих» (§4)

| Требование | Статус | Где | Чем проверено |
|---|---|---|---|
| Подписанная команда удаления, формат MCT1 | Реализовано | `server/src/utils/tombstoneSignature.js` | `server/tests/tombstoneSignature.test.js` (6 тестов: подпись, чужой ключ, подмена каждого поля, TTL) |
| Сервер проверяет устройство, чат, адресатов, свежесть | Реализовано | `server/src/services/deletionCommandService.js` | `server/tests/postgres/messageDeletionCommands.pg.test.js` (13 тестов) |
| Сначала локальное удаление, потом ack с ключом устройства | Реализовано | `web/src/services/deletionCommands.js`, `mobile/src/services/deletionCommands.js` | `web/scripts/v3Relay.test.mjs`, `mobile/.../v3SendReceive.jest.test.js` |
| Повтор команды идемпотентен, новая команда на удалённое — конфликт | Реализовано | `deletionCommandService` (`command_id`, `signed_created_at`), миграции `0013`, `0014` | `messageDeletionCommands.pg.test.js` |

## 5. Статусы сообщений и локальная подсветка (§6)

| Требование | Статус | Где | Чем проверено |
|---|---|---|---|
| Статус выводится из серверных строк доставки/прочтения | Реализовано | `server/src/services/messageStatusService.js` | `relayEphemeral.pg.test.js` (тесты 7–11b) |
| Семь формулировок статусов, «Отправляется» — единственный оптимизм клиента | Реализовано | `web/src/services/messageStatus.js`, `mobile/src/services/messageStatus.js` | `web/scripts/v3Relay.test.mjs` |
| Подсветка триггеров по трём категориям, целыми словами, на устройстве | Реализовано | `web/src/services/triggerHighlight.js`, `mobile/src/services/triggerHighlight.js` | `web/scripts/v3Relay.test.mjs`, `mobile` jest |

## 6. Как воспроизвести проверки

```bash
# сервер
cd medchat-v2/server
npx jest --runInBand --silent                    # весь набор
DB_PASSWORD=postgres npx jest --config tests/postgres/jest.config.js --runInBand \
  tests/postgres/messageDeletionCommands.pg.test.js
npx eslint src/

# веб
cd medchat-v2/web
npm test                                        # node --test scripts/*.test.mjs
npm run lint                                    # eslint 8.57, flat config
npm run build

# мобильный клиент
cd medchat-v2/mobile
npx jest --silent
npx eslint .
```

## 7. Открытые пункты (не выдавать за готовое)

1. **QR-сопряжение (§5.3)** — реализовано в коде и тестах (сервер, web, mobile); прогон на физическом устройстве не выполнен (нет телефона и камеры в среде).
2. **MCF2 для больших файлов** — примитив и чанковый перенос в прямой передаче устройств; прогон на устройстве не выполнен.
3. **Статус «прочитано» в мобильном списке чатов** — берётся из тех же серверных строк, но отдельного UI-прогона на устройстве не было.
4. **Проверка интерфейса ветки** — выполняется на отдельном стенде; локальный порт 3000 занят рабочим деревом владельца, поэтому стенд поднимается из этой ветки отдельно.
5. **Публикация** — ветка публикуется fast-forward push; Draft PR остаётся за владельцем.

## 8. Дополнение от 2026-12-27

- Olm-v1 (`olm-v1`) включён по умолчанию в web и Android там, где обе стороны совместимы (у всех участников активный olm-ключ на устройстве); иначе — `x25519-box`. PQ-гибрид (конверт v3) — кнопка в настройках. Детали и ограничения: [../OLM_INTEGRATION_STATUS.md](../OLM_INTEGRATION_STATUS.md).
- QR-перенос аккаунта на новое устройство (старое → новое) и восстановление списка переписок из серверных метаданных (с кем общался, последнее сообщение, дата/время) проверены живыми сценариями; старые сообщения без локального ключа расшифровать нельзя по построению.
- Живой тест на Android-эмуляторе: web → Android `olm-v1` расшифрован; Android → web конверт `olm-v1` сохранён сервером, расшифровка в браузере не проверена (headless Edge в песочнице не стартует).
- Сервер: `syncRateLimiter` для GET-опроса чатов и ключей (`RATE_LIMIT_SYNC_MAX`, 3000/15 мин), проверка прав при создании чата, защита от downgrade конвертов v3, валидация публичных ключей.
- Проверки: server unit 901 passed / 9 skipped, Postgres 85 passed, web `npm test` + `npm run build` — зелёные.

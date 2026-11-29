# Olm WASM-обёртка

Модуль — wasm-bindgen-обёртка над [vodozemac](https://github.com/zaidania/vodozemac) (olm.rs) для браузерного клиента MedChat.

## Сборка

```bash
cargo build --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir pkg target/wasm32-unknown-unknown/release/libmedchat_olm_wasm.so
```

## Экспортируемые функции

Из `src/lib.rs`:

### WasmOlmAccount

| Функция | Описание |
|---------|----------|
| `new()` | Конструктор (создаёт новый аккаунт Olm) |
| `identityKey()` | Возвращает публичный ключ идентичности (32 байта) |
| `publishOneTimeKeys(n)` | Генерирует n one-time ключей |
| `openOutbound(their_identity, their_otk)` | Создаёт исходящую сессию |
| `acceptInbound(their_identity, message_type, bytes)` | Принимает inbound-сообщение |
| `pickle(key)` | Сериализует аккаунт |
| `fromPickle(pickle, key)` | Восстанавливает аккаунт |

### WasmOlmSession

| Функция | Описание |
|---------|----------|
| `encrypt(plaintext)` | Шифрует plaintext |
| `decrypt(message_type, bytes)` | Расшифровывает сообщение |
| `pickle(key)` | Сериализует сессию |
| `fromPickle(pickle, key)` | Восстанавливает сессию |

### WasmOlmMessage

| Поле | Описание |
|------|----------|
| `messageType` | Тип сообщения (0 = pre-key, 1 = обычное) |
| `bytes` | Зашифрованные байты |

### WasmOlmInbound

| Функция | Описание |
|---------|----------|
| `takeSession()` | Забирает сессию |
| `plaintext` | Открытый текст сообщения |

## Подключение в web

В `olmCrypto.js` функции `initOlm` и `loadWasm` загружают WASM-модуль.

## Запуск smoke.js

```bash
node smoke.js
# Ожидаемый вывод: olm-wasm smoke OK
```

## Известные ограничения

1. Одно Olm-устройство на userId (протокол olm-v1 не поддерживает несколько устройств)
2. Mobile/Hermes WASM не поддерживается
3. Секреты хранятся на клиенте (pickle-ключи 32 байта)

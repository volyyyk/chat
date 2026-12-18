# Loomed Test Server (Android source app)

Отдельное Android-приложение с локальной эмуляцией REST API Loomed. Предназначено
для проверки клиентов с телефона без ПК и без настоящего backend: сервер
поднимается на устройстве, клиент обращается к нему через localhost или Wi-Fi.

**Это не боевой backend.** Настоящей E2E-криптографии, второго peer-клиента,
WebSocket-событий, отправки писем/SMS и OAuth здесь нет. Не использовать с
реальными медицинскими или персональными данными.

## Сборка

- CI: джоба `server-mock-compile` запускает `:app:testDebugUnitTest`; APK packaging и APK artifacts отключены.
- Toolchain: Android API 37.0 / targetSdk 37, minSdk 24, JDK 25, Kotlin 2.4.21, AGP 9.3.1, Gradle 9.7.1.
- Локальный запуск через Android Studio возможен отдельно; ручная задача `assembleDebug` не запускается в CI.

## Использование

1. Установить локально собранный APK на телефон (CI APK не публикует), открыть «Loomed Test Server».
2. Нажать «Запустить» (порт по умолчанию 8080).
3. На экране появятся адреса с именами интерфейсов. Адреса 10.x/100.x могут
   относиться к мобильной сети оператора и с другого телефона не работать.
4. В клиенте Loomed указать адрес:
   - сервер и клиент на одном телефоне: `http://127.0.0.1:8080`;
   - сервер на другом телефоне: подключить клиент к Wi-Fi точке доступа сервера
     и использовать показанный LAN-адрес. На Android 17+ при первом запуске нужно разрешить `ACCESS_LOCAL_NETWORK`.
5. Демо-вход: `patient@test.local` и `doctor@test.local` с любым паролем.
   Поддерживается несколько аккаунтов одновременно; неизвестный email при входе
   создаёт новый аккаунт (email с `doctor` даёт роль врача, остальные — пациента).
   Зарегистрированные аккаунты проверяют пароль по сохранённому хэшу с солью.
6. «Сбросить данные» очищает аккаунты, сессии, платежи, приглашения и записи
   и заново создаёт демо-данные.
7. Журнал запросов копируется в приложении сервера; клиентские E2E/API-логи —
   через кнопку «Логи» в Loomed.

## Android 17+ permissions

Manifest объявляет `ACCESS_LOCAL_NETWORK`; приложение запрашивает runtime-разрешение при запуске и использует safe drawing insets для edge-to-edge. Оно необходимо для локального HTTP-сервера и клиентов в той же Wi-Fi сети.

## Что эмулируется

- `GET /` — HTML-страница с описанием и состоянием; `GET /health` — статус,
  счётчики аккаунтов/чатов/сообщений; `POST /__mock/reset` — сброс состояния.
- **Аутентификация**: `POST /api/auth/login`, `/register`, `/refresh`, `/logout`,
  `/forgot-...`, `/reset-...`, `/change-...`, `GET /api/auth/me`,
  `/api/auth/oauth/config` (OAuth выключен). Bearer-токен и cookie `medchat_access`
  с SameSite=Lax; access и refresh имеют TTL; refresh ротируется, повтор старого
  refresh даёт 401; logout отзывает сессию.
- **Пользователи**: `GET/PUT /api/users/me`, смена пароля, проверки
  `check-email`/`check-username`.
- **Чаты и сообщения**: список/создание/чтение/изменение/удаление чатов,
  история и отправка только E2E-конвертов (plaintext → 400), `ack`,
  `delete-everywhere`, `participants`, `keys`, `olm-claim`, `pricing`,
  `check-free`, `message-status`. После бесплатного окна нового чата сообщение
  пациента списывает 50 ₽; при нехватке баланса → 402 `INSUFFICIENT_FUNDS`.
- **Платежи**: `GET /api/payments/{methods,pricing,check-free}`, `POST /api/payments/process`,
  `POST /api/payments/test-topup` (+1000 ₽, `simulated: true`, создаёт платёж и
  транзакцию), баланс врача и выплаты, `GET /api/transactions`, `/api/transactions/balance`.
- **QR-приглашения врача**: `POST/GET /api/chats/invites`, `DELETE /api/chats/invites/{id}`
  (создавать может только врач), превью `GET /api/guest/invites/{token}`,
  `POST /api/guest/join` (нужно согласие; повторное использование → 410),
  `POST /api/guest/upgrade` (гость становится обычным пациентом с email и паролем).
- **Записи к врачу**: `GET/POST /api/appointments`, `/api/appointments/my`,
  `GET/DELETE /api/appointments/{id}`, `/confirm`, `/complete`, `/cancel`,
  `/reschedule`; чужая запись → 403, недопустимый переход статуса → 409.
- **Прочее**: `GET /api/doctors`, `POST /api/trace/events`, `GET /api/notifications`,
  `GET /api/files` (пустой список), `/socket.io` — 400 fast-fail (WebSocket не поддерживается).

## Сохранение состояния

Аккаунты, сессии, сообщения, баланс, транзакции, приглашения и записи
сохраняются в `filesDir/mock-state.json` (атомарная запись через временный файл)
после каждого изменения и загружаются при следующем запуске сервера. Формат
JSON версии 2; повреждённый файл игнорируется с записью в журнал.

## Ограничения

- У второго участника демо-чата фиксированный публичный Curve25519 fixture-ключ
  `mock-peer-test-only`: приватной половины нет, расшифровка на стороне
  собеседника не проверяется. Свой ключ, зарегистрированный клиентом, заменяет fixture.
- Реальная криптография, Double Ratchet, ML KEM и группа звонков не выполняются:
  сервер хранит и пересылает только конверты.
- WebSocket/socket.io события, push-уведомления, почта/SMS, OAuth, загрузка
  файлов по chunked-протоколу и объединение чатов не эмулируются.
- Это не заменяет проверку двух аккаунтов на настоящем backend и не доказывает
  безопасность протокола.

## Тесты

`app/src/test/java/medchat/servermock/` содержит JUnit-тесты HTTP-контракта:
изоляция чатов, регистрация/вход/refresh/logout, истечение токена, платежи и
402, QR-приглашения и guest upgrade, записи к врачу, персистентность между
перезапусками. Запуск: `./gradlew :app:testDebugUnitTest` (в CI — джоба
`server-mock-compile`).

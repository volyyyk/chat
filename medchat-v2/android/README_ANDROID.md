# README_ANDROID — Android-клиент (Loomed v2, этап 4 ROADMAP_NATIVE)

> Этап 4 ч.3: Gradle-проект + Compose UI. Сервисы каркаса живут в
> app/src/main/java/medchat/android и typecheck'аются в CI (джоба
> android-smoke, kotlinc против android.jar, без androidx); джоба
> android-build выполняет Compose compile + JVM unit tests без APK на всех
> ветках. APK packaging отключён в CI и release workflow.
> Release-подпись и Play Console
> — оператор (паттерн честности DESKTOP_RELEASE.md: гейтится всё, что
> не требует секретов оператора).

## Что здесь

- settings.gradle.kts / build.gradle.kts / gradle.properties — Gradle
  9.7.1, AGP 9.3.1, Kotlin 2.4.21 (Compose-компилятор плагином Kotlin),
  Compose BOM 2026.09.00, JNA 5.19.1 aar, minSdk 24 (Keystore API),
  compile/target 37. Gradle wrapper НЕ коммитится: CI ставит Gradle
  setup-градл-экшеном, локально — gradle wrapper (см. ниже).
- app/src/main/java/medchat/android/ApiService.kt — REST-клиент
  (HttpURLConnection + org.json): /health, /api/auth/login,
  /api/auth/me, /api/chats, /api/chats/:id/messages, /api/chats/:id/keys,
  POST /api/keys. Access и refresh tokens сохраняются в SecureStore
  одним AES-GCM commit; параллельные 401 сериализуют refresh, logout
  атомарно очищает связанные credentials, а редиректы HTTP не принимаются.
- .../SecureStore.kt — секреты в Android Keystore (AES-256-GCM под
  мастер-ключом AndroidKeyStore; medchat.app / medchat.e2e /
  medchat.ratchet). Если шифротекст есть, но его нельзя прочитать, состояние
  считается повреждённым: identity/session не создаётся заново автоматически.
- .../CryptoService.kt — E2E-конверты x25519-box через medchat-core
  (import uniffi.medchat_core): keyId android-*, приватный ключ только
  в Keystore, wire байт-в-байт совместим с мобильным клиентом на
  tweetnacl (контракт-вектор 1ce9516).
- .../OlmService.kt + OlmChat.kt — Olm-v1 (`olm-v1`) через Rust-ядро:
  публикация identity key + 50 OTK (`POST /api/keys/olm`), claim OTK,
  входящие pre-key (type 0) и обычные (type 1) сообщения, исходящие в
  `olm-v1`, когда все участники совместимы; при несовместимости — x25519-box.
  Состояние аккаунта/сессий (pickle) хранится в SecureStore, повреждённый
  pickle key не приводит к молчаливой перегенерации identity.
  Проверено вживую на эмуляторе android-34 (2026-12-27): web → Android
  `olm-v1` расшифрован, Android → web конверт сохранён сервером.
  Подробно: `docs/OLM_INTEGRATION_STATUS.md`.
- .../RatchetService.kt — Double Ratchet (склейка этапа 7 сделана,
  зеркало desktop/iOS): сессии per-remote — аккаунт
  ratchet.<chatId>.<remoteUserId>.<remoteKeyId> в Android Keystore; ss = x25519Dh от
  identity-ключей реестра UserKey, роль по keyId (меньший — инициатор);
  save/restore через Keystore, encrypt/decrypt wire; общий LRU cache и lock
  между экземплярами сервиса исключают stale-state гонки, а неудачная запись
  откатывает состояние к последнему durable pickle. Ratchet ограничен чатами 1:1.
- .../MainActivity.kt + MedchatApp.kt — Compose UI (зеркало desktop
  ui/index.html): connect → login → chats → chat; ключ E2E
  регистрируется при входе (POST /api/keys); отправка — конверт при
  полном покрытии ключами участников (content пуст); при отсутствии ключа
  отправка блокируется, plaintext fallback запрещён; входящие расшифровываются
  лениво; Double Ratchet — тумблер
  per-chat, payload {"t":"r1","k","w"} поверх E2E-конверта, ленивая
  расшифровка входящих ratchet-payload, honest-fallback (зеркало
  desktop/iOS); токен/сервер/email — SecureStore.
- MedchatCoreSmoke.kt — runtime-smoke обвязки (джоба android-smoke,
  JVM через JNA против host-cdylib).
- ApiService.kt / SecureStore.kt / CryptoService.kt / RatchetService.kt
  в корне medchat-v2/android/ — стабы-перенаправления (файлы переехали
  в app/src/main/java/medchat/android/).

## Как CI проверяет (джобы android-smoke и Android Compose compile-only)

- android-smoke: обвязка + MedchatCoreSmoke.kt исполняются в JVM через
  JNA против host-cdylib; сервисы компилируются kotlinc против
  android.jar (androidx не участвует; пакет обвязки гейтится явно —
  uniffi.medchat_core); кросс-компиляция .so (cargo-ndk, NDK r30 LTS,
  arm64-v8a / armeabi-v7a / x86_64, api 21) — артефакт
  medchat-core-android.
- android-build: запускает :app:testDebugUnitTest на всех ветках;
  assembleDebug/assembleRelease и APK artifacts не выполняются.
- HTTP разрешён только в debug build type через manifest placeholder;
  default и release конфигурации явно выключают cleartext, поэтому
  production требует HTTPS (Android platform policy).

## Локальная сборка (секреты не нужны)

1. Собрать ядро и обвязку (docs/INTEGRATION_BINDINGS.md §3.1):
   cargo build --release --no-default-features --features uniffi-bind,serde
   (host) + cargo-ndk для трёх ABI; uniffi-bindgen v0.32.2
   --language kotlin (та же версия, что крейт).
2. Раскладка: uniffi-out/kotlin/uniffi → app/src/main/java/uniffi;
   .so → app/src/main/jniLibs/<abi>/libmedchat_core.so.
3. gradle :app:assembleDebug (Gradle 9.7.1, JDK 25; локально удобно
   сгенерировать wrapper: gradle wrapper → ./gradlew assembleDebug).
4. Тест: сервер npm run seed:test + npm start; эмулятор видит хост как
   10.0.2.2 (адрес http://10.0.2.2:5000); тест-аккаунты
   patient1@medchat.test / Test1234! (seed:test).

## Честные ограничения

- Double Ratchet склеян с UI-путём отправки (этап 7 закрыт);
  отвечающая сторона не пишет первой до первого входящего
  (NotInitialized) — уходит обычный E2E-конверт, чат не ломается.
- minSdk 24: .so собирается с api 21, но SecureStore (KeyGenParameterSpec,
  AES-GCM в AndroidKeyStore) требует API 23+.
- Android 17+ (targetSdk 37): `ACCESS_LOCAL_NETWORK` объявлен в manifest и запрашивается runtime; без разрешения клиент не подключится к LAN-серверу.
- allowBackup=false: секреты не должны уходить в облачный бэкап.
- Cleartext HTTP включается только в debug build type через
  manifestPlaceholders; release принудительно использует HTTPS.
- Биометрическая привязка ключа (setUserAuthenticationRequired) не
  настроена — решение оператора после полевых испытаний.
- JNA тянет рантайм; прямой JNI-порт обвязки — при необходимости,
  замена прозрачна для сервисов.
- Подписи, Play Console, internal testing — оператор (секреты).

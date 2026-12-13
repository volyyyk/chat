# medcore-crypto

Expo-модуль (expo-modules-api, SDK 58): Olm (vodozemac) из `medchat-v2/core` через UniFFI для React Native. Прототип, аудита нет.

Подключён в `mobile/package.json` как `"medcore-crypto": "file:./modules/medcore-crypto"`.

## API (JS)

```js
import { OlmAccount, OlmSession } from 'medcore-crypto';

const acc = await OlmAccount.create();
const idKey = await acc.identityKey();             // Uint8Array(32)
const otks = await acc.publishOneTimeKeys(5);      // Uint8Array(5 * 32)
const s = await acc.openOutbound(theirIdentity, theirOtk);
const m = await s.encrypt(plaintext);              // { messageType, bytes }
const { session, plaintext } = await acc.acceptInbound(theirIdentity, m.messageType, m.bytes);
const pickle = await acc.pickle(key32);            // string
await acc.release();
```

- Все функции асинхронные (`AsyncFunction`).
- Через границу JS и нативного кода байты идут base64-строками. Конвертация `Uint8Array <-> base64` делается в `src/crypto.js`, pickle это обычная строка.
- Account и Session живут в нативном коде, в JS ходят по строковому handle. Освобождать явно: `release()`.
- Ключ pickle (32 байта) передаёт вызывающая сторона. Хранение ключа (Keychain / Keystore) вне модуля.
- Ошибки: `MedcoreCryptoError` с `code` = имя варианта (`Failed`, `InvalidArgument`, `Aead`, `BadHeader` и т.д.), `Unknown` для остального (исходный код в `nativeCode`).
- `src/native.js` единственное место, где вызывается `requireNativeModule('MedcoreCrypto')`. Логика в `src/crypto.js` принимает нативный модуль параметром (`createMedcoreCrypto(native)`), поэтому подменяется моком.

## Что в git не коммитится

Файлы ниже не коммитятся (они перечислены в `.gitignore` модуля). CI получает их как артефакты и автоматически раскладывает перед compile-only проверками; для локальной dev-client сборки их по-прежнему нужно получить из соответствующих CI artifacts:

- `android/src/main/jniLibs/<abi>/libmedchat_core.so`
- `android/src/main/java/uniffi/` (сгенерированный Kotlin)
- `ios/medchat_core.swift`, `ios/medchat_coreFFI.h`, `ios/medchat_coreFFI.modulemap`
- `ios/MedchatCore.xcframework/`

## Android

1. Из CI скачать артефакт **medchat-core-uniffi-bindings** (job `uniffi-bindings`). Каталог `kotlin/` содержит `uniffi/medchat_core/medchat_core.kt`. Положить в `android/src/main/java/uniffi/medchat_core/medchat_core.kt`.
2. Из CI скачать артефакт **medchat-core-android** (job `android-smoke`). Три файла `libmedchat_core.so` (одинаковое имя, разные каталоги target) разложить по ABI:
   - `aarch64-linux-android/release/` -> `android/src/main/jniLibs/arm64-v8a/`
   - `armv7-linux-androideabi/release/` -> `android/src/main/jniLibs/armeabi-v7a/`
   - `x86_64-linux-android/release/` -> `android/src/main/jniLibs/x86_64/`
3. Проверить, что `package` в сгенерированном Kotlin равен `uniffi.medchat_core` (модуль импортирует `uniffi.medchat_core.*`). Если другой, поправить импорты в `MedcoreCryptoModule.kt`.
4. JNA (`net.java.dev.jna:jna:5.19.1@aar`) подтягивается из `android/build.gradle`.

## iOS

1. Из артефакта **medchat-core-uniffi-bindings**: `swift/medchat_core.swift` положить в `ios/`.
2. Из артефакта **medchat-core-xcframework** (job iOS): `MedchatCore.xcframework` положить в `ios/`. Podspec подключает static-library XCFramework через `vendored_frameworks` и задаёт явные simulator/device `LIBRARY_SEARCH_PATHS`. Если нужен прямой импорт `medchat_coreFFI`, положить туда же `.h` и `.modulemap` из `swift/`.
3. Сверить имена вариантов `MedOlmError` в `MedcoreCryptoModule.swift` (`.Failed`, `.InvalidArgument`) с реальным `medchat_core.swift`.

## Prebuild и dev client

Модуль нативный, в Expo Go не работает.

```bash
cd medchat-v2/mobile
npm install                       # npm 12.2.3; создаст ссылку node_modules/medcore-crypto
npx expo prebuild --clean         # Expo SDK 58         # генерирует android/ и ios/ (autolinking подхватит модуль)
npx expo run:android              # dev client на Android
npx expo run:ios                  # dev client на iOS (нужен macOS и Xcode)
npx expo start --dev-client
```

Файлы из разделов выше нужно положить ДО `prebuild` и сборки. Каталоги `mobile/android` и `mobile/ios`, созданные prebuild, это сгенерированные файлы приложения, не путать с `android/` и `ios/` внутри модуля.

## Тесты

```bash
cd medchat-v2/mobile/modules/medcore-crypto
node --test src/__tests__/
```

Тесты используют встроенный `node:test` и мок нативного модуля. Проверяют base64-конвертацию (сверка с `Buffer`) и маппинг ошибок. Нативный код они не запускают.

## Статус проверки

- JS-слой: контрактные тесты запускаются через Node 26.14.0 / npm 12.2.3.
- Kotlin/Swift bindings генерируются CI через UniFFI 0.32.2.
- Expo Android compile gate автоматически stages Kotlin bindings и `.so` для arm64-v8a, armeabi-v7a и x86_64, затем выполняет `:app:compileDebugKotlin` на чистом Expo SDK 58 prebuild.
- Expo iOS compile gate stages Swift bindings и `MedchatCore.xcframework`, выполняет CocoaPods install и Xcode Simulator build.
- Эти проверки компилируют нативный модуль, но не собирают APK/AAB/IPA и не выполняют release/archive/signing. Полный запуск dev-client на физическом устройстве остаётся отдельной операторской проверкой.

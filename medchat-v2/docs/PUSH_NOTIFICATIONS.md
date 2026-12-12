> **Текущий статус проекта (12.12.2026):** EAS Project ID уже задан в `mobile/app.json`, профиль `preview` настроен в `mobile/eas.json`. Владелец сообщил, что добавил GitHub Actions secret `EXPO_TOKEN`, но его валидность ещё не проверена. Добавлен ручной workflow `.github/workflows/eas-verify.yml`, который проверяет авторизацию и связанный EAS project и **не запускает сборку**. Подробный статус и дальнейшие действия: [PROJECT_STATUS_AND_PLAN_RU.md](PROJECT_STATUS_AND_PLAN_RU.md). Expo/RN здесь — reference-клиент; это не основной Kotlin/Compose Android-клиент.

---

# Push notifications

## Delivery architecture

- The mobile app uses `expo-notifications` and requests an Expo push token only on native platforms.
- The authenticated API stores one active device record per user/device.
- The server sends messages through the Expo Push Service in batches of at most 100.
- Invalid `DeviceNotRegistered` tokens are deactivated automatically.
- The in-app notification inbox remains backed by the database and is independent of external push delivery.
- Push payloads must remain privacy-safe: do not include message text, patient identity, diagnosis, prescription, payment details, or other sensitive data. Send only a generic alert and opaque navigation identifiers where needed.

## EAS build profiles

The mobile app now includes `eas.json` with:
- `development`: internal development-client build for device testing.
- `preview`: internal Android APK and iOS device build.
- `production`: Android App Bundle and iOS distribution build.

From `medchat-v2/mobile`, use `npx eas-cli` (or install EAS CLI globally if preferred).

## One-time account and project setup

1. Create a free Expo account at https://expo.dev/signup. Use an organization-owned email/account where possible; enable two-factor authentication.
2. On a trusted development computer, open a terminal in `medchat-v2/mobile`.
3. Run `npx eas-cli@latest login` and complete the browser login. Do not share the password or access token in chat.
4. Run `npx eas-cli@latest project:init` (or `npx eas-cli@latest init` if prompted by the CLI). Select/create the Expo project for this app. The command writes the real `extra.eas.projectId` into the Expo config; do not invent a UUID.
5. Run `npx eas-cli@latest project:info` and verify the project slug and owner. Commit the generated project ID in `app.json`; it is an identifier, not a secret.
6. Set `EXPO_PUBLIC_EAS_PROJECT_ID` to the same UUID in local/EAS build environments if the app uses environment-based configuration. Do not put secrets in any `EXPO_PUBLIC_*` variable.
7. Run `npx eas-cli@latest build:configure` only if EAS asks for native build configuration; preserve the existing Expo config and profiles.

## Android: Firebase Cloud Messaging V1

1. Create a Firebase project at https://console.firebase.google.com/.
2. Add an Android app using the exact package name `medchat.rn`.
3. Download the Firebase service configuration only if the native app needs it for other Firebase SDK features. Expo Push delivery specifically needs FCM V1 service-account credentials in EAS credentials.
4. In Firebase Console, open Project settings → Service accounts → Generate new private key. Store the downloaded JSON securely; never commit it or upload it to GitHub.
5. In the EAS project, open Project settings → Credentials → Android → FCM V1 and upload the service-account JSON. Alternatively run `npx eas-cli@latest credentials --platform android` and follow the FCM V1 prompts.
6. Use the same Firebase project for the Android app and the FCM V1 service account.

## iOS: APNs

1. Apple push delivery requires an Apple Developer account with the required program access. Enrol at https://developer.apple.com/programs/ if you do not already have one; membership is paid.
2. Create/confirm the explicit bundle identifier `medchat.rn` in the Apple Developer account.
3. In Apple Developer → Certificates, Identifiers & Profiles → Keys, create an APNs Auth Key with Apple Push Notifications service enabled.
4. Download the `.p8` key once and securely note its Key ID and Team ID. Never commit the key or paste it into chat.
5. In EAS credentials for iOS, upload/configure the APNs key, Key ID, and Team ID, or use `npx eas-cli@latest credentials --platform ios`.

## Build and device test

1. Run `npx eas-cli@latest build --profile preview --platform android` for a physical Android device.
2. Run `npx eas-cli@latest build --profile preview --platform ios` for a registered iPhone. iOS internal distribution requires Apple signing credentials and device registration; alternatively use a production/TestFlight path when appropriate.
3. Install the native build, sign in with a synthetic test account, grant notification permission, and confirm the device is registered at `POST /api/devices`.
4. Call the authenticated `POST /api/notifications/send-test` endpoint and verify delivery while the app is foregrounded, backgrounded, and terminated.

## Secrets and operational notes

- Never commit APNs `.p8` keys, Firebase service-account JSON, Expo access tokens, signing certificates, or passwords.
- If Expo push security is enabled for the project, set `EXPO_PUSH_ACCESS_TOKEN` in the server deployment environment. Keep it server-side only.
- Expo acceptance tickets indicate that Expo accepted a message; they are not proof that APNs/FCM displayed it on a device. Production monitoring should also poll push receipts and record terminal delivery errors.
- Push delivery requires network access and valid APNs/FCM credentials. Local notification scheduling is not a substitute for remote push.
- Web push is intentionally unsupported until VAPID and a service worker are configured.
- Test with synthetic accounts and non-sensitive notification text only.

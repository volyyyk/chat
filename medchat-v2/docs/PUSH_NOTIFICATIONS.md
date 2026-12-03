# Push notifications

## Delivery architecture

- The mobile app uses `expo-notifications` and requests an Expo push token only on native platforms.
- The authenticated API stores one active device record per user/device.
- The server sends messages through the Expo Push Service in batches of at most 100.
- Invalid `DeviceNotRegistered` tokens are deactivated automatically.
- The in-app notification inbox remains backed by the database and is independent of external push delivery.
- Push payloads must remain privacy-safe: do not include message text, patient identity, diagnosis, prescription, payment details, or other sensitive data. Send only a generic alert and opaque navigation identifiers where needed.

## Required one-time setup

1. Create or link the Expo EAS project from `medchat-v2/mobile` using an Expo account.
2. Run `eas project:info` and copy the project's UUID to `EXPO_PUBLIC_EAS_PROJECT_ID` in the mobile build environment.
3. Configure an APNs authentication key for iOS and Firebase Cloud Messaging HTTP v1 credentials for Android in the EAS project.
4. Build a native development or distribution client. Expo Go is not a production push-notification test target.
5. Install the build on a physical device, grant notification permission, sign in, and confirm the device is registered at `POST /api/devices`.
6. Call the authenticated `POST /api/notifications/send-test` endpoint and verify delivery while the app is foregrounded, backgrounded, and terminated.

The EAS project UUID and provider credentials are deployment configuration, not values to invent or commit. Never commit APNs private keys, Firebase service-account JSON, or Expo access tokens. If Expo push security is enabled for the project, set `EXPO_PUSH_ACCESS_TOKEN` in the server environment.

## Operational notes

- Expo acceptance tickets indicate that Expo accepted a message; they are not proof that APNs/FCM displayed it on a device. Production monitoring should also poll push receipts and record terminal delivery errors.
- Push delivery requires network access and valid APNs/FCM credentials. Local notification scheduling is not a substitute for remote push.
- Web push is intentionally unsupported until VAPID and a service worker are configured.
- Test with synthetic accounts and non-sensitive notification text only.

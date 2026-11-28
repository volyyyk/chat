/**
 * Push token helper
 * On web, expo-notifications needs `notification.vapidPublicKey` and
 * `notification.serviceWorkerPath` in app.json, and getExpoPushTokenAsync
 * throws ERR_NOTIFICATIONS_PUSH_WEB_MISSING_CONFIG without them. Neither is
 * configured, so web has no push channel: return null there and let callers
 * skip device registration. Native platforms are unchanged.
 */

import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

export const getPushToken = async () => {
  if (Platform.OS === 'web') return null;
  return Notifications.getExpoPushTokenAsync();
};

export default getPushToken;

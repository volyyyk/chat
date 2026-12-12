/**
 * Push token helper.
 *
 * Expo push tokens require the EAS projectId. A missing project link is a
 * configuration gap, not a recoverable provider error: return null so the app
 * can continue without pretending that remote push is configured.
 */

import Constants from 'expo-constants';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';

export const getPushToken = async () => {
  if (Platform.OS === 'web') return null;

  const projectId =
    Constants.expoConfig?.extra?.eas?.projectId ||
    Constants.easConfig?.projectId ||
    process.env.EXPO_PUBLIC_EAS_PROJECT_ID;

  if (!projectId) return null;

  return Notifications.getExpoPushTokenAsync({ projectId });
};

export default getPushToken;

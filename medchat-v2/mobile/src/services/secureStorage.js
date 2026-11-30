/**
 * Secret storage for authentication credentials.
 *
 * Native platforms use iOS Keychain / Android Keystore through Expo SecureStore.
 * AsyncStorage is used only by web runtimes where the native secure-store module
 * is not available. Native sessions fail closed if protected storage is unavailable.
 */
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

const isWeb = Platform.OS === 'web';

const isSecureStoreAvailable = async () => {
  try {
    return await SecureStore.isAvailableAsync();
  } catch (error) {
    return false;
  }
};

const requireNativeSecureStore = async () => {
  if (isWeb) return false;
  if (!(await isSecureStoreAvailable())) {
    throw new Error('Защищённое хранилище недоступно на этом устройстве. Повторите попытку позже.');
  }
  return true;
};

export const getSecret = async (key) => {
  if (isWeb) {
    return AsyncStorage.getItem(key);
  }

  await requireNativeSecureStore();
  const secureValue = await SecureStore.getItemAsync(key);
  if (secureValue !== null) {
    // Remove any stale plaintext copy left by an earlier app version.
    await AsyncStorage.removeItem(key);
    return secureValue;
  }

  // One-time migration from legacy AsyncStorage to Keychain / Keystore.
  const legacyValue = await AsyncStorage.getItem(key);
  if (legacyValue !== null) {
    await SecureStore.setItemAsync(key, legacyValue);
    await AsyncStorage.removeItem(key);
  }
  return legacyValue;
};

export const setSecret = async (key, value) => {
  if (value === null || value === undefined || value === '') {
    return removeSecret(key);
  }

  const normalizedValue = String(value);
  if (isWeb) {
    await AsyncStorage.setItem(key, normalizedValue);
    return;
  }

  await requireNativeSecureStore();
  await SecureStore.setItemAsync(key, normalizedValue);
  await AsyncStorage.removeItem(key);
};

export const removeSecret = async (key) => {
  try {
    if (isWeb) return;
    if (await isSecureStoreAvailable()) {
      await SecureStore.deleteItemAsync(key);
    }
  } finally {
    // Always clear any legacy plaintext copy, even if secure deletion fails.
    await AsyncStorage.removeItem(key);
  }
};

export const removeSecrets = async (keys) => {
  await Promise.all(keys.map(removeSecret));
};

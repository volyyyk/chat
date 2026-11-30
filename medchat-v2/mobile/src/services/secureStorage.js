/**
 * Secret storage for authentication credentials.
 *
 * Native platforms use iOS Keychain / Android Keystore through Expo SecureStore.
 * AsyncStorage is retained only as a migration source and fallback when SecureStore
 * is unavailable (for example, unsupported web runtimes).
 */
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';

const isSecureStoreAvailable = async () => {
  try {
    return await SecureStore.isAvailableAsync();
  } catch (error) {
    return false;
  }
};

export const getSecret = async (key) => {
  if (await isSecureStoreAvailable()) {
    const secureValue = await SecureStore.getItemAsync(key);
    if (secureValue !== null) {
      // Remove any stale plaintext copy left by an earlier app version.
      await AsyncStorage.removeItem(key);
      return secureValue;
    }

    const legacyValue = await AsyncStorage.getItem(key);
    if (legacyValue !== null) {
      await SecureStore.setItemAsync(key, legacyValue);
      await AsyncStorage.removeItem(key);
    }
    return legacyValue;
  }

  return AsyncStorage.getItem(key);
};

export const setSecret = async (key, value) => {
  if (value === null || value === undefined || value === '') {
    return removeSecret(key);
  }

  const normalizedValue = String(value);
  if (await isSecureStoreAvailable()) {
    await SecureStore.setItemAsync(key, normalizedValue);
    await AsyncStorage.removeItem(key);
    return;
  }

  await AsyncStorage.setItem(key, normalizedValue);
};

export const removeSecret = async (key) => {
  const available = await isSecureStoreAvailable();
  try {
    if (available) await SecureStore.deleteItemAsync(key);
  } finally {
    // Clear legacy plaintext even if the platform secure-store delete fails.
    await AsyncStorage.removeItem(key);
  }
};

export const removeSecrets = async (keys) => {
  await Promise.all(keys.map(removeSecret));
};

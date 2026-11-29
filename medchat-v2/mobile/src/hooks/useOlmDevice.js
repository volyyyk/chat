/**
 * useOlmDevice Hook
 * Управление Olm-устройством для E2E-шифрования в React Native.
 * Генерирует keypair при монтировании, регистрирует на сервере.
 */

import { useState, useEffect, useCallback } from 'react';
import { Alert } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { generateOlmDevice, registerOlmDevice as apiRegisterOlmDevice } from '../services/olmDevice';
import { API_BASE_URL } from '../../config/config';
import AsyncStorage from '@react-native-async-storage/async-storage';

const API_URL = API_BASE_URL + '/api';
const STORAGE_KEY = (userId) => `olm.device.${userId}`;

const getToken = async () => {
  return (await AsyncStorage.getItem('authToken')) || null;
};

const getUser = async () => {
  try {
    const raw = await AsyncStorage.getItem('userData');
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
};

/**
 * Хук для управления Olm-устройством.
 * При первом входе/монтировании генерирует ключи и регистрирует на сервере.
 */
export const useOlmDevice = () => {
  const [ready, setReady] = useState(false);
  const [keyId, setKeyId] = useState(null);
  const [identityKey, setIdentityKey] = useState(null);
  const [oneTimeKeys, setOneTimeKeys] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [registered, setRegistered] = useState(false);

  // Получить сохранённое устройство
  const getStoredDevice = async (userId) => {
    try {
      if (await SecureStore.isAvailableAsync()) {
        const raw = await SecureStore.getItemAsync(STORAGE_KEY(userId));
        if (raw) return JSON.parse(raw);
      }
      const raw = await AsyncStorage.getItem(STORAGE_KEY(userId));
      if (raw) return JSON.parse(raw);
      return null;
    } catch (e) {
      return null;
    }
  };

  // Сохранить устройство
  const storeDevice = async (userId, device) => {
    const data = {
      keyId: device.keyId,
      identityKey: device.identityKey,
      oneTimeKeys: device.oneTimeKeys,
      createdAt: new Date().toISOString(),
    };
    try {
      if (await SecureStore.isAvailableAsync()) {
        await SecureStore.setItemAsync(STORAGE_KEY(userId), JSON.stringify(data));
        return;
      }
      await AsyncStorage.setItem(STORAGE_KEY(userId), JSON.stringify(data));
    } catch (e) {
      // ignore storage errors
    }
  };

  // Регистрация Olm-устройства на сервере
  const registerDevice = useCallback(async () => {
    if (loading) return;
    setLoading(true);
    setError(null);

    try {
      const user = await getUser();
      const token = await getToken();
      if (!user?.id || !token) {
        setLoading(false);
        return { success: false, error: 'Пользователь не авторизован' };
      }

      // Проверяем, есть ли уже зарегистрированное устройство
      const existing = await getStoredDevice(user.id);
      if (existing) {
        setKeyId(existing.keyId);
        setIdentityKey(existing.identityKey);
        setOneTimeKeys(existing.oneTimeKeys);
        setRegistered(true);
        setReady(true);
        setLoading(false);
        return { success: true };
      }

      // Генерируем новое устройство
      const device = generateOlmDevice(50);
      const result = await apiRegisterOlmDevice(user.id, token, device);

      if (result?.data) {
        await storeDevice(user.id, device);
        setKeyId(device.keyId);
        setIdentityKey(device.identityKey);
        setOneTimeKeys(device.oneTimeKeys);
        setRegistered(true);
        setReady(true);
        return { success: true };
      } else {
        throw new Error(result?.message || 'Не удалось зарегистрировать Olm-устройство');
      }
    } catch (e) {
      setError(e.message);
      console.error('Olm device init error:', e);
      return { success: false, error: e.message };
    } finally {
      setLoading(false);
    }
  }, [loading]);

  // Инициализация при монтировании
  useEffect(() => {
    let cancelled = false;
    (async () => {
      await registerDevice();
      if (cancelled) return;
    })();
    return () => { cancelled = true; };
  }, [registerDevice]);

  // Ре-инициализация (например, при смене аккаунта)
  const reinitDevice = useCallback(async () => {
    setReady(false);
    setRegistered(false);
    setKeyId(null);
    setIdentityKey(null);
    setOneTimeKeys([]);
    await registerDevice();
  }, [registerDevice]);

  return {
    ready,
    loading,
    error,
    registered,
    keyId,
    identityKey,
    oneTimeKeys,
    registerDevice,
    reinitDevice,
  };
};

export default useOlmDevice;

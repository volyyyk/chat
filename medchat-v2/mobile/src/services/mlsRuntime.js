/**
 * Device wiring for MLS (OpenMLS via medcore-crypto) in the Expo app:
 * AsyncStorage state, auth token, KeyPackage publication and relay requests.
 * In Expo Go / web builds the native module has no mlsInvoke and every entry
 * point returns null, so the rest of the app keeps working on envelope v3.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_BASE_URL } from '../config/config';
import { createMlsRequest, createMlsService, ensureMlsDeviceId } from './mlsService';

const storage = {
  get: (key) => AsyncStorage.getItem(key),
  set: (key, value) => AsyncStorage.setItem(key, value),
};

function loadMedcore() {
  // require, а не import: в Expo Go / web нативного модуля нет.
  // eslint-disable-next-line global-require
  return require('medcore-crypto');
}

function mlsEnabled() {
  const flag = typeof process !== 'undefined' && process.env ? process.env.EXPO_PUBLIC_MLS : undefined;
  if (flag === '0') return false;
  return (typeof __DEV__ !== 'undefined' && __DEV__ === true) || flag === '1';
}

let cached = null;

/**
 * Returns the MLS client for the signed-in device or null when MLS is not
 * available in this runtime (disabled flag, no native engine, no token).
 */
export async function getMlsService({ userId, token } = {}) {
  if (!mlsEnabled() || !userId || !token) return null;
  if (cached && cached.userId === userId && cached.token === token) return cached.service;
  let medcore;
  try {
    medcore = loadMedcore();
  } catch (e) {
    return null;
  }
  if (!medcore || typeof medcore.mlsInvoke !== 'function') return null;
  try {
    const deviceId = await ensureMlsDeviceId(storage);
    const request = createMlsRequest({ token, baseUrl: API_BASE_URL });
    const service = createMlsService({ medcore, request, store: storage, userId, deviceId });
    cached = { userId, token, deviceId, service };
    return service;
  } catch (e) {
    return null;
  }
}

export async function getMlsDeviceId() {
  return ensureMlsDeviceId(storage);
}

/**
 * Publishes this device's KeyPackage once per installation/user. A repeated
 * publish would rotate (consume) the previous package other devices may have
 * already claimed, so the marker is stored after a successful publish.
 */
export async function ensureMlsRegistered(userId, token) {
  const service = await getMlsService({ userId, token });
  if (!service || !cached) return null;
  const marker = `mls.registered.${userId}.${cached.deviceId}`;
  if (await AsyncStorage.getItem(marker)) return { skipped: true };
  try {
    const res = await service.publishKeyPackage();
    await AsyncStorage.setItem(marker, '1');
    return res;
  } catch (e) {
    return null;
  }
}

/** Forget cached client state (logout, user switch). */
export function resetMlsRuntime() {
  cached = null;
}

export default { getMlsService, getMlsDeviceId, ensureMlsRegistered, resetMlsRuntime };

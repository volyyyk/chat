/**
 * MLS service glue on the device: binds the native OpenMLS engine
 * (`mlsInvoke` from medcore-crypto), the authorized HTTP relay and the local
 * state store into one client from services/mlsClient.
 *
 * No React, no AsyncStorage and no expo-modules-core imports here: the native
 * module, store and fetch are injected by services/mlsRuntime.js (dev build)
 * and by tests (wasm engine + in-memory relay).
 */

import mlsClient from './mlsClient.js';

const { createMlsClient, bytesToBase64, utf8Encode, deviceIdentity } = mlsClient;

export const MLS_DEVICE_ID_KEY = 'mls.deviceId';

/**
 * Authorized JSON request adapter for /api/mls. Keeps the server error code
 * (EPOCH_MISMATCH, NOT_GROUP_MEMBER, ...) on the thrown Error, because resync
 * after a missed epoch depends on it. Never logs bodies or tokens.
 */
export function createMlsRequest({ token, baseUrl, fetchImpl = fetch }) {
  if (!baseUrl) throw new Error('mls: baseUrl is required');
  return async function request(path, { method = 'GET', body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await fetchImpl(baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null;
    try {
      data = await response.json();
    } catch (e) {
      data = null;
    }
    if (!response.ok) {
      const code = data && (data.code || data.errorCode);
      const err = new Error((data && (data.message || data.error)) || 'HTTP ' + response.status);
      err.status = response.status;
      err.code = typeof code === 'string' && code ? code : undefined;
      throw err;
    }
    return data;
  };
}

/** One stable base64 device id per installation for the MLS relay. */
export async function ensureMlsDeviceId(store, generate) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('mls: store with get/set is required');
  }
  const existing = await store.get(MLS_DEVICE_ID_KEY);
  if (typeof existing === 'string' && existing.length > 0) return existing;
  const raw = typeof generate === 'function' ? generate() : bytesToBase64(utf8Encode(randomUuidLike()));
  const id = bytesToBase64(utf8Encode(String(raw)));
  await store.set(MLS_DEVICE_ID_KEY, id);
  return id;
}

function randomUuidLike() {
  // RFC 4122 v4 from global crypto when present, else Math.random fallback
  // that is still unique per installation (the id is not a secret).
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  if (g.crypto && typeof g.crypto.randomUUID === 'function') return g.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (g.crypto && typeof g.crypto.getRandomValues === 'function') {
    g.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Builds the MLS group client for this device. Throws MLS_ENGINE_UNAVAILABLE
 * when the native module has no MLS dispatcher (e.g. Expo Go or web build).
 */
export function createMlsService({ medcore, request, store, userId, deviceId }) {
  if (!medcore || typeof medcore.mlsInvoke !== 'function') {
    const err = new Error('MLS недоступен: нативный модуль без MLS-движка');
    err.code = 'MLS_ENGINE_UNAVAILABLE';
    throw err;
  }
  if (typeof request !== 'function') throw new Error('mls: request is required');
  const invoke = (requestJson) => medcore.mlsInvoke(typeof requestJson === 'string' ? requestJson : JSON.stringify(requestJson));
  return createMlsClient({ invoke, request, store, userId, deviceId });
}

/** Publish (rotate) this device's KeyPackage so others can add it to groups. */
export async function publishMlsKeyPackage(service) {
  return service.publishKeyPackage();
}

export { deviceIdentity };

/**
 * Olm Device Service (mobile)
 * Генерация и регистрация Olm-device для E2E-шифрования в мобильном клиенте.
 * Использует tweetnacl для X25519 keypair (совместимость с web-версией).
 */

import nacl from 'tweetnacl';
import { API_BASE_URL } from '../../config/config';

const API_URL = API_BASE_URL + '/api';

// ---------------------------------------------------------------------------
// Base64 utilities
// ---------------------------------------------------------------------------

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_CHARS[b0 >> 2];
    out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? B64_CHARS[b2 & 63] : '=';
  }
  return out;
}

function base64ToBytes(str) {
  const clean = str.replace(/=+$/, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64_CHARS.indexOf(clean[i]);
    if (v === -1) continue;
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

// ---------------------------------------------------------------------------
// Olm Device generation
// ---------------------------------------------------------------------------

/**
 * Generate a unique device ID (8 random bytes as hex)
 */
function generateDeviceId() {
  const raw = nacl.randomBytes(8);
  return 'olm-' + Array.from(raw).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generate a new Olm device keypair.
 * Returns { keyId, identityKey, oneTimeKeys } — все base64-строки.
 * identityKey — 32 байта X25519 публичный ключ аккаунта.
 * oneTimeKeys — массив 32 байта X25519 публичных ключей (по умолчанию 50).
 */
export function generateOlmDevice(n = 50) {
  // identity key — главный X25519 публичный ключ
  const identityKeyPair = nacl.box.keyPair();
  const identityKey = bytesToBase64(identityKeyPair.publicKey);
  // one-time keys — дополнительные X25519 публичные ключи
  const oneTimeKeys = [];
  for (let i = 0; i < n; i++) {
    const otKeyPair = nacl.box.keyPair();
    oneTimeKeys.push(bytesToBase64(otKeyPair.publicKey));
  }
  return {
    keyId: generateDeviceId(),
    identityKey,
    oneTimeKeys,
    // Store secret for local encryption (not sent to server)
    _identityKeyPair: identityKeyPair,
  };
}

// ---------------------------------------------------------------------------
// Server API
// ---------------------------------------------------------------------------

/**
 * Register an Olm device on the server.
 * Отправляет identityKey и oneTimeKeys на /api/keys/olm.
 * Возвращает { data: { keyId, availableOneTimeKeys } } или ошибку.
 */
export async function registerOlmDevice(userId, token, device) {
  const response = await fetch(API_URL + '/keys/olm', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token,
    },
    body: JSON.stringify({
      keyId: device.keyId,
      identityKey: device.identityKey,
      oneTimeKeys: device.oneTimeKeys,
      deviceName: 'mobile',
    }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || data.error || 'Не удалось зарегистрировать Olm-устройство');
  }
  return response.json();
}

/**
 * Получить список Olm-устройств участников чата.
 */
export async function getOlmDevicesForChat(chatId, token) {
  const response = await fetch(API_URL + '/chats/' + chatId + '/keys', {
    headers: {
      'Authorization': 'Bearer ' + token,
    },
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || 'Не удалось получить ключи чата');
  }
  const data = await response.json();
  // Фильтруем только Olm-устройства (algorithm: 'olm-v1')
  return (data.data || []).filter(k => k.algorithm === 'olm-v1');
}

/**
 * Claim one-time key от собеседника.
 * Возвращает { userId, keyId, identityKey, oneTimeKey } или ошибку.
 */
export async function claimOlmKey(chatId, token, targetUserId, targetKeyId) {
  const response = await fetch(API_URL + '/chats/' + chatId + '/olm-claim', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + token,
    },
    body: JSON.stringify({
      userId: targetUserId,
      keyId: targetKeyId,
    }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || data.error || 'Не удалось получить OTK');
  }
  return response.json();
}

export default {
  generateOlmDevice,
  registerOlmDevice,
  getOlmDevicesForChat,
  claimOlmKey,
  bytesToBase64,
  base64ToBytes,
};

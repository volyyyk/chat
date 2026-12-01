/**
 * E2E Crypto Service (mobile)
 * End-to-end encryption for message content using X25519 + XSalsa20-Poly1305
 * (tweetnacl 'box', same primitives as libsodium sealed boxes).
 *
 * SECURITY MODEL
 * - The X25519 key pair is generated ON THIS DEVICE. The private key is
 *   stored LOCALLY and NEVER leaves the device.
 * - Only the PUBLIC key is registered on the server (/api/keys).
 * - When sending, the message plaintext is encrypted on-device to every
 *   recipient's public key (including our own other devices) using a fresh
 *   ephemeral key pair per message. The server receives and stores only the
 *   ciphertext envelope, never the plaintext.
 * - When receiving, the envelope is opened with the local private key.
 *
 * NOTE ON STORAGE: the private key is kept in hardware-backed secure storage
 * (expo-secure-store: iOS Keychain / Android Keystore) whenever the platform
 * provides it. On platforms without secure storage (e.g. expo web) it falls
 * back to AsyncStorage, and legacy AsyncStorage key pairs are migrated to
 * the secure store transparently on first read.
 */

import nacl from 'tweetnacl';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL } from '../config/config';
import { planEncryption, createOlmCrypto, createOlmProvider, olmFlag } from './olmCrypto';

const API_URL = API_BASE_URL + '/api';
const KEYPAIR_STORAGE_PREFIX = 'e2e.keypair.';

// ---------------------------------------------------------------------------
// Pure-JS base64 (no extra npm dependency; global btoa/atob are not
// guaranteed in React Native runtimes).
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
// Minimal UTF-8 encode/decode for Uint8Array <-> JS string
// ---------------------------------------------------------------------------

function utf8Encode(str) {
  const out = [];
  for (const ch of String(str)) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

function utf8Decode(bytes) {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i];
    if (b < 0x80) {
      out += String.fromCharCode(b);
      i += 1;
    } else if (b < 0xe0) {
      out += String.fromCharCode(((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (b < 0xf0) {
      out += String.fromCharCode(((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
      i += 3;
    } else {
      const cp =
        ((b & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      out += String.fromCodePoint(cp);
      i += 4;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Local key pair storage
//
// Backend: hardware-backed expo-secure-store (iOS Keychain / Android
// Keystore) whenever available; AsyncStorage only as a fallback (e.g. expo
// web). Legacy AsyncStorage records are migrated to the secure store
// transparently on first read, then removed from AsyncStorage.
// ---------------------------------------------------------------------------

function storageKey(userId) {
  return KEYPAIR_STORAGE_PREFIX + userId;
}

function randomKeyId() {
  const raw = nacl.randomBytes(12);
  return 'device-' + bytesToBase64(raw).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

// Memoized per app session: true = use Keychain/Keystore, false = AsyncStorage.
let secureStoreAvailable = null;

async function isSecureStoreAvailable() {
  if (secureStoreAvailable !== null) return secureStoreAvailable;
  try {
    secureStoreAvailable =
      typeof SecureStore.isAvailableAsync === 'function' &&
      (await SecureStore.isAvailableAsync()) === true;
  } catch (e) {
    secureStoreAvailable = false;
  }
  return secureStoreAvailable;
}

/**
 * Read the stored key pair record from secure storage first, then from the
 * legacy AsyncStorage location. Returns { raw, backend } or null.
 */
async function readRecord(userId) {
  if (await isSecureStoreAvailable()) {
    try {
      const raw = await SecureStore.getItemAsync(storageKey(userId));
      if (raw) return { raw, backend: 'secure' };
    } catch (e) {
      // fall through to the legacy location
    }
  }
  try {
    const raw = await AsyncStorage.getItem(storageKey(userId));
    if (raw) return { raw, backend: 'async' };
  } catch (e) {
    // ignore - treat as no key pair
  }
  return null;
}

/**
 * Persist the key pair record. Prefers the secure store; falls back to
 * AsyncStorage when secure storage is unavailable or fails.
 * Returns 'secure' | 'async'.
 */
async function writeRecord(userId, raw) {
  if (await isSecureStoreAvailable()) {
    try {
      await SecureStore.setItemAsync(storageKey(userId), raw, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
      return 'secure';
    } catch (e) {
      // fall back below
    }
  }
  await AsyncStorage.setItem(storageKey(userId), raw);
  return 'async';
}

/**
 * Read this device's key pair for the given user (or null).
 * NOTE: returns the PRIVATE key - must never be logged or sent anywhere.
 * Legacy AsyncStorage records are migrated to the secure store on read.
 */
async function getLocalKeyPair(userId) {
  try {
    const found = await readRecord(userId);
    if (!found) return null;
    const parsed = JSON.parse(found.raw);
    if (!parsed || !parsed.keyId || !parsed.publicKey || !parsed.secretKey) return null;

    // Opportunistic one-time migration: AsyncStorage -> Keychain/Keystore.
    if (found.backend === 'async' && (await isSecureStoreAvailable())) {
      const backend = await writeRecord(userId, found.raw);
      if (backend === 'secure') {
        try {
          await AsyncStorage.removeItem(storageKey(userId));
        } catch (e) {
          // best-effort cleanup
        }
      }
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

/**
 * Get (or lazily create and persist) this device's X25519 key pair.
 * Returns { keyId, publicKey, secretKey } - all base64 strings.
 */
async function getOrCreateKeyPair(userId) {
  const existing = await getLocalKeyPair(userId);
  if (existing) return existing;

  const pair = nacl.box.keyPair();
  const record = {
    keyId: randomKeyId(),
    publicKey: bytesToBase64(pair.publicKey),
    secretKey: bytesToBase64(pair.secretKey),
    createdAt: new Date().toISOString(),
  };
  await writeRecord(userId, JSON.stringify(record));
  return record;
}

/**
 * Forget the local key pair (e.g. after logout / account deletion on this
 * device). Removes it from BOTH storage backends.
 */
async function removeLocalKeyPair(userId) {
  try {
    if (await isSecureStoreAvailable()) {
      await SecureStore.deleteItemAsync(storageKey(userId));
    }
  } catch (e) {
    // best-effort
  }
  try {
    await AsyncStorage.removeItem(storageKey(userId));
  } catch (e) {
    // best-effort
  }
}

/**
 * Экспорт локальной пары ключей для переноса на другое устройство.
 * Вызывается ТОЛЬКО локально: секретный ключ не отправляется на сервер
 * в открытом виде - только внутри шифрованного blob'а переноса
 * (ключ шифрования передаётся в QR между устройствами).
 */
async function exportKeyPair(userId) {
  return getLocalKeyPair(userId);
}

/**
 * Импорт пары ключей, полученной с другого устройства (перенос данных).
 * Перезаписывает локальную пару: устройство становится «тем же»
 * E2E-устройством и может расшифровывать старую историю.
 */
async function importKeyPair(userId, record) {
  if (!record || !record.keyId || !record.publicKey || !record.secretKey) {
    throw new Error('Некорректная запись ключа');
  }
  await writeRecord(userId, JSON.stringify(record));
  return record;
}

// ---------------------------------------------------------------------------
// Server API for the PUBLIC key registry
// ---------------------------------------------------------------------------

async function apiJson(path, options) {
  try {
    const response = await fetch(API_URL + path, options);
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { message: err.message } };
  }
}

/**
 * Make sure this device has a key pair and the server knows its PUBLIC key.
 * Safe to call on every app start / login (upsert by (userId, keyId)).
 */
async function ensureRegisteredKey(token, userId, deviceName) {
  const pair = await getOrCreateKeyPair(userId);
  // Do not silently accept a rejected registration: without this key the
  // sender cannot encrypt to its own device, and send would misleadingly
  // report that the peer has no key.
  const publicKeyBytes = base64ToBytes(pair.publicKey || '');
  if (!pair.keyId || pair.keyId.length < 8 || pair.keyId.length > 64 ||
      publicKeyBytes.length !== nacl.box.publicKeyLength) {
    throw new Error('Локальный ключ шифрования имеет неверный формат. Не очищайте данные приложения: сначала восстановите или перенесите ключ.');
  }

  const result = await apiJson('/keys', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
    },
    body: JSON.stringify({
      keyId: pair.keyId,
      publicKey: pair.publicKey,
      algorithm: 'x25519-box',
      deviceName: deviceName || 'mobile',
    }),
  });
  if (!result.ok) {
    const detail = result.data && (result.data.message || result.data.error);
    throw new Error('Не удалось зарегистрировать ключ шифрования на сервере (' +
      result.status + '): ' + (detail || 'неизвестная ошибка'));
  }
  return { pair, result };
}

/**
 * Public keys of all participants of a chat (active devices only).
 * Returns an array of { userId, keyId, publicKey, algorithm, deviceName }.
 */
async function getChatKeys(token, chatId) {
  const result = await apiJson('/chats/' + chatId + '/keys', {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
    },
  });
  if (!result.ok || !result.data || !Array.isArray(result.data.data)) {
    return [];
  }
  // Только x25519-box: ключи olm-v1 (identity key Olm) нельзя использовать как
  // ключ бокса, иначе собеседник на Olm-устройстве не прочтёт сообщение.
  return result.data.data.filter((k) => !k.algorithm || k.algorithm === "x25519-box");
}

/**
 * Deactivate a device key on the server (device lost/replaced).
 */
async function deactivateKey(token, keyId) {
  return apiJson('/keys/' + encodeURIComponent(keyId), {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
    },
  });
}

// ---------------------------------------------------------------------------
// Envelope encryption
// ---------------------------------------------------------------------------

/**
 * Encrypt plaintext to every recipient (list of { userId, publicKey }).
 * The list MUST include the sender's own key so their own devices can read
 * the message history back.
 *
 * Returns the envelope:
 *   { v: 1, alg: 'x25519-box', epk, nonce, boxes: { [userId]: base64 } }
 * or null when encryption is not possible (bad input).
 */
// Бокс конкретного устройства: "<userId>:<keyId>".
function deviceBoxKey(userId, keyId) {
  return String(userId) + ':' + String(keyId);
}

function encryptForRecipients(plaintext, recipientKeys) {
  if (!plaintext || !Array.isArray(recipientKeys) || recipientKeys.length === 0) {
    return null;
  }

  const ephemeral = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const messageBytes = utf8Encode(plaintext);
  const boxes = {};
  // Старый вид boxes[userId] для клиентов без поддержки нескольких устройств:
  // там остаётся бокс самого свежего ключа (реестр приходит ASC).
  const legacyBoxes = {};

  for (const entry of recipientKeys) {
    if (!entry || !entry.userId || !entry.publicKey) continue;
    let recipientPk;
    try {
      recipientPk = base64ToBytes(entry.publicKey);
    } catch (e) {
      continue;
    }
    if (recipientPk.length !== nacl.box.publicKeyLength) continue;
    const box = nacl.box(messageBytes, nonce, recipientPk, ephemeral.secretKey);
    const boxB64 = bytesToBase64(box);
    if (entry.keyId) boxes[deviceBoxKey(entry.userId, entry.keyId)] = boxB64;
    legacyBoxes[String(entry.userId)] = boxB64;
  }
  Object.assign(boxes, legacyBoxes);

  // At least one usable recipient key is required
  if (Object.keys(boxes).length === 0) {
    return null;
  }

  return {
    v: 1,
    alg: 'x25519-box',
    epk: bytesToBase64(ephemeral.publicKey),
    nonce: bytesToBase64(nonce),
    boxes,
  };
}

/**
 * Decrypt an E2E envelope with this device's private key.
 * Returns the plaintext string, or null when this device cannot decrypt
 * (no local key pair, no box addressed to us, or corrupted envelope).
 */
async function decryptEnvelope(envelope, myUserId) {
  if (!envelope || envelope.v !== 1 || envelope.alg !== 'x25519-box') return null;
  if (!envelope.epk || !envelope.nonce || !envelope.boxes) return null;

  const pair = await getLocalKeyPair(myUserId);
  if (!pair) return null;

  // Сначала бокс этого устройства (userId:keyId), затем старый boxes[userId].
  const candidates = [];
  if (pair.keyId) candidates.push(envelope.boxes[deviceBoxKey(myUserId, pair.keyId)]);
  candidates.push(envelope.boxes[String(myUserId)]);
  const boxB64 = candidates.find((candidate) => typeof candidate === 'string' && candidate);
  if (!boxB64) return null;

  try {
    const boxBytes = base64ToBytes(boxB64);
    const nonceBytes = base64ToBytes(envelope.nonce);
    const epkBytes = base64ToBytes(envelope.epk);
    const secretKey = base64ToBytes(pair.secretKey);
    const plainBytes = nacl.box.open(boxBytes, nonceBytes, epkBytes, secretKey);
    if (!plainBytes) return null;
    return utf8Decode(plainBytes);
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// E2E for files / voice messages (hybrid encryption)
//
// File wire format (exactly these bytes are uploaded to the server / MinIO;
// the server never sees the original file):
//   nonce (24 bytes, XSalsa20-Poly1305) || ciphertext
// The random 32-byte symmetric key never travels in the clear: it rides
// INSIDE the same x25519-box envelope as the message text. The box payload
// of a file message is a JSON string { mc: 2, t: <file name>, k: <key b64> }
// instead of plain text. This keeps the server-side envelope contract
// exactly as-is: ONE envelope per message (metadata.e2e), no new fields,
// no second envelope for the key.
// ---------------------------------------------------------------------------

/**
 * Encrypt a binary payload (file / voice recording bytes) with a fresh
 * random symmetric key. Returns { wire: Uint8Array, fileKey: Uint8Array }
 * where wire = nonce || ciphertext (what gets uploaded), or null.
 */
function encryptFilePayload(payloadBytes) {
  if (!payloadBytes || payloadBytes.length === 0) {
    return null;
  }
  const fileKey = nacl.randomBytes(nacl.secretbox.keyLength);
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const box = nacl.secretbox(payloadBytes, nonce, fileKey);
  if (!box) return null;
  const wire = new Uint8Array(nonce.length + box.length);
  wire.set(nonce, 0);
  wire.set(box, nonce.length);
  return { wire, fileKey };
}

/**
 * Build the message-box payload for an E2E file message: a JSON string
 * carrying the human-readable file name and the wrapped-in-envelope file
 * key. This string is passed through encryptForRecipients like plain text.
 */
function buildFileMessageContent(name, fileKey, mimeType) {
  if (!fileKey) return null;
  const payload = { mc: 2, t: String(name || 'Файл'), k: bytesToBase64(fileKey) };
  // The original MIME type travels INSIDE the encrypted box (the server
  // only ever sees application/octet-stream for E2E payloads), so the
  // receiving device can render voice bubbles and pick a file extension.
  if (mimeType && typeof mimeType === 'string') payload.m = mimeType;
  return JSON.stringify(payload);
}

/**
 * Parse a decrypted box payload. Returns { text, fileKey, mimeType } when
 * it is an E2E file message (mc: 2), otherwise null (ordinary text).
 */
function parseFileMessageContent(plain) {
  if (typeof plain !== 'string' || plain.indexOf('{') !== 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(plain);
  } catch (e) {
    return null;
  }
  if (!parsed || parsed.mc !== 2 || typeof parsed.t !== 'string') return null;
  let fileKey = null;
  if (typeof parsed.k === 'string') {
    try {
      const k = base64ToBytes(parsed.k);
      if (k.length === nacl.secretbox.keyLength) fileKey = k;
    } catch (e) {
      fileKey = null;
    }
  }
  return {
    text: parsed.t,
    fileKey,
    mimeType: typeof parsed.m === 'string' ? parsed.m : null,
  };
}

/**
 * Decrypt downloaded file bytes (wire = nonce || ciphertext) with the file
 * key unwrapped from the message envelope. Returns the payload or null.
 */
function decryptFilePayload(wireBytes, fileKey) {
  if (!wireBytes || !fileKey) return null;
  if (wireBytes.length <= nacl.secretbox.nonceLength) return null;
  try {
    const nonce = wireBytes.slice(0, nacl.secretbox.nonceLength);
    const ciphertext = wireBytes.slice(nacl.secretbox.nonceLength);
    return nacl.secretbox.open(ciphertext, nonce, fileKey);
  } catch (e) {
    return null;
  }
}

/**
 * Download the encrypted wire bytes (nonce || ciphertext) over HTTP and
 * decrypt them on-device. The download endpoint requires the Authorization
 * header - pass it via 'headers'. Returns the plaintext bytes or null
 * (network error, auth failure or corrupted/foreign ciphertext).
 */
async function fetchAndDecryptFile(fileUrl, fileKey, headers) {
  if (!fileUrl || !fileKey) return null;
  try {
    const response = await fetch(fileUrl, { headers: headers || {} });
    if (!response.ok) return null;
    const buffer = await response.arrayBuffer();
    return decryptFilePayload(new Uint8Array(buffer), fileKey);
  } catch (e) {
    return null;
  }
}

/**
 * Does this server message carry an E2E envelope?
 */
function getEnvelope(message) {
  if (!message || !message.metadata) return null;
  const e2e = message.metadata.e2e;
  return e2e && e2e.boxes ? e2e : null;
}

/**
 * Every recipient of a chat must have at least one active public key for
 * E2E to be usable (otherwise they would never read the message).
 * participants: array of userId strings (WITHOUT the sender).
 * keys: result of getChatKeys().
 */
function allParticipantsHaveKeys(participantUserIds, keys) {
  if (!Array.isArray(participantUserIds) || participantUserIds.length === 0) return false;
  const covered = new Set((keys || []).map((k) => String(k.userId)));
  return participantUserIds.every((uid) => covered.has(String(uid)));
}

// ---------------------------------------------------------------------------
// Chat fingerprint (safety number, этап 7 ROADMAP_NATIVE)
//
// A stable human-comparable code derived from the FULL set of active keys in
// the chat. Both sides read it out loud (in person / on the phone) and match:
// a mismatch means the key registry was tampered with (rogue device key
// injected, MITM) - the chat must be re-verified. Computed purely from data
// every participant already has (GET /api/chats/:id/keys), so it does not
// rely on the server being trusted: the server cannot fake the match without
// changing the key set, which changes the fingerprint.
// ---------------------------------------------------------------------------

/**
 * Safety-number style fingerprint of a chat's E2E key set: 60 decimal digits
 * in 5-digit groups, e.g. "01234 56789 ...". Sorted (userId, keyId,
 * publicKey) triples are hashed with SHA-512 (nacl.hash) so the same key set
 * always produces the same fingerprint on every device, while ANY change of
 * keys (rotation, new device, deactivation) produces a different one.
 * Returns null when there are no usable keys. Such a chat cannot send new
 * E2E messages until every participant has registered a compatible key.
 */
function chatFingerprint(keys) {
  if (!Array.isArray(keys) || keys.length === 0) return null;
  const triples = keys
    .filter((k) => k && k.userId && k.keyId && k.publicKey)
    .map((k) => String(k.userId) + '|' + String(k.keyId) + '|' + String(k.publicKey))
    .sort();
  if (triples.length === 0) return null;
  const digest = nacl.hash(utf8Encode('medchat-e2e-fingerprint-v1\n' + triples.join('\n')));
  // 60 decimal digits from the digest: 12 chunks of 4 bytes, each chunk
  // folded to 5 digits (mod 100000, zero-padded).
  let digits = '';
  for (let i = 0; i + 3 < digest.length && digits.length < 60; i += 4) {
    const chunk =
      (digest[i] * 0x1000000 + (digest[i + 1] << 16) + (digest[i + 2] << 8) + digest[i + 3]) % 100000;
    digits += String(chunk).padStart(5, '0');
  }
  const groups = [];
  for (let i = 0; i < 60; i += 5) {
    groups.push(digits.slice(i, i + 5));
  }
  return groups.join(' ');
}

// ---------------------------------------------------------------------------
// Olm (olm-v1) рядом с x25519-box
//
// В dev-сборке включён по умолчанию, в production — только явным флагом:
// expo.extra.olm = true в app.json или EXPO_PUBLIC_OLM=1. Нужен нативный
// модуль medcore-crypto (dev client / prebuild). В Expo Go и на web модуля нет:
// provider возвращает null, и всё работает на x25519-box без ошибок.
// olm-v1 выбирается только если у ВСЕХ участников есть ключ olm-v1.
// ---------------------------------------------------------------------------

let ExpoConstants = null;
try {
  ExpoConstants = require('expo-constants').default;
} catch (e) {
  ExpoConstants = null;
}
const OLM_ENABLED =
  olmFlag(
    ExpoConstants && ExpoConstants.expoConfig && ExpoConstants.expoConfig.extra
      ? ExpoConstants.expoConfig.extra.olm
      : undefined,
    typeof process !== 'undefined' && process.env ? process.env.EXPO_PUBLIC_OLM : undefined
  ) ||
  (typeof __DEV__ !== 'undefined' &&
    __DEV__ === true &&
    !(typeof process !== 'undefined' && process.env && process.env.EXPO_PUBLIC_OLM === '0'));

const OLM_SECRET_PREFIX = 'olm.secrets.';
const OLM_STORE_PREFIX = 'olm.store.';

async function authToken() {
  return (await AsyncStorage.getItem('authToken')) || null;
}

// Адаптер к REST: возвращает разобранное тело ответа ({ data: ... }), как web api.
async function olmRequest(method, path, body) {
  const token = await authToken();
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(API_BASE_URL + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error((data && (data.error || data.message)) || 'HTTP ' + response.status);
    err.status = response.status;
    throw err;
  }
  return data;
}

const olmApi = {
  get: (path) => olmRequest('GET', path),
  post: (path, body) => olmRequest('POST', path, body),
};

// Метаданные устройства, сессии и зашифрованный кеш: AsyncStorage (JSON).
const olmStore = {
  async get(key) {
    const raw = await AsyncStorage.getItem(OLM_STORE_PREFIX + key);
    return raw ? JSON.parse(raw) : undefined;
  },
  async put(key, value) {
    await AsyncStorage.setItem(OLM_STORE_PREFIX + key, JSON.stringify(value));
  },
  async delete(key) {
    await AsyncStorage.removeItem(OLM_STORE_PREFIX + key);
  },
};

// Ключ pickle и ключ истории: SecureStore (Keychain / Keystore), иначе AsyncStorage.
const olmSecrets = {
  async get(userId) {
    const key = OLM_SECRET_PREFIX + userId;
    let raw = null;
    if (await isSecureStoreAvailable()) {
      try {
        raw = await SecureStore.getItemAsync(key);
      } catch (e) {
        raw = null;
      }
    }
    if (!raw) raw = await AsyncStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  },
  async put(userId, value) {
    const key = OLM_SECRET_PREFIX + userId;
    const raw = JSON.stringify(value);
    if (await isSecureStoreAvailable()) {
      try {
        await SecureStore.setItemAsync(key, raw, {
          keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
        });
        return;
      } catch (e) {
        // fall back below
      }
    }
    await AsyncStorage.setItem(key, raw);
  },
};

function loadMedcoreCrypto() {
  // require, а не import: в Expo Go / web нативного модуля нет, ошибку ловит provider.
  // eslint-disable-next-line global-require
  return require('medcore-crypto');
}

const olmProvider = createOlmProvider({
  enabled: () => OLM_ENABLED,
  loadMedcore: loadMedcoreCrypto,
  build: (medcore) =>
    createOlmCrypto({
      api: olmApi,
      store: olmStore,
      secrets: olmSecrets,
      medcore,
      utf8: { encode: utf8Encode, decode: utf8Decode },
      deviceName: 'mobile',
    }),
});

/** true, если флаг включён и нативный модуль загрузился. */
function isOlmActive() {
  return olmProvider.get() !== null;
}

/**
 * Регистрирует olm-v1 ключ этого устройства на сервере (идемпотентно).
 * Без флага / без нативного модуля / при ошибке возвращает null, не бросает.
 */
async function ensureOlmRegistered(userId) {
  const olm = olmProvider.get();
  if (!olm || !userId) return null;
  try {
    return await olm.ensureOlmDevice(userId);
  } catch (e) {
    return null;
  }
}

/**
 * Все активные ключи участников чата, без фильтра по алгоритму
 * (getChatKeys оставляет только x25519-box).
 */
async function getChatKeysAll(token, chatId) {
  const result = await apiJson('/chats/' + chatId + '/keys', {
    method: 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
  });
  if (!result.ok || !result.data || !Array.isArray(result.data.data)) return [];
  chatKeysCache.set(chatId, result.data.data);
  return result.data.data;
}

/**
 * План шифрования чата: { participants, alg, latest, complete }.
 * participantUserIds ДОЛЖЕН включать отправителя. alg = 'olm-v1' только если
 * Olm доступен и ключ olm-v1 есть у всех участников, иначе 'x25519-box'.
 */
function planChatEncryption(participantUserIds, allKeys) {
  return planEncryption(participantUserIds, allKeys, isOlmActive());
}

/**
 * Конверт по плану. Ошибки olm-v1 не подменяются молча на x25519-box:
 * encryptOlm бросает, вызывающий показывает ошибку отправки (fail-closed).
 */
async function encryptWithPlan(plaintext, plan, ctx) {
  if (!plan || !plan.complete) return null;
  if (plan.alg === 'olm-v1') {
    const olm = olmProvider.get();
    if (!olm) return null;
    return olm.encryptOlm(plaintext, {
      chatId: ctx.chatId,
      myUserId: ctx.myUserId,
      participants: plan.participants.map((uid) => ({
        userId: uid,
        keyId: plan.latest[uid].keyId,
        identityKey: plan.latest[uid].publicKey,
      })),
    });
  }
  // Бокс на каждое активное устройство участника (ctx.keys — весь реестр
  // чата), иначе второе устройство не прочитает сообщение.
  const allKeys = Array.isArray(ctx.keys) ? ctx.keys : [];
  const recipients = [];
  for (const uid of plan.participants) {
    const devices = allKeys.filter(
      (key) =>
        String(key.userId) === uid &&
        (key.algorithm || 'x25519-box') === 'x25519-box' &&
        key.publicKey
    );
    const chosen = devices.length
      ? devices
      : [{ keyId: plan.latest[uid].keyId, publicKey: plan.latest[uid].publicKey }];
    for (const key of chosen) {
      recipients.push({ userId: uid, keyId: key.keyId, publicKey: key.publicKey });
    }
  }
  return encryptForRecipients(plaintext, recipients);
}

// Кеш реестра ключей чата для расшифровки olm-v1 (нужен identity key отправителя).
const chatKeysCache = new Map();

async function findOlmSender(chatId, message, envelope) {
  const match = (keys) =>
    (keys || []).find(
      (k) =>
        String(k.userId) === String(message.senderId) &&
        k.keyId === envelope.from &&
        k.algorithm === 'olm-v1'
    );
  let sender = match(chatKeysCache.get(chatId));
  if (!sender) {
    // собеседник мог зарегистрировать ключ после загрузки: перечитываем реестр
    const token = await authToken();
    if (token) sender = match(await getChatKeysAll(token, chatId));
  }
  return sender || null;
}

/**
 * Расшифровка конверта любого поддерживаемого алгоритма.
 * message: серверное сообщение ({ id, chatId, senderId }).
 * Возвращает строку или null (не удалось, нет модуля, чужое устройство).
 * Не бросает.
 */
async function decryptAnyEnvelope(envelope, message, myUserId) {
  try {
    if (envelope && envelope.alg === 'olm-v1') {
      const olm = olmProvider.get();
      if (!olm || !message) return null;
      const mine = String(message.senderId) === String(myUserId);
      const sender = mine ? null : await findOlmSender(message.chatId, message, envelope);
      if (!mine && !sender) return null;
      return await olm.decryptOlm(envelope, {
        myUserId,
        senderUserId: message.senderId,
        senderIdentityKey: sender ? sender.publicKey : undefined,
        messageId: message.id,
      });
    }
    return await decryptEnvelope(envelope, myUserId);
  } catch (e) {
    return null;
  }
}

export {
  bytesToBase64,
  base64ToBytes,
  utf8Encode,
  utf8Decode,
  getLocalKeyPair,
  getOrCreateKeyPair,
  removeLocalKeyPair,
  exportKeyPair,
  importKeyPair,
  ensureRegisteredKey,
  getChatKeys,
  deactivateKey,
  encryptForRecipients,
  decryptEnvelope,
  encryptFilePayload,
  buildFileMessageContent,
  parseFileMessageContent,
  decryptFilePayload,
  fetchAndDecryptFile,
  getEnvelope,
  allParticipantsHaveKeys,
  chatFingerprint,
  isOlmActive,
  ensureOlmRegistered,
  getChatKeysAll,
  planChatEncryption,
  encryptWithPlan,
  decryptAnyEnvelope,
};

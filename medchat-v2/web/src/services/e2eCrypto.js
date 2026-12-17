/**
 * E2E Crypto Service (web-клиент)
 * X25519 + XSalsa20-Poly1305 (tweetnacl box). Wire-формат конвертов
 * байт-в-байт совместим с мобильным клиентом (tweetnacl), desktop и
 * нативными iOS/Android (medchat-core через napi/UniFFI):
 * { v:1, alg:"x25519-box", epk, nonce, boxes: { [userId]: base64 } }.
 *
 * ХРАНЕНИЕ ПРИВАТНОГО КЛЮЧА:
 * - Генерируется X25519 keypair через tweetnacl (Web Crypto X25519 пока не везде)
 * - Приватный ключ шифруется AES-GCM (Web Crypto SubtleCrypto) ключом-обёрткой;
 *   в небезопасном контексте без SubtleCrypto (HTTP-превью) — XSalsa20-Poly1305
 *   (tweetnacl.secretbox) тем же ключом-обёрткой, plaintext не используется
 * - Ключ-обёртка: генерируется при первом визите, хранится в IndexedDB (JWK или nacl-ключ)
 * - Зашифрованный приватный ключ + IV + salt хранятся в IndexedDB (object store "e2e_keys")
 * - Это честный компромисс браузера: нет Keychain/Keystore, но ключ не лежит в открытом виде
 *   в localStorage. Атакующий нужен доступ к IndexedDB + извлечённый wrapping key.
 */

import nacl from "tweetnacl";
import { api } from "./api";
import {
  createDeviceIdentity,
  deserializeIdentity,
  publishedIdentity,
  serializeIdentity,
} from "./v3Chat";

const KEYPAIR_PREFIX = "e2e.keypair.";
const DB_NAME = "medchat-e2e";
const DB_VERSION = 1;
const STORE_NAME = "e2e_keys";
const WRAPPING_KEY_NAME = "wrapping-key";

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_CHARS[b0 >> 2];
    out += B64_CHARS[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64_CHARS[((b1 & 15) << 2) | (b2 >> 6)] : "=";
    out += i + 2 < bytes.length ? B64_CHARS[b2 & 63] : "=";
  }
  return out;
}

function base64ToBytes(str) {
  const clean = str.replace(/=+$/, "");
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

function base64UrlToBytes(str) {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  return base64ToBytes(b64);
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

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
  let out = "";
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

function storageKey(userId) {
  return KEYPAIR_PREFIX + userId;
}

// --- IndexedDB helpers ---

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
  });
}

async function dbGet(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const request = store.get(key);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function dbPut(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const request = store.put(value, key);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

async function dbDelete(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    const request = store.delete(key);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

// --- Web Crypto wrapping key ---

function hasSubtleCrypto() {
  return !!(globalThis.crypto && globalThis.crypto.subtle);
}

async function getOrCreateWrappingKey({ mustExist = false } = {}) {
  const stored = await dbGet(WRAPPING_KEY_NAME);
  if (stored) {
    if (stored.v === 2 && stored.alg === "nacl-secretbox") {
      const key = base64ToBytes(String(stored.key || ""));
      if (key.length !== nacl.secretbox.keyLength) {
        throw new Error("Ключ защиты E2E-хранилища повреждён. Входящие ключи не будут пересозданы; требуется безопасное восстановление.");
      }
      return { kind: "nacl", key };
    }
    if (!hasSubtleCrypto()) {
      // An existing AES-GCM wrapper needs Web Crypto; never replace it here.
      throw new Error("Ключ защиты E2E-хранилища повреждён. Входящие ключи не будут пересозданы; требуется безопасное восстановление.");
    }
    try {
      return {
        kind: "aes",
        key: await crypto.subtle.importKey(
          "jwk",
          stored,
          { name: "AES-GCM", length: 256 },
          false,
          ["encrypt", "decrypt", "wrapKey", "unwrapKey"]
        ),
      };
    } catch (error) {
      // Never replace a damaged wrapper: encrypted identity records may still
      // depend on it, and silently rotating it would strand their private keys.
      throw new Error("Ключ защиты E2E-хранилища повреждён. Входящие ключи не будут пересозданы; требуется безопасное восстановление.");
    }
  }

  if (mustExist) {
    throw new Error("Ключ защиты E2E-хранилища отсутствует. Новая identity не будет создана поверх старых зашифрованных данных.");
  }

  // A new wrapper is allowed only when creating a genuinely new identity or
  // migrating a legacy plaintext record that is still available.
  if (!hasSubtleCrypto()) {
    // Insecure context (plain HTTP preview): SubtleCrypto is unavailable, but
    // tweetnacl.secretbox needs only getRandomValues and keeps the private key
    // encrypted at rest in IndexedDB.
    const key = nacl.randomBytes(nacl.secretbox.keyLength);
    await dbPut(WRAPPING_KEY_NAME, { v: 2, alg: "nacl-secretbox", key: bytesToBase64(key) });
    return { kind: "nacl", key };
  }

  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt", "wrapKey", "unwrapKey"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", key);
  await dbPut(WRAPPING_KEY_NAME, jwk);
  return { kind: "aes", key };
}

async function wrapKey(wrappingKey, rawKey) {
  // rawKey is Uint8Array (32 bytes for X25519 private key)
  if (wrappingKey.kind === "nacl") {
    const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const boxed = nacl.secretbox(rawKey, nonce, wrappingKey.key);
    return { iv: bytesToBase64Url(nonce), data: bytesToBase64Url(boxed) };
  }
  const iv = crypto.getRandomValues(new Uint8Array(12)); // 96-bit IV for AES-GCM
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    wrappingKey.key,
    rawKey
  );
  return { iv: bytesToBase64Url(iv), data: bytesToBase64Url(new Uint8Array(encrypted)) };
}

async function unwrapKey(wrappingKey, wrapped) {
  const iv = base64UrlToBytes(wrapped.iv);
  const data = base64UrlToBytes(wrapped.data);
  if (wrappingKey.kind === "nacl") {
    const opened = nacl.secretbox.open(data, iv, wrappingKey.key);
    if (!opened) {
      throw new Error("Ключ защиты E2E-хранилища повреждён. Входящие ключи не будут пересозданы; требуется безопасное восстановление.");
    }
    return opened;
  }
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    wrappingKey.key,
    data
  );
  return new Uint8Array(decrypted);
}

// --- Key pair storage (encrypted in IndexedDB) ---

async function getLocalKeyPair(userId) {
  // First check legacy localStorage for migration. A malformed legacy record
  // is an error, not permission to silently create a replacement identity.
  const legacyRaw = localStorage.getItem(storageKey(userId));
  if (legacyRaw) {
    let parsed;
    try {
      parsed = JSON.parse(legacyRaw);
    } catch (error) {
      throw new Error("Старая запись E2E-ключа повреждена. Новая identity не будет создана автоматически.");
    }
    if (!parsed || !parsed.keyId || !parsed.publicKey || !parsed.secretKey) {
      throw new Error("Старая запись E2E-ключа неполная. Новая identity не будет создана автоматически.");
    }
    await migrateLegacyKey(userId, parsed);
    localStorage.removeItem(storageKey(userId));
    return parsed;
  }

  const stored = await dbGet(storageKey(userId));
  if (!stored) return null;

  // Existing ciphertext requires its original wrapping key. Do not generate
  // a new one if it is missing or damaged.
  const wrappingKey = await getOrCreateWrappingKey({ mustExist: true });
  const secretKeyBytes = await unwrapKey(wrappingKey, stored.wrappedSecretKey);
  if (secretKeyBytes.length !== nacl.box.secretKeyLength) {
    throw new Error("Сохранённый E2E-ключ имеет неверную длину. Новая identity не будет создана автоматически.");
  }

  return {
    keyId: stored.keyId,
    publicKey: stored.publicKey,
    secretKey: bytesToBase64(secretKeyBytes),
    createdAt: stored.createdAt,
  };
}

async function migrateLegacyKey(userId, legacyRecord) {
  const wrappingKey = await getOrCreateWrappingKey();
  const secretKeyBytes = base64ToBytes(legacyRecord.secretKey);
  const wrapped = await wrapKey(wrappingKey, secretKeyBytes);
  const record = {
    keyId: legacyRecord.keyId,
    publicKey: legacyRecord.publicKey,
    wrappedSecretKey: wrapped,
    createdAt: legacyRecord.createdAt,
  };
  await dbPut(storageKey(userId), record);
}

async function getOrCreateKeyPair(userId) {
  const existing = await getLocalKeyPair(userId);
  if (existing) return existing;

  const pair = nacl.box.keyPair();
  const keyId = randomKeyId();
  const createdAt = new Date().toISOString();

  const wrappingKey = await getOrCreateWrappingKey();
  const secretKeyBytes = new Uint8Array(pair.secretKey);
  const wrapped = await wrapKey(wrappingKey, secretKeyBytes);

  const record = {
    keyId,
    publicKey: bytesToBase64(pair.publicKey),
    wrappedSecretKey: wrapped,
    createdAt,
  };
  await dbPut(storageKey(userId), record);

  return {
    keyId,
    publicKey: record.publicKey,
    secretKey: bytesToBase64(secretKeyBytes),
    createdAt,
  };
}

function randomKeyId() {
  const raw = nacl.randomBytes(12);
  return "web-" + bytesToBase64(raw).replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

// --- Envelope v3 device material (Ed25519 signing + optional ML-KEM) ---
// Kept beside the x25519 device key instead of replacing it: one device keeps
// one registry record and one keyId, and the PQ key published with it is the
// one bound to that exchange key.

function v3MaterialKey(userId) {
  return "v3.material." + String(userId);
}

function sameBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

async function readV3Identity(userId) {
  const stored = await dbGet(v3MaterialKey(userId));
  if (!stored) return null;
  const wrappingKey = await getOrCreateWrappingKey({ mustExist: true });
  const raw = await unwrapKey(wrappingKey, stored.wrappedIdentity);
  return deserializeIdentity(JSON.parse(utf8Decode(raw)));
}

async function writeV3Identity(userId, identity) {
  const wrappingKey = await getOrCreateWrappingKey();
  await dbPut(v3MaterialKey(userId), {
    wrappedIdentity: await wrapKey(
      wrappingKey,
      utf8Encode(JSON.stringify(serializeIdentity(identity)))
    ),
    createdAt: new Date().toISOString(),
  });
}

// Identity for envelope v3: the device's existing x25519 secret is reused (one
// registry record per device), the signing key is created once and kept, and an
// ML-KEM-768 key is published unless the caller opts out (withPq: false keeps
// this device classic-only).
async function ensureV3Identity(userId, { withPq = true } = {}) {
  const pair = await getOrCreateKeyPair(userId);
  const devicePublicKey = base64ToBytes(pair.publicKey);
  const stored = await readV3Identity(userId);
  if (
    stored &&
    sameBytes(stored.publicKey, devicePublicKey) &&
    (stored.pq || !withPq)
  ) {
    return stored;
  }
  // Первое устройство, смена ключа устройства или включение PQ: идентичность
  // привязана к текущему x25519-ключу, иначе конверт на это устройство не
  // расшифруется своим же секретом.
  const fresh = createDeviceIdentity({
    withPq,
    randomness: { x25519SecretKey: base64ToBytes(pair.secretKey) },
  });
  await writeV3Identity(userId, fresh);
  return fresh;
}

// Регистрация публичного ключа устройства (upsert по (userId, keyId)).
// Если сервер отклоняет ключ, вызывающий код должен показать ошибку и
// заблокировать отправку: plaintext-fallback запрещён.
// The v3 halves (signing key, ML-KEM key) are published on the same record so a
// peer can seal a per-device v3 envelope; without them the relay falls back to
// v1 envelopes for every recipient, which is why their absence is visible.
async function ensureRegisteredKey(userId, { withPq = true } = {}) {
  const pair = await getOrCreateKeyPair(userId);
  const identity = await ensureV3Identity(userId, { withPq });
  const published = publishedIdentity(identity);
  await api.post("/api/keys", {
    keyId: pair.keyId,
    publicKey: pair.publicKey,
    algorithm: "x25519-box",
    deviceName: "web",
    signingPublicKey: published.signingPublicKey,
    pqPublicKey: published.pqPublicKey,
  });
  return pair;
}

// Бокс конкретного устройства: "<userId>:<keyId>".
function deviceBoxKey(userId, keyId) {
  return String(userId) + ":" + String(keyId);
}

function encryptForRecipients(plaintext, recipientKeys) {
  if (!plaintext || !Array.isArray(recipientKeys) || recipientKeys.length === 0) {
    return null;
  }
  const ephemeral = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const messageBytes = utf8Encode(plaintext);
  const boxes = {};
  // Устаревший вид boxes[userId] для клиентов без поддержки нескольких
  // устройств: там остаётся бокс самого свежего ключа (реестр идёт ASC).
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
  if (Object.keys(boxes).length === 0) {
    return null;
  }
  return {
    v: 1,
    alg: "x25519-box",
    epk: bytesToBase64(ephemeral.publicKey),
    nonce: bytesToBase64(nonce),
    boxes,
  };
}

async function decryptEnvelope(envelope, myUserId) {
  if (!envelope || envelope.v !== 1 || envelope.alg !== "x25519-box") return null;
  if (!envelope.epk || !envelope.nonce || !envelope.boxes) return null;
  const pair = await getLocalKeyPair(myUserId);
  if (!pair) return null;
  // Сначала бокс этого устройства (keyId), затем старый boxes[userId].
  const candidates = [];
  if (pair.keyId) candidates.push(envelope.boxes[deviceBoxKey(myUserId, pair.keyId)]);
  candidates.push(envelope.boxes[String(myUserId)]);
  const boxB64 = candidates.find((candidate) => typeof candidate === "string" && candidate);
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

function getEnvelope(message) {
  if (!message || !message.metadata) return null;
  const e2e = message.metadata.e2e;
  return e2e && e2e.boxes ? e2e : null;
}

// Файловое E2E-сообщение: payload бокса — JSON { mc: 2, t: имя, k: ключ }.
// `fileKey` — байты симметричного ключа из конверта: без него скачать файл
// нельзя, поэтому возвращаем сам ключ, а не только признак его наличия.
function parseFileMessageContent(plain) {
  if (typeof plain !== "string" || plain.indexOf("{") !== 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(plain);
  } catch (e) {
    return null;
  }
  if (!parsed || parsed.mc !== 2 || typeof parsed.t !== "string") return null;
  let fileKey = null;
  if (typeof parsed.k === "string") {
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
    mimeType: typeof parsed.m === "string" ? parsed.m : null,
    hasFileKey: fileKey !== null,
  };
}

// Скачанные байты файла — nonce (24) || ciphertext XSalsa20-Poly1305.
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


// Ratchet-payload (Double Ratchet внутри конверта): { "t": "r1",
// "k": <keyId отправителя>, "w": <wire> }. Собственный разбор для web-клиента
// живёт в services/ratchetChat.js (там же расшифровка); этот хелпер оставлен
// для совместимости с тестами и внешними скриптами.
function isRatchetPayload(plain) {
  if (typeof plain !== "string" || plain.indexOf("{") !== 0) return false;
  try {
    const parsed = JSON.parse(plain);
    return !!(parsed && parsed.t === "r1" && parsed.k && parsed.w);
  } catch (e) {
    return false;
  }
}

// Импорт ключа, полученного из резервной копии на другом устройстве:
// секрет снова заворачивается ключом этого устройства и кладётся в IndexedDB.
async function importKeyPair(userId, { keyId, publicKey, secretKey, createdAt }) {
  if (!keyId || !publicKey || !secretKey) {
    throw new Error("Некорректная резервная копия ключа");
  }
  const wrappingKey = await getOrCreateWrappingKey();
  const wrapped = await wrapKey(wrappingKey, base64ToBytes(secretKey));
  const record = {
    keyId,
    publicKey,
    wrappedSecretKey: wrapped,
    createdAt: createdAt || new Date().toISOString(),
  };
  await dbPut(storageKey(userId), record);
  return { keyId, publicKey, secretKey, createdAt: record.createdAt };
}

// Удаление ключей (logout, смена аккаунта)
async function removeLocalKeyPair(userId) {
  await dbDelete(storageKey(userId));
  localStorage.removeItem(storageKey(userId)); // legacy cleanup
}

// --- Device pairing (§5.3): полный identity-бандл для переноса ---
// Старое устройство экспортирует x25519-ключ устройства и v3-материал
// (подпись Ed25519 + ML-KEM) внутрь запечатанного payload; секреты живут
// только в шифротексте, серверу достаётся ciphertext без ключей.

async function exportIdentityBundle(userId) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) return null;
  const identity = await readV3Identity(userId);
  return {
    keyId: pair.keyId,
    publicKey: pair.publicKey,
    secretKey: pair.secretKey,
    createdAt: pair.createdAt,
    v3Identity: identity ? JSON.parse(serializeIdentity(identity)) : null,
  };
}

async function importIdentityBundle(userId, bundle) {
  if (!bundle || !bundle.keyId || !bundle.publicKey || !bundle.secretKey) {
    throw new Error("Некорректный бандл сопряжения устройств");
  }
  const imported = await importKeyPair(userId, bundle);
  if (bundle.v3Identity) {
    await writeV3Identity(
      userId,
      deserializeIdentity(JSON.stringify(bundle.v3Identity))
    );
  }
  return imported;
}

export {
  bytesToBase64,
  base64ToBytes,
  utf8Encode,
  utf8Decode,
  getLocalKeyPair,
  getOrCreateKeyPair,
  ensureRegisteredKey,
  ensureV3Identity,
  encryptForRecipients,
  decryptEnvelope,
  getEnvelope,
  parseFileMessageContent,
  decryptFilePayload,
  isRatchetPayload,
  removeLocalKeyPair,
  importKeyPair,
  exportIdentityBundle,
  importIdentityBundle,
};
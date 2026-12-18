/**
 * Сквозное шифрование звонка на мобильном клиенте.
 *
 * Алгоритм и формат совпадают с web/src/services/callCrypto.js: X25519 +
 * HKDF-SHA256 выводит направленные ключи AES-256-GCM и код сверки SAS.
 * react-native-webrtc не поддерживает Encoded Transform, поэтому мобильный
 * клиент использует производные ключи для SAS, а медиа защищено DTLS-SRTP.
 */
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { gcm } from '@noble/ciphers/aes';

const AAD_PREFIX = 'loomed-call-v1:';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_REPLAY_CACHE = 4096;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes) {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63] + B64[(n >>> 6) & 63] + B64[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63] + '==';
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63] + B64[(n >>> 6) & 63] + '=';
  }
  return out;
}

export function base64ToBytes(text) {
  const clean = String(text).replace(/[^A-Za-z0-9+/=]/g, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '=') break;
    const value = B64.indexOf(ch);
    if (value < 0) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >>> bits) & 255);
    }
  }
  return new Uint8Array(out);
}

export function utf8Encode(text) {
  const str = String(text);
  const bytes = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 63),
        0x80 | ((code >> 6) & 63),
        0x80 | (code & 63)
      );
    }
  }
  return new Uint8Array(bytes);
}

function concat(...arrays) {
  const total = arrays.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of arrays) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function randomBytes(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function generateCallKeyPair() {
  const secretKey = x25519.utils.randomPrivateKey();
  const publicKey = x25519.getPublicKey(secretKey);
  return { secretKey: bytesToBase64(secretKey), publicKey: bytesToBase64(publicKey) };
}

/**
 * @param {{ callId: string, role: 'caller' | 'callee', mySecretKey: string, peerPublicKey: string }} params
 */
export function deriveCallSession({ callId, role, mySecretKey, peerPublicKey }) {
  if (role !== 'caller' && role !== 'callee') throw new Error('CALL_ROLE_INVALID');
  if (!callId || typeof callId !== 'string') throw new Error('CALL_ID_INVALID');
  let shared;
  try {
    shared = x25519.getSharedSecret(base64ToBytes(mySecretKey), base64ToBytes(peerPublicKey));
  } catch (error) {
    throw new Error('CALL_KEY_INVALID');
  }
  if (!shared || shared.length !== KEY_BYTES || shared.every((byte) => byte === 0)) {
    throw new Error('CALL_KEY_INVALID');
  }
  const okm = hkdf(
    sha256,
    shared,
    utf8Encode(AAD_PREFIX + callId),
    utf8Encode('media'),
    4 * KEY_BYTES
  );
  const callerAudio = okm.slice(0, KEY_BYTES);
  const callerVideo = okm.slice(KEY_BYTES, 2 * KEY_BYTES);
  const calleeAudio = okm.slice(2 * KEY_BYTES, 3 * KEY_BYTES);
  const calleeVideo = okm.slice(3 * KEY_BYTES, 4 * KEY_BYTES);
  const sendKeys = role === 'caller'
    ? { audio: callerAudio, video: callerVideo }
    : { audio: calleeAudio, video: calleeVideo };
  const recvKeys = role === 'caller'
    ? { audio: calleeAudio, video: calleeVideo }
    : { audio: callerAudio, video: callerVideo };
  const myPublicKey = bytesToBase64(x25519.getPublicKey(base64ToBytes(mySecretKey)));
  return { sendKeys, recvKeys, sas: computeSas({ callId, publicKeys: [myPublicKey, peerPublicKey] }) };
}

/**
 * Короткий код сверки (6 цифр), одинаковый на обеих сторонах и совпадающий с вебом.
 */
export function computeSas({ callId, publicKeys }) {
  const sorted = [...publicKeys].map(String).sort();
  const digest = sha256(utf8Encode(['loomed-call-sas-v1', String(callId), ...sorted].join(':')));
  const value =
    (((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0) % 1000000;
  const digits = String(value).padStart(6, '0');
  return digits.slice(0, 3) + ' ' + digits.slice(3);
}

/**
 * Шифр кадров одного направления и вида медиа (совместим с веб-версией).
 */
export function createFrameCipher({ key, callId, kind }) {
  if (!key || key.length !== KEY_BYTES) throw new Error('CALL_KEY_INVALID');
  if (!callId) throw new Error('CALL_ID_INVALID');
  if (kind !== 'audio' && kind !== 'video') throw new Error('CALL_KIND_INVALID');
  const aad = utf8Encode(AAD_PREFIX + callId + ':' + kind);
  const prefix = randomBytes(4);
  const seen = new Set();
  let counter = 0;

  function nonceFor(value) {
    const nonce = new Uint8Array(NONCE_BYTES);
    nonce.set(prefix, 0);
    const view = new DataView(nonce.buffer);
    view.setUint32(4, Math.floor(value / 0x100000000));
    view.setUint32(8, value >>> 0);
    return nonce;
  }

  return {
    encrypt(plaintext) {
      if (!(plaintext instanceof Uint8Array)) throw new Error('CALL_FRAME_INVALID');
      if (counter > 0xffffffff * 0x100000000) throw new Error('CALL_NONCE_EXHAUSTED');
      const nonce = nonceFor(counter);
      counter += 1;
      const sealed = gcm(key, nonce, aad).encrypt(plaintext);
      return concat(nonce, sealed);
    },
    decrypt(frame) {
      if (!(frame instanceof Uint8Array) || frame.length < NONCE_BYTES + TAG_BYTES) {
        throw new Error('CALL_FRAME_INVALID');
      }
      const nonce = frame.slice(0, NONCE_BYTES);
      const nonceKey = bytesToBase64(nonce);
      if (seen.has(nonceKey)) throw new Error('CALL_FRAME_REPLAY');
      let plain;
      try {
        plain = gcm(key, nonce, aad).decrypt(frame.slice(NONCE_BYTES));
      } catch (error) {
        throw new Error('CALL_FRAME_AUTH_FAILED');
      }
      if (seen.size >= MAX_REPLAY_CACHE) {
        const oldest = seen.values().next().value;
        seen.delete(oldest);
      }
      seen.add(nonceKey);
      return plain;
    },
  };
}

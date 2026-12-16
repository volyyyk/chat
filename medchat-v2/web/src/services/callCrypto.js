/**
 * Сквозное шифрование медиа 1:1 звонка.
 *
 * Эфемерные ключи X25519 обеих сторон обмениваются через сигналинг (сервер
 * видит только публичные половины). Из общего секрета HKDF-SHA256 выводит
 * четыре ключа AES-256-GCM: по одному направлению на каждый вид медиа
 * (звук/видео). Итоговые RTP-кадры шифруются до DTLS-SRTP, поэтому relay и
 * TURN не могут прочитать или подменить содержимое. Короткий код SAS стороны
 * сравнивают голосом, чтобы исключить подмену публичных ключей посредником.
 */
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { gcm } from '@noble/ciphers/aes';

const encoder = new TextEncoder();
const AAD_PREFIX = 'loomed-call-v1:';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_REPLAY_CACHE = 4096;

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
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
  return { secretKey: toBase64(secretKey), publicKey: toBase64(publicKey) };
}

/**
 * @param {{ callId: string, role: 'caller' | 'callee', mySecretKey: string, peerPublicKey: string }} params
 */
export function deriveCallSession({ callId, role, mySecretKey, peerPublicKey }) {
  if (role !== 'caller' && role !== 'callee') throw new Error('CALL_ROLE_INVALID');
  if (!callId || typeof callId !== 'string') throw new Error('CALL_ID_INVALID');
  let shared;
  try {
    shared = x25519.getSharedSecret(fromBase64(mySecretKey), fromBase64(peerPublicKey));
  } catch (error) {
    throw new Error('CALL_KEY_INVALID');
  }
  if (!shared || shared.length !== KEY_BYTES || shared.every((byte) => byte === 0)) {
    throw new Error('CALL_KEY_INVALID');
  }
  const okm = hkdf(
    sha256,
    shared,
    encoder.encode(AAD_PREFIX + callId),
    encoder.encode('media'),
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
  return { sendKeys, recvKeys, sas: computeSas({ callId, publicKeys: [mySecretKeyToPublic(mySecretKey), peerPublicKey] }) };
}

function mySecretKeyToPublic(secretKey) {
  return toBase64(x25519.getPublicKey(fromBase64(secretKey)));
}

/**
 * Короткий код сверки (6 цифр), одинаковый на обеих сторонах.
 */
export function computeSas({ callId, publicKeys }) {
  const sorted = [...publicKeys].map(String).sort();
  const digest = sha256(encoder.encode(['loomed-call-sas-v1', String(callId), ...sorted].join(':')));
  const value =
    (((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0) % 1000000;
  const digits = String(value).padStart(6, '0');
  return digits.slice(0, 3) + ' ' + digits.slice(3);
}

/**
 * Шифр кадров одного направления и вида медиа. Nonce = 4 случайных байта +
 * 8-байтный счётчик; повторы nonce и уже принятые кадры отклоняются.
 */
export function createFrameCipher({ key, callId, kind }) {
  if (!key || key.length !== KEY_BYTES) throw new Error('CALL_KEY_INVALID');
  if (!callId) throw new Error('CALL_ID_INVALID');
  if (kind !== 'audio' && kind !== 'video') throw new Error('CALL_KIND_INVALID');
  const aad = encoder.encode(AAD_PREFIX + callId + ':' + kind);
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
      const nonceKey = toBase64(nonce);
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

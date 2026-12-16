/**
 * Сквозное шифрование медиа группового звонка (frame-level).
 *
 * Каждый участник на каждый epoch генерирует свой sender key (32 случайных
 * байта). Ключ доставляется каждому остальному участнику в персональной
 * обёртке: X25519(мой секрет, публичный ключ получателя) → HKDF-SHA256 →
 * AES-256-GCM с AAD, привязанным к callId, epoch, отправителю и получателю.
 *
 * Медиакадры шифруются AES-256-GCM под sender key отправителя. Заголовок
 * кадра содержит версию, epoch и nonce (4 случайных байта + 8-байтный
 * счётчик); AAD привязан к callId, epoch, senderId и виду медиа. Получатель
 * отклоняет старые epoch, повторы nonce и любую подмену байтов.
 *
 * Сервер видит только публичные ключи, epoch и непрозрачные обёртки; ключи
 * и медиаданные в сигналинг не попадают.
 */
import { x25519 } from '@noble/curves/ed25519';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { gcm } from '@noble/ciphers/aes';

const encoder = new TextEncoder();
const PREFIX = 'loomed-group-call-v1:';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const FRAME_VERSION = 1;
const FRAME_HEADER_BYTES = 1 + 4 + NONCE_BYTES;
const MAX_EPOCH = 0xffffffff;
const MAX_REPLAY_CACHE = 8192;
const MAX_ENVELOPE_CHARS = 512;

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error('GROUP_ENCODING_INVALID');
  }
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

function validateEpoch(epoch) {
  if (!Number.isInteger(epoch) || epoch < 0 || epoch > MAX_EPOCH) {
    throw new Error('GROUP_EPOCH_INVALID');
  }
}

function validateId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 80) {
    throw new Error('GROUP_ID_INVALID');
  }
  return value;
}

function validateKind(kind) {
  if (kind !== 'audio' && kind !== 'video') throw new Error('GROUP_KIND_INVALID');
  return kind;
}

export function generateGroupKeyPair() {
  const secretKey = x25519.utils.randomPrivateKey();
  const publicKey = x25519.getPublicKey(secretKey);
  return { secretKey: toBase64(secretKey), publicKey: toBase64(publicKey) };
}

export function generateSenderKey() {
  for (;;) {
    const key = randomBytes(KEY_BYTES);
    if (key.some((byte) => byte !== 0)) return key;
  }
}

export function computeGroupSas({ callId, epoch, publicKeys }) {
  validateId(callId);
  validateEpoch(epoch);
  if (!Array.isArray(publicKeys) || publicKeys.length === 0) throw new Error('GROUP_KEY_INVALID');
  const sorted = [...publicKeys].map(String).sort();
  const digest = sha256(encoder.encode([PREFIX + 'sas', callId, epoch, ...sorted].join(':')));
  const value = (((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0) % 1000000;
  const digits = String(value).padStart(6, '0');
  return digits.slice(0, 3) + ' ' + digits.slice(3);
}

function derivePairwiseKey({ callId, mySecretKey, peerPublicKey }) {
  validateId(callId);
  let shared;
  try {
    shared = x25519.getSharedSecret(fromBase64(mySecretKey), fromBase64(peerPublicKey));
  } catch (error) {
    throw new Error('GROUP_KEY_INVALID');
  }
  if (!shared || shared.length !== KEY_BYTES || shared.every((byte) => byte === 0)) {
    throw new Error('GROUP_KEY_INVALID');
  }
  return hkdf(
    sha256,
    shared,
    encoder.encode(PREFIX + 'wrap-salt:' + callId),
    encoder.encode(PREFIX + 'sender-key-wrap'),
    KEY_BYTES
  );
}

function keyWrapAad({ callId, epoch, senderId, recipientId }) {
  return encoder.encode([PREFIX + 'key', callId, epoch, senderId, recipientId].join(':'));
}

export function sealSenderKey({
  callId,
  epoch,
  senderId,
  recipientId,
  senderSecretKey,
  recipientPublicKey,
  senderKey,
}) {
  validateId(callId);
  validateEpoch(epoch);
  validateId(senderId);
  validateId(recipientId);
  if (!(senderKey instanceof Uint8Array) || senderKey.length !== KEY_BYTES) {
    throw new Error('GROUP_KEY_INVALID');
  }
  const pairwise = derivePairwiseKey({
    callId,
    mySecretKey: senderSecretKey,
    peerPublicKey: recipientPublicKey,
  });
  const nonce = randomBytes(NONCE_BYTES);
  const aad = keyWrapAad({ callId, epoch, senderId, recipientId });
  const sealed = gcm(pairwise, nonce, aad).encrypt(senderKey);
  return toBase64(concat(nonce, sealed));
}

export function openSenderKey({
  callId,
  epoch,
  senderId,
  recipientId,
  recipientSecretKey,
  senderPublicKey,
  envelope,
}) {
  validateId(callId);
  validateEpoch(epoch);
  validateId(senderId);
  validateId(recipientId);
  if (typeof envelope !== 'string' || envelope.length > MAX_ENVELOPE_CHARS) {
    throw new Error('GROUP_KEY_UNWRAP_FAILED');
  }
  let bytes;
  try {
    bytes = fromBase64(envelope);
  } catch (error) {
    throw new Error('GROUP_KEY_UNWRAP_FAILED');
  }
  if (bytes.length !== NONCE_BYTES + KEY_BYTES + TAG_BYTES) {
    throw new Error('GROUP_KEY_UNWRAP_FAILED');
  }
  let pairwise;
  try {
    pairwise = derivePairwiseKey({
      callId,
      mySecretKey: recipientSecretKey,
      peerPublicKey: senderPublicKey,
    });
  } catch (error) {
    throw new Error('GROUP_KEY_UNWRAP_FAILED');
  }
  const nonce = bytes.slice(0, NONCE_BYTES);
  const aad = keyWrapAad({ callId, epoch, senderId, recipientId });
  let key;
  try {
    key = gcm(pairwise, nonce, aad).decrypt(bytes.slice(NONCE_BYTES));
  } catch (error) {
    throw new Error('GROUP_KEY_UNWRAP_FAILED');
  }
  if (!key || key.length !== KEY_BYTES || key.every((byte) => byte === 0)) {
    throw new Error('GROUP_KEY_UNWRAP_FAILED');
  }
  return key;
}

function frameAad({ callId, epoch, senderId, kind }) {
  return encoder.encode([PREFIX + 'frame', callId, epoch, senderId, kind].join(':'));
}

function writeUint32BE(target, offset, value) {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readUint32BE(source, offset) {
  return (
    ((source[offset] << 24) | (source[offset + 1] << 16) | (source[offset + 2] << 8) | source[offset + 3]) >>> 0
  );
}

function nonceFor(prefix, counter) {
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce.set(prefix, 0);
  const high = Math.floor(counter / 0x100000000);
  nonce[4] = (high >>> 24) & 0xff;
  nonce[5] = (high >>> 16) & 0xff;
  nonce[6] = (high >>> 8) & 0xff;
  nonce[7] = high & 0xff;
  nonce[8] = (counter >>> 24) & 0xff;
  nonce[9] = (counter >>> 16) & 0xff;
  nonce[10] = (counter >>> 8) & 0xff;
  nonce[11] = counter & 0xff;
  return nonce;
}

function validateCipherParams({ key, callId, epoch, senderId, kind }) {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES) throw new Error('GROUP_KEY_INVALID');
  validateId(callId);
  validateEpoch(epoch);
  validateId(senderId);
  validateKind(kind);
}

export function createGroupFrameCipher({ key, callId, epoch, senderId, kind }) {
  validateCipherParams({ key, callId, epoch, senderId, kind });
  const aad = frameAad({ callId, epoch, senderId, kind });
  const prefix = randomBytes(4);
  let counter = 0;

  return {
    encrypt(plaintext) {
      if (!(plaintext instanceof Uint8Array)) throw new Error('GROUP_FRAME_INVALID');
      if (counter > Number.MAX_SAFE_INTEGER) throw new Error('GROUP_NONCE_EXHAUSTED');
      const nonce = nonceFor(prefix, counter);
      counter += 1;
      const sealed = gcm(key, nonce, aad).encrypt(plaintext);
      const header = new Uint8Array(FRAME_HEADER_BYTES);
      header[0] = FRAME_VERSION;
      writeUint32BE(header, 1, epoch);
      header.set(nonce, 5);
      return concat(header, sealed);
    },
  };
}

export function createGroupFrameReceiver({ key, callId, epoch, senderId, kind }) {
  validateCipherParams({ key, callId, epoch, senderId, kind });
  const aad = frameAad({ callId, epoch, senderId, kind });
  const seen = new Set();

  return {
    decrypt(frame) {
      if (!(frame instanceof Uint8Array) || frame.length < FRAME_HEADER_BYTES + TAG_BYTES) {
        throw new Error('GROUP_FRAME_INVALID');
      }
      if (frame[0] !== FRAME_VERSION) throw new Error('GROUP_FRAME_VERSION');
      const frameEpoch = readUint32BE(frame, 1);
      if (frameEpoch !== epoch) throw new Error('GROUP_FRAME_EPOCH_MISMATCH');
      const nonce = frame.slice(5, 5 + NONCE_BYTES);
      const nonceKey = toBase64(nonce);
      if (seen.has(nonceKey)) throw new Error('GROUP_FRAME_REPLAY');
      let plain;
      try {
        plain = gcm(key, nonce, aad).decrypt(frame.slice(FRAME_HEADER_BYTES));
      } catch (error) {
        throw new Error('GROUP_FRAME_AUTH_FAILED');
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

/**
 * Device pairing service (mobile-клиент, §5.3).
 *
 * Тот же протокол, что на вебе: старое устройство создаёт сессию и
 * подтверждает клейм (шифруя identity-бандл к эфемерному ключу нового
 * устройства), новое — клеймит код, ждёт подтверждения и расшифровывает
 * запечатанный payload своим эфемерным секретом. Секреты не попадают в
 * логи, в trace и в URL: код сопряжения живёт только в памяти экрана.
 */

import nacl from 'tweetnacl';
import { apiRequest } from './apiRequest';
import { getLocalKeyPair, importKeyPair } from './e2eCryptoService';
import { traceEvent } from './trace';

const unwrap = (res) => (res && res.data !== undefined ? res.data : res);

// --- Старое устройство ------------------------------------------------------

export async function createPairingSession({ token, userId }) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) throw new Error('Локальный E2E-ключ не найден');
  const res = await apiRequest(token, 'POST', '/api/devices/pairing/sessions', {
    initiatorKeyId: pair.keyId,
    oldEphemeralPublicKey: pair.publicKey,
  });
  traceEvent({ component: 'pairing', eventType: 'pairing.session_created', result: 'ok' });
  return unwrap(res);
}

export async function getPairingStatus({ token, pairingId }) {
  const res = await apiRequest(
    token,
    'GET',
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}`
  );
  return unwrap(res);
}

export async function approvePairing({ token, userId, pairingId, newEphemeralPublicKey }) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) throw new Error('Локальный E2E-ключ не найден');

  const recipientPk = base64ToBytes(newEphemeralPublicKey);
  if (recipientPk.length !== nacl.box.publicKeyLength) {
    throw new Error('Публичный ключ нового устройства некорректен');
  }
  const ephemeral = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const boxed = nacl.box(
    utf8Bytes(JSON.stringify({
      keyId: pair.keyId,
      publicKey: pair.publicKey,
      secretKey: pair.secretKey,
      createdAt: pair.createdAt,
    })),
    nonce,
    recipientPk,
    ephemeral.secretKey
  );
  const sealedPayload = JSON.stringify({
    v: 1,
    alg: 'x25519-box',
    epk: bytesToBase64(ephemeral.publicKey),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(boxed),
  });

  const res = await apiRequest(
    token,
    'POST',
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/approve`,
    { initiatorKeyId: pair.keyId, sealedPayload }
  );
  traceEvent({ component: 'pairing', eventType: 'pairing.approved', result: 'ok' });
  return unwrap(res);
}

export async function rejectPairing({ token, userId, pairingId }) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) throw new Error('Локальный E2E-ключ не найден');
  const res = await apiRequest(
    token,
    'POST',
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/reject`,
    { initiatorKeyId: pair.keyId }
  );
  return unwrap(res);
}

// --- Новое устройство -------------------------------------------------------

export async function claimPairing({ code, newDeviceName }) {
  const channel = nacl.box.keyPair();
  const newKeyId = `pair-${bytesToBase64(nacl.randomBytes(8))
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase()}`;
  const res = await apiRequest(null, 'POST', '/api/devices/pairing/claim', {
    code,
    newKeyId,
    newDeviceName,
    newEphemeralPublicKey: bytesToBase64(channel.publicKey),
  });
  traceEvent({ component: 'pairing', eventType: 'pairing.claimed', result: 'ok' });
  return { claim: unwrap(res), channelSecretKey: bytesToBase64(channel.secretKey), newKeyId };
}

export async function pollPairing(code) {
  const res = await apiRequest(null, 'POST', '/api/devices/pairing/poll', { code });
  return unwrap(res);
}

/**
 * Новое устройство: обменять exchangeToken на сессию. На нативном транспорте
 * сервер возвращает access/refresh в теле; расшифровывает payload и
 * импортирует бандл локально. Секреты остаются в памяти модуля.
 */
export async function exchangePairing({ exchangeToken, channelSecretKey, userId }) {
  const res = await apiRequest(null, 'POST', '/api/devices/pairing/exchange', { exchangeToken });
  const body = unwrap(res);
  if (!body || !body.sealedPayload) throw new Error('Сервер не вернул запечатанный payload');

  const sealed = JSON.parse(body.sealedPayload);
  if (!sealed || sealed.v !== 1 || sealed.alg !== 'x25519-box') {
    throw new Error('Неизвестный формат запечатанного payload');
  }
  const plaintext = nacl.box.open(
    base64ToBytes(sealed.ciphertext),
    base64ToBytes(sealed.nonce),
    base64ToBytes(sealed.epk),
    base64ToBytes(channelSecretKey)
  );
  if (!plaintext) throw new Error('Не удалось расшифровать payload сопряжения');
  const bundle = JSON.parse(bytesToUtf8(plaintext));

  await importKeyPair(userId, bundle);
  traceEvent({ component: 'pairing', eventType: 'pairing.exchanged', result: 'ok' });
  return body;
}

// --- Отчёт о переносе -------------------------------------------------------

export async function submitTransferReport({ token, userId, pairingId, manifest }) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) throw new Error('Локальный E2E-ключ не найден');
  const res = await apiRequest(
    token,
    'POST',
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/transfer-report`,
    { initiatorKeyId: pair.keyId, manifest }
  );
  return unwrap(res);
}

export async function getTransferReport({ token, pairingId }) {
  const res = await apiRequest(
    token,
    'GET',
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/transfer-report`
  );
  return unwrap(res);
}

// --- helpers -----------------------------------------------------------------
// Pure-JS base64, как в e2eCryptoService: глобальные btoa/atob в React Native
// не гарантированы.

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64ToBytes(str) {
  const clean = str.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i += 1) {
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

function utf8Bytes(str) {
  // React Native Hermes: TextEncoder недоступен — кодируем вручную.
  const out = [];
  for (let i = 0; i < str.length; i += 1) {
    let code = str.charCodeAt(i);
    if (code >= 0x80) {
      // UTF-8 encode surrogate pairs / multibyte chars
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          i += 1;
        }
      }
      if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code < 0x10000) {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f)
        );
      }
    } else {
      out.push(code);
    }
  }
  return new Uint8Array(out);
}

function bytesToUtf8(bytes) {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const byte = bytes[i];
    if (byte < 0x80) {
      out += String.fromCharCode(byte);
      i += 1;
    } else if (byte < 0xe0) {
      out += String.fromCharCode(((byte & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
      i += 2;
    } else if (byte < 0xf0) {
      out += String.fromCharCode(
        ((byte & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f)
      );
      i += 3;
    } else {
      const code = ((byte & 0x07) << 18) |
        ((bytes[i + 1] & 0x3f) << 12) |
        ((bytes[i + 2] & 0x3f) << 6) |
        (bytes[i + 3] & 0x3f);
      // Суррогатная пара для кодов выше 0xFFFF.
      out += String.fromCharCode(0xd800 + ((code - 0x10000) >> 10),
        0xdc00 + ((code - 0x10000) & 0x3ff));
      i += 4;
    }
  }
  return out;
}

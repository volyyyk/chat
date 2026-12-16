/**
 * Приём QR-переноса данных с телефона в браузере.
 *
 * Формат общий с mobile/src/services/transferService.js:
 *   QR:      medchat-transfer://t/<64 hex token>#k=<base64 key>
 *   payload: base64(nonce(24) || secretbox(snapshot))
 * Сервер хранит только шифротекст; ключ расшифровки едет в QR.
 */
import nacl from 'tweetnacl';
import { sha512 } from '@noble/hashes/sha512';

export const TRANSFER_QR_PREFIX = 'medchat-transfer://t/';
const TOKEN_RE = /^[a-f0-9]{64}$/;

const ERROR_MESSAGES = {
  TRANSFER_USED: 'Этот QR-код уже использован. Создайте новый перенос на старом устройстве.',
  TRANSFER_EXPIRED: 'Срок действия QR-кода истёк. Создайте новый перенос на старом устройстве.',
  TRANSFER_NOT_READY: 'Старое устройство ещё не загрузило данные. Подождите и попробуйте снова.',
  TRANSFER_INTEGRITY_ERROR: 'Данные переноса повреждены при передаче.',
  NOT_FOUND: 'Перенос не найден. Проверьте QR-код.',
  GUEST_INACTIVE: 'Аккаунт недоступен для переноса.',
};

export function bytesToBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function base64ToBytes(value) {
  const text = String(value || '');
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(text, 'base64'));
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function utf8Decode(bytes) {
  if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(bytes);
  return Buffer.from(bytes).toString('utf8');
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function sha512Hex(bytes) {
  return bytesToHex(sha512(bytes));
}

export function parseTransferQr(data) {
  const raw = typeof data === 'string' ? data.trim() : '';
  if (!raw.startsWith(TRANSFER_QR_PREFIX)) return null;
  const rest = raw.slice(TRANSFER_QR_PREFIX.length);
  const hashAt = rest.indexOf('#k=');
  if (hashAt === -1) return null;
  const token = rest.slice(0, hashAt).toLowerCase();
  const keyB64 = rest.slice(hashAt + 3);
  if (!TOKEN_RE.test(token) || !keyB64) return null;
  let key;
  try {
    key = base64ToBytes(keyB64);
  } catch {
    return null;
  }
  if (key.length !== nacl.secretbox.keyLength) return null;
  return { token, keyB64 };
}

export function decryptTransferBlob(payloadB64, keyB64) {
  const wire = base64ToBytes(payloadB64);
  if (wire.length <= nacl.secretbox.nonceLength) {
    throw new Error('Повреждённые данные переноса');
  }
  const nonce = wire.slice(0, nacl.secretbox.nonceLength);
  const box = wire.slice(nacl.secretbox.nonceLength);
  const key = base64ToBytes(keyB64);
  if (key.length !== nacl.secretbox.keyLength) {
    throw new Error('Некорректный ключ в QR-коде переноса');
  }
  const plain = nacl.secretbox.open(box, nonce, key);
  if (!plain) {
    throw new Error('Не удалось расшифровать данные переноса (не тот QR?)');
  }
  let parsed;
  try {
    parsed = JSON.parse(utf8Decode(plain));
  } catch {
    throw new Error('Повреждённые данные переноса');
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Повреждённые данные переноса');
  }
  return { parsed, wire };
}

function transferErrorMessage(error) {
  const code = error && error.code;
  if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  return (error && error.message) || 'Не удалось принять перенос';
}

export async function receiveWebTransfer({
  qrValue,
  request,
  importKeys,
  applySession,
  saveSetting,
} = {}) {
  const parsedQr = typeof qrValue === 'object' && qrValue
    ? qrValue
    : parseTransferQr(qrValue);
  if (!parsedQr || !parsedQr.token || !parsedQr.keyB64) {
    throw new Error('Это не QR-код переноса Loomed');
  }

  let result;
  try {
    if (typeof request === 'function') {
      result = await request(parsedQr.token);
    } else {
      const { api } = await import('./api.js');
      result = await api.post('/api/guest/transfer/consume', { token: parsedQr.token }, { auth: false });
    }
  } catch (error) {
    throw new Error(transferErrorMessage(error));
  }

  if (!result || typeof result.payload !== 'string' || !result.payload) {
    throw new Error('Данные переноса повреждены или ещё не готовы');
  }
  const wire = base64ToBytes(result.payload);
  if (result.payloadSha512 && sha512Hex(wire) !== String(result.payloadSha512).toLowerCase()) {
    throw new Error('Контрольная сумма переноса не совпадает');
  }

  const { parsed: snapshot } = decryptTransferBlob(result.payload, parsedQr.keyB64);
  if (!snapshot.keyPair || !snapshot.keyPair.publicKey || !snapshot.keyPair.secretKey) {
    throw new Error('В данных переноса нет ключей шифрования');
  }
  const userId = result.user && result.user.id;
  if (!userId) {
    throw new Error('Сервер не вернул профиль пользователя');
  }

  if (typeof importKeys === 'function') {
    await importKeys(userId, snapshot.keyPair);
  } else {
    const { importKeyPair } = await import('./e2eCrypto.js');
    await importKeyPair(userId, snapshot.keyPair);
  }

  let settingsCount = 0;
  const settings = snapshot.settings && typeof snapshot.settings === 'object' ? snapshot.settings : {};
  for (const key of Object.keys(settings)) {
    const value = settings[key];
    if (value === undefined || value === null) continue;
    if (typeof saveSetting === 'function') {
      await saveSetting(key, value);
    } else if (typeof localStorage !== 'undefined') {
      localStorage.setItem('loomed.transfer.' + key, JSON.stringify(value));
    }
    settingsCount += 1;
  }

  if (typeof applySession === 'function') {
    await applySession(result.user);
  }

  const manifest = result.manifest && typeof result.manifest === 'object' ? result.manifest : {};
  return {
    user: result.user,
    report: {
      keys: 1,
      settings: settingsCount,
      chatsInSnapshot: Array.isArray(snapshot.chats) ? snapshot.chats.length : Number(manifest.chats || 0),
      messagesInSnapshot: Array.isArray(snapshot.messages) ? snapshot.messages.length : Number(manifest.messages || 0),
      filesInSnapshot: Array.isArray(snapshot.files) ? snapshot.files.length : Number(manifest.files || 0),
      leftOnOldDevice: Number(manifest.leftOnOldDevice || 0),
    },
  };
}

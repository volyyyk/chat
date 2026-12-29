/**
 * Data Transfer Service (mobile)
 * Перенос чатов, файлов и E2E-ключей на новое устройство через одноразовый QR.
 *
 * Модель доверия (E2E):
 *  - старое устройство создаёт токен на сервере (POST /api/guest/transfer/init);
 *  - снимок данных (ключи, чаты, сообщения, метаданные и байты файлов)
 *    шифруется НА УСТРОЙСТВЕ случайным 32-байт ключом (nacl.secretbox);
 *  - шифротекст режется на чанки и грузится идемпотентно; после обрыва
 *    связи загрузка продолжается с недостающих чанков (GET .../status);
 *  - SHA-512 шифротекста сверяется сервером при финализации;
 *  - ключ шифрования едет ТОЛЬКО в QR-коде, серверу он не известен;
 *  - новое устройство сканирует QR, потребляет токен (POST .../consume),
 *    расшифровывает снимок и восстанавливает ключи, чаты и файлы;
 *  - токен одноразовый, живёт 10 минут, серверная копия стирается после
 *    потребления.
 *
 * РИСК: любой, кто увидит QR (фото/скриншот), пока он активен, сможет
 * забрать сессию и ключи. Показывать QR только лично, второму устройству.
 */

import nacl from 'tweetnacl';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_BASE_URL } from '../config/config';
import {
  bytesToBase64,
  base64ToBytes,
  utf8Encode,
  utf8Decode,
  getLocalKeyPair,
  importKeyPair,
} from './e2eCryptoService';
import { databaseService } from './database';
import { extensionForName, persistIncomingFile, readDurableFileBase64 } from './fileVault';
import { createTraceId, traceEvent } from './trace';
import { setSecret } from './secureStorage';

const API_URL = API_BASE_URL + '/api';
export const TRANSFER_QR_PREFIX = 'medchat-transfer://t/';

// Base64 chunk size (multiple of 4) must stay below the server limit (200 KiB).
export const TRANSFER_CHUNK_CHARS = 128 * 1024;
export const TRANSFER_MAX_ATTEMPTS = 3;
// Keep the encrypted snapshot bounded so a QR transfer stays practical.
export const TRANSFER_MAX_SNAPSHOT_BYTES = 40 * 1024 * 1024;

async function apiJson(path, options) {
  try {
    const response = await fetch(API_URL + path, options);
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: { message: err.message } };
  }
}

function authHeaders(token) {
  return {
    'Content-Type': 'application/json',
    Authorization: 'Bearer ' + token,
  };
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** SHA-512 (hex) — используется и для шифротекста на сервере, и для снимка. */
export function sha512Hex(bytes) {
  return bytesToHex(nacl.hash(bytes));
}

export function splitIntoChunks(payloadB64, chunkChars = TRANSFER_CHUNK_CHARS) {
  const size = Math.floor(chunkChars / 4) * 4;
  const chunks = [];
  for (let offset = 0; offset < payloadB64.length; offset += size) {
    chunks.push(payloadB64.slice(offset, offset + size));
  }
  return chunks.length ? chunks : [''];
}

export function buildTransferManifest(snapshot) {
  const files = Array.isArray(snapshot.files) ? snapshot.files : [];
  const includedFiles = files.filter((file) => file && file.transferIncluded);
  const unavailable = files.filter((file) => file && file.transferStatus === 'unavailable').length;
  const skipped = files.filter((file) => file && file.transferStatus === 'skipped').length;
  return {
    chats: Array.isArray(snapshot.chats) ? snapshot.chats.length : 0,
    messages: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0,
    files: includedFiles.length,
    fileBytes: includedFiles.reduce((sum, file) => sum + Number(file.transferBytes || 0), 0),
    settings: snapshot.settings && typeof snapshot.settings === 'object'
      ? Object.keys(snapshot.settings).length
      : 0,
    skippedFiles: skipped,
    unavailableFiles: unavailable,
    leftOnOldDevice: skipped + unavailable,
    impossibleToRestore: Number(snapshot.impossibleToRestore || 0),
  };
}

/**
 * Собирает локальный снимок для переноса: ключи, чаты, сообщения, файлы.
 * Файлы, байты которых недоступны в приватном хранилище, помечаются в
 * отчёте как оставшиеся на старом устройстве, а не теряются молча.
 */
export async function exportLocalSnapshot(userId) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) {
    throw new Error('На этом устройстве нет ключей шифрования');
  }
  const data = await databaseService.exportAllData();
  const files = [];
  let totalBytes = 0;
  for (const file of data.files || []) {
    const extension = extensionForName(file.originalFilename || file.filename, file.mimeType);
    let contentB64 = null;
    try {
      contentB64 = await readDurableFileBase64(file.id, extension);
    } catch {
      contentB64 = null;
    }
    const estimatedBytes = contentB64 ? Math.floor(contentB64.length * 3 / 4) : 0;
    if (!contentB64) {
      files.push({ ...file, transferStatus: 'unavailable', transferIncluded: false });
      continue;
    }
    if (totalBytes + estimatedBytes > TRANSFER_MAX_SNAPSHOT_BYTES) {
      files.push({ ...file, transferStatus: 'skipped', transferIncluded: false });
      continue;
    }
    totalBytes += estimatedBytes;
    files.push({
      ...file,
      transferStatus: 'included',
      transferIncluded: true,
      transferExtension: extension,
      transferBytes: estimatedBytes,
      transferContentB64: contentB64,
    });
  }
  const snapshot = {
    version: 2,
    exportedAt: new Date().toISOString(),
    keyPair: pair,
    chats: data.chats || [],
    messages: data.messages || [],
    files,
    appointments: data.appointments || [],
    eprescriptions: data.eprescriptions || [],
    settings: data.settings || {},
    impossibleToRestore: 0,
  };
  return { snapshot, manifest: buildTransferManifest(snapshot) };
}

export function encryptSnapshot(snapshot) {
  const plaintext = utf8Encode(JSON.stringify(snapshot));
  const key = nacl.randomBytes(nacl.secretbox.keyLength);
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const box = nacl.secretbox(plaintext, nonce, key);
  const wire = concatBytes(nonce, box);
  return {
    keyB64: bytesToBase64(key),
    payloadB64: bytesToBase64(wire),
    sha512: sha512Hex(wire),
    totalBytes: wire.length,
  };
}

/**
 * Загружает шифротекст чанками с возобновлением: сначала спрашивает, какие
 * чанки уже приняты, и досылает только недостающие; каждый чанк повторяется
 * до TRANSFER_MAX_ATTEMPTS при сетевой ошибке.
 */
export async function uploadTransferChunks(token, transferToken, encrypted, manifest) {
  const chunks = splitIntoChunks(encrypted.payloadB64);
  const totalChunks = chunks.length;
  const statusRes = await apiJson('/guest/transfer/' + transferToken + '/status', {
    method: 'GET',
    headers: authHeaders(token),
  });
  const received = new Set(
    statusRes.ok && Array.isArray(statusRes.data.received) ? statusRes.data.received : []
  );

  for (let index = 0; index < totalChunks; index += 1) {
    if (received.has(index)) continue;
    let uploaded = false;
    let lastError = null;
    for (let attempt = 0; attempt < TRANSFER_MAX_ATTEMPTS && !uploaded; attempt += 1) {
      const up = await apiJson('/guest/transfer/' + transferToken + '/chunk', {
        method: 'POST',
        headers: authHeaders(token),
        body: JSON.stringify({ index, totalChunks, data: chunks[index] }),
      });
      if (up.ok) {
        uploaded = true;
        break;
      }
      lastError = up.data && up.data.message ? up.data.message : 'Не удалось загрузить данные переноса';
      const retryable = up.status === 0 || up.status === 408 || up.status === 429 || up.status >= 500;
      if (!retryable) break;
    }
    if (!uploaded) throw new Error(lastError || 'Не удалось загрузить данные переноса');
  }

  const finalized = await apiJson('/guest/transfer/' + transferToken + '/finalize', {
    method: 'POST',
    headers: authHeaders(token),
    body: JSON.stringify({
      sha512: encrypted.sha512,
      totalBytes: encrypted.totalBytes,
      manifest,
    }),
  });
  if (!finalized.ok) {
    throw new Error((finalized.data && finalized.data.message) || 'Не удалось завершить перенос');
  }
  return { totalChunks, ...finalized.data };
}

/**
 * Старое устройство: создать перенос и вернуть данные для QR-кода.
 * token - обычный accessToken пользователя, userId - его id.
 */
export async function createTransfer(token, userId) {
  const init = await apiJson('/guest/transfer/init', {
    method: 'POST',
    headers: authHeaders(token),
  });
  if (!init.ok) {
    throw new Error((init.data && init.data.message) || 'Не удалось создать перенос');
  }
  const transferToken = init.data.token;

  const traceId = createTraceId('trn');
  try {
    const { snapshot, manifest } = await exportLocalSnapshot(userId);
    const encrypted = encryptSnapshot(snapshot);
    await uploadTransferChunks(token, transferToken, encrypted, manifest);
    traceEvent({
      traceId,
      component: 'transfer',
      eventType: 'transfer.created',
      result: 'ok',
      metadata: { chats: manifest.chats, messages: manifest.messages, files: manifest.files },
    });
    return {
      transferToken,
      expiresAt: init.data.expiresAt,
      manifest,
      totalBytes: encrypted.totalBytes,
      // Ключ шифрования снимка едет ТОЛЬКО в QR между устройствами.
      qrValue: TRANSFER_QR_PREFIX + transferToken + '#k=' + encrypted.keyB64,
    };
  } catch (error) {
    traceEvent({
      traceId,
      component: 'transfer',
      eventType: 'transfer.create',
      result: 'error',
      errorCode: 'TRANSFER_CREATE_FAILED',
    });
    throw error;
  }
}

/**
 * Разбор QR переноса. Возвращает { token, keyB64 } или null.
 */
export function parseTransferQr(data) {
  if (!data || data.indexOf(TRANSFER_QR_PREFIX) !== 0) return null;
  const rest = data.slice(TRANSFER_QR_PREFIX.length);
  const idx = rest.indexOf('#k=');
  if (idx === -1) return null;
  const token = rest.slice(0, idx);
  const keyB64 = rest.slice(idx + 3);
  if (!/^[a-f0-9]{64}$/.test(token) || !keyB64) return null;
  return { token, keyB64 };
}

export function decryptBlob(payloadB64, keyB64) {
  const wire = base64ToBytes(payloadB64);
  if (wire.length <= nacl.secretbox.nonceLength) {
    throw new Error('Повреждённые данные переноса');
  }
  const nonce = wire.slice(0, nacl.secretbox.nonceLength);
  const box = wire.slice(nacl.secretbox.nonceLength);
  const key = base64ToBytes(keyB64);
  const plain = nacl.secretbox.open(box, nonce, key);
  if (!plain) {
    throw new Error('Не удалось расшифровать данные переноса (не тот QR?)');
  }
  return { parsed: JSON.parse(utf8Decode(plain)), plain };
}

/**
 * Восстанавливает чаты, сообщения и файлы из расшифрованного снимка.
 * Возвращает фактический отчёт о переносе.
 */
export async function restoreLocalSnapshot(parsed) {
  const report = {
    chats: 0,
    messages: 0,
    files: 0,
    fileBytes: 0,
    settings: 0,
    skippedFiles: 0,
    unavailableFiles: 0,
    leftOnOldDevice: 0,
    impossibleToRestore: Number(parsed.impossibleToRestore || 0),
  };
  for (const chat of parsed.chats || []) {
    await databaseService.saveChat(chat);
    report.chats += 1;
  }
  for (const message of parsed.messages || []) {
    await databaseService.saveMessage(message);
    report.messages += 1;
  }
  for (const file of parsed.files || []) {
    if (!file.transferIncluded) {
      if (file.transferStatus === 'unavailable') report.unavailableFiles += 1;
      else report.skippedFiles += 1;
      continue;
    }
    const { transferContentB64, transferExtension, transferStatus, transferIncluded, ...stored } = file;
    if (transferContentB64) {
      await persistIncomingFile({
        fileId: stored.id,
        bytes: base64ToBytes(transferContentB64),
        extension: transferExtension || '.bin',
      });
      report.fileBytes += Number(file.transferBytes || 0);
    } else {
      report.unavailableFiles += 1;
      continue;
    }
    await databaseService.saveFile(stored);
    report.files += 1;
  }
  const settings = parsed.settings || {};
  for (const key of Object.keys(settings)) {
    if (typeof databaseService.saveSetting === 'function') {
      await databaseService.saveSetting(key, settings[key]);
      report.settings += 1;
    }
  }
  report.leftOnOldDevice = report.skippedFiles + report.unavailableFiles;
  return report;
}

/**
 * Новое устройство: потребить токен, восстановить сессию, E2E-ключи, чаты и
 * файлы. applySession(token, user) - функция из AuthContext: переключает
 * приложение на перенесённый профиль без перезапуска.
 */
export async function receiveTransfer(transferToken, keyB64, applySession) {
  const res = await apiJson('/guest/transfer/consume', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: transferToken }),
  });
  if (!res.ok) {
    const code = res.data && res.data.error && res.data.error.code;
    if (code === 'TRANSFER_USED') {
      throw new Error('QR уже использован. Создайте перенос заново на старом устройстве.');
    }
    if (code === 'TRANSFER_EXPIRED') {
      throw new Error('Срок действия QR истёк (10 минут). Создайте перенос заново.');
    }
    if (code === 'TRANSFER_NOT_READY') {
      throw new Error('Данные переноса ещё не готовы. Подождите пару секунд и отсканируйте снова.');
    }
    if (code === 'TRANSFER_INTEGRITY_ERROR') {
      throw new Error('Данные переноса повреждены: контрольная сумма не совпала.');
    }
    throw new Error((res.data && res.data.message) || 'Перенос не удался');
  }

  const wire = base64ToBytes(res.data.payload || '');
  if (res.data.payloadSha512 && sha512Hex(wire) !== res.data.payloadSha512) {
    throw new Error('Данные переноса повреждены: контрольная сумма не совпала.');
  }
  const { parsed } = decryptBlob(res.data.payload, keyB64);
  if (!parsed || !parsed.keyPair) {
    throw new Error('В данных переноса нет ключей шифрования');
  }

  // Восстанавливаем E2E-ключи и входим в перенесённый профиль.
  await importKeyPair(res.data.user.id, parsed.keyPair);
  const report = await restoreLocalSnapshot(parsed);
  if (applySession) {
    await applySession(res.data.token, res.data.user);
  } else {
    await setSecret('authToken', res.data.token);
    await AsyncStorage.setItem('userData', JSON.stringify(res.data.user));
  }
  if (res.data.refreshToken) {
    await setSecret('refreshToken', res.data.refreshToken);
  }
  return { ...res.data, report };
}

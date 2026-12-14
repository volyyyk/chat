/**
 * Приём файлов в браузере: долговременная запись ДО подтверждения релею.
 *
 * Правило то же, что на телефоне (`mobile/src/services/incomingFiles.js`):
 * релей удаляет копию, когда её подтвердили все адресаты, поэтому ack до
 * записи в IndexedDB уничтожает единственную копию. Пока байтов нет в
 * `fileVault`, подтверждение не уходит.
 *
 * Модуль импортируется и в Node (тесты), поэтому e2eCrypto подтягивается
 * динамически: api.js и browser-only код в цепочку статического импорта не
 * попадают. Тесты подменяют `vault`, `decrypt` и `fetchBytes`.
 */

import { ackFileSaved } from './relayAck.js';
import { fileVault } from './fileVault.js';

// Одно подтверждение на файл за сессию и один путь на сообщение: и фоновая
// доставка, и открытие чата ведут к уже сохранённой копии.
const ackedFiles = new Set();
const fileByMessage = new Map();

function downloadHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function defaultDecrypt(fileUrl, fileKey, headers) {
  const bytes = await defaultFetchBytes(fileUrl, headers);
  if (!bytes) return null;
  const { decryptFilePayload } = await import('./e2eCrypto.js');
  return decryptFilePayload(bytes, fileKey);
}

async function defaultFetchBytes(fileUrl, headers) {
  const response = await fetch(fileUrl, { headers: headers || {}, credentials: 'include' });
  if (!response.ok) return null;
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * Сохранить файл сообщения в долговременное хранилище и только затем
 * подтвердить получение. Возвращает `{ id, blob, size, name, mimeType,
 * durable }` или `null`, если файла нет или он не расшифровался. Ошибка записи
 * бросает исключение, ack в этом случае не отправляется.
 */
export async function ensureDeliveredFile({
  item,
  file,
  token,
  deviceKeyId = '',
  request,
  vault = fileVault,
  decrypt = defaultDecrypt,
  fetchBytes = defaultFetchBytes,
}) {
  const target = file || (item && item.file);
  if (!target) return null;
  const remoteUrl = target.url || target.uri;
  if (!remoteUrl) return null;

  const messageKey = String((item && item.id) || target.id || remoteUrl);
  if (fileByMessage.has(messageKey)) return fileByMessage.get(messageKey);

  const name = target.originalName || target.name || (item && item.content) || null;
  const mimeType = target.mimeType || target.type || (item && item.fileMimeType) || null;

  // Уже сохранённый файл открываем без сети; ack повторяем, только если он не
  // ушёл в прошлый раз (упавшая сеть), — байты уже в хранилище.
  if (target.id) {
    const saved = await vault.durableFileInfo(target.id);
    if (saved) {
      const stored = await vault.readDurableFile(target.id);
      const result = {
        id: target.id,
        blob: stored ? stored.blob : null,
        size: saved.size,
        name: saved.name || name,
        mimeType: saved.mimeType || mimeType,
        durable: true,
      };
      fileByMessage.set(messageKey, result);
      await ackOnce({ fileId: target.id, deviceKeyId, request });
      return result;
    }
  }

  const headers = downloadHeaders(token);
  let bytes = null;

  if (item && item.fileKey) {
    bytes = await decrypt(remoteUrl, item.fileKey, headers);
  } else {
    bytes = await fetchBytes(remoteUrl, headers);
  }
  if (!bytes || !bytes.length) return null;

  if (!target.id) {
    // Без серверного id подтверждать нечего: копия живёт только у отправителя.
    const transient = {
      id: null,
      blob: typeof Blob !== 'undefined' ? new Blob([bytes], { type: mimeType || '' }) : null,
      size: bytes.length,
      name,
      mimeType,
      durable: false,
    };
    fileByMessage.set(messageKey, transient);
    return transient;
  }

  const record = await vault.persistIncomingFile({
    fileId: target.id,
    bytes,
    mimeType,
    name,
  });
  const stored = await vault.readDurableFile(target.id);
  const result = {
    id: target.id,
    blob: stored ? stored.blob : null,
    size: record.size,
    name: record.name || name,
    mimeType: record.mimeType || mimeType,
    durable: record.durable !== false,
  };
  fileByMessage.set(messageKey, result);
  await ackOnce({ fileId: target.id, deviceKeyId, request });
  return result;
}

async function ackOnce({ fileId, deviceKeyId, request }) {
  if (!fileId || ackedFiles.has(fileId)) return;
  if (typeof request !== 'function') return;
  // Резервируем файл до первого await: две доставки одного файла не должны
  // отправить два подтверждения.
  ackedFiles.add(fileId);
  try {
    await ackFileSaved({ request, fileId, deviceKeyId });
  } catch (error) {
    // Ack упал — копия на сервере остаётся и будет подтверждена при следующем
    // открытии; локальная копия уже сохранена.
    ackedFiles.delete(fileId);
  }
}

/** Сброс кэша путей: нужен тестам и выходу из аккаунта. */
export function resetIncomingFilesCache() {
  ackedFiles.clear();
  fileByMessage.clear();
}

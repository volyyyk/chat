/**
 * Долговременное хранилище полученных файлов (app-private).
 *
 * Кэш система вправе очистить в любой момент, поэтому подтверждать релею
 * получение файла можно только после записи в `documentDirectory`: каталог
 * принадлежит приложению, не индексируется галереей и живёт до удаления
 * приложения. Пока байтов нет в этом каталоге, файл не считается полученным —
 * серверная копия единственная, и её нельзя удалять ack'ом раньше записи.
 */

import * as FileSystem from 'expo-file-system/legacy';
import { bytesToBase64 } from './e2eCryptoService';

const VAULT_DIR = `${FileSystem.documentDirectory || ''}e2e-files/`;

/** Расширение из имени файла или MIME; всегда безопасный короткий суффикс. */
export function extensionForName(name, mimeType) {
  const fromName = /\.([a-zA-Z0-9]{1,8})$/.exec(String(name || ''));
  if (fromName) return `.${fromName[1].toLowerCase()}`;
  const fromMime = String(mimeType || '').split('/')[1];
  const clean = String(fromMime || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  return clean ? `.${clean.toLowerCase()}` : '.bin';
}

function safeSegment(value) {
  return String(value || '').replace(/[^a-zA-Z0-9._-]/g, '');
}

/** Путь долговременной копии; имя строится только из id и расширения. */
export function durableFileUri(fileId, extension = '.bin') {
  const id = safeSegment(fileId);
  if (!id) throw new TypeError('durableFileUri requires a file id');
  const ext = /^\.[a-zA-Z0-9]{1,8}$/.test(String(extension)) ? String(extension).toLowerCase() : '.bin';
  return `${VAULT_DIR}${id}${ext}`;
}

export async function ensureVaultDir() {
  const info = await FileSystem.getInfoAsync(VAULT_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(VAULT_DIR, { intermediates: true }).catch(() => {});
  }
}

/**
 * Записать расшифрованные байты в долговременное хранилище и убедиться, что
 * они действительно легли на диск. Возвращает `{ uri, size }` или бросает:
 * вызывающий не имеет права подтверждать получение после ошибки.
 */
export async function persistIncomingFile({ fileId, bytes, extension = '.bin' }) {
  if (!fileId) throw new TypeError('persistIncomingFile requires fileId');
  if (!bytes || !bytes.length) throw new TypeError('persistIncomingFile requires bytes');

  await ensureVaultDir();
  const uri = durableFileUri(fileId, extension);
  await FileSystem.writeAsStringAsync(uri, bytesToBase64(bytes), {
    encoding: FileSystem.EncodingType.Base64,
  });

  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists || (typeof info.size === 'number' && info.size === 0)) {
    throw new Error(`durable write did not land: ${uri}`);
  }
  return { uri, size: info.size };
}

/**
 * Legacy-файлы (без E2E) приходят открытым текстом и скачиваются в кэш.
 * Переносим байты в долговременный каталог, чтобы правило «ack только после
 * долговременной записи» действовало и для них.
 */
export async function persistFromCacheUri({ fileId, cacheUri, extension = '.bin' }) {
  if (!fileId) throw new TypeError('persistFromCacheUri requires fileId');
  if (!cacheUri) throw new TypeError('persistFromCacheUri requires cacheUri');

  await ensureVaultDir();
  const uri = durableFileUri(fileId, extension);
  await FileSystem.copyAsync({ from: cacheUri, to: uri });

  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists || (typeof info.size === 'number' && info.size === 0)) {
    throw new Error(`durable copy did not land: ${uri}`);
  }
  return { uri, size: info.size };
}

/** Уже сохранённая копия, если она есть и непустая; иначе null. */
export async function durableFileInfo(fileId, extension = '.bin') {
  if (!fileId) return null;
  try {
    const uri = durableFileUri(fileId, extension);
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists) return null;
    if (typeof info.size === 'number' && info.size === 0) return null;
    return { uri, size: info.size };
  } catch (error) {
    return null;
  }
}

/** Читает долговременный файл как base64 для переноса на новое устройство. */
export async function readDurableFileBase64(fileId, extension = '.bin') {
  const info = await durableFileInfo(fileId, extension);
  if (!info || !info.exists) return null;
  try {
    return await FileSystem.readAsStringAsync(info.uri, {
      encoding: FileSystem.EncodingType.Base64,
    });
  } catch {
    return null;
  }
}

export async function removeDurableFile(fileId, extension = '.bin') {
  try {
    await FileSystem.deleteAsync(durableFileUri(fileId, extension), { idempotent: true });
    return true;
  } catch (error) {
    return false;
  }
}

export const VAULT_DIRECTORY = VAULT_DIR;

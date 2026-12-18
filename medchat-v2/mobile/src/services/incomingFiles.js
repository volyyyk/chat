/**
 * Приём файлов: долговременная запись ДО подтверждения релею.
 *
 * Один путь для двух вызывающих сторон:
 *  - фоновая доставка (`useChat`): файл сохраняется автоматически, даже если
 *    врач не открыл чат;
 *  - экран чата (`ChatScreen`): открытие уже сохранённого файла или догрузка.
 *
 * Правило одно и то же: пока байты не лежат в долговременном каталоге
 * приложения, ack не уходит, и единственная копия остаётся на сервере.
 * Кэш получением не считается — ОС вправе его очистить.
 */

import * as FileSystem from 'expo-file-system/legacy';
import { fetchAndDecryptFile, bytesToBase64, getLocalKeyPair } from './e2eCryptoService';
import { downloadMcf2File } from './mcf2Transport';
import { ackFileSaved } from './relayAck';
import {
  durableFileInfo,
  persistFromCacheUri,
  persistIncomingFile,
  VAULT_DIRECTORY,
} from './fileVault';

const MIME_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'application/pdf': '.pdf',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
};

/** Расширение сообщения: по MIME, затем по имени; иначе `.bin`. */
export function extensionForItem(item, file) {
  const mime = String(
    (item && item.fileMimeType) || (file && (file.type || file.mimeType)) || ''
  )
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (MIME_EXTENSIONS[mime]) return MIME_EXTENSIONS[mime];
  const name = String((item && item.content) || (file && file.name) || '');
  const dot = name.lastIndexOf('.');
  if (dot > 0 && dot > name.length - 8) return name.slice(dot).toLowerCase();
  return mime.indexOf('audio') === 0 ? '.m4a' : '.bin';
}

// Одно подтверждение на файл за сессию и один путь на сообщение: и фоновая
// доставка, и открытие чата ведут к уже сохранённой копии.
const ackedFiles = new Set();
const uriByMessage = new Map();

function downloadHeaders(token) {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Сохранить файл сообщения в долговременный каталог и только затем подтвердить
 * получение. Возвращает локальный `file://` URI или `null`, если файла нет.
 * Ошибка записи бросает исключение, ack в этом случае не отправляется.
 */
export async function ensureDeliveredFile({ item, file, token, userId, request }) {
  const target = file || (item && item.file);
  if (!target) return null;
  const remoteUrl = target.url || target.uri;
  if (!remoteUrl) return null;

  const messageKey = String((item && item.id) || target.id || remoteUrl);
  if (uriByMessage.has(messageKey)) return uriByMessage.get(messageKey);

  const extension = extensionForItem(item, target);

  // Уже сохранённый файл открываем без сети; ack повторяем, только если он не
  // ушёл в прошлый раз (упавшая сеть), — байты уже на диске.
  if (target.id) {
    const saved = await durableFileInfo(target.id, extension);
    if (saved) {
      uriByMessage.set(messageKey, saved.uri);
      await ackOnce({ item, file: target, userId, request });
      return saved.uri;
    }
  }

  const headers = downloadHeaders(token);
  let stored = null;

  if (item && (item.fileKey || item.mcf2Key)) {
    let payload = null;
    if (item.mcf2Key) {
      if (!target.id) return null;
      const downloaded = await downloadMcf2File({ token, fileId: target.id, key: item.mcf2Key });
      payload = downloaded && downloaded.bytes;
    } else {
      payload = await fetchAndDecryptFile(remoteUrl, item.fileKey, headers);
    }
    if (!payload) return null;
    if (target.id) {
      stored = await persistIncomingFile({ fileId: target.id, bytes: payload, extension });
    } else {
      const fallback = `${FileSystem.cacheDirectory}e2e-view-${messageKey}${extension}`;
      await FileSystem.writeAsStringAsync(fallback, bytesToBase64(payload), {
        encoding: FileSystem.EncodingType.Base64,
      });
      stored = { uri: fallback };
    }
  } else if (target.id) {
    const staged = `${FileSystem.cacheDirectory}e2e-view-${messageKey}${extension}`;
    const result = await FileSystem.downloadAsync(remoteUrl, staged, { headers });
    if (!result || !result.uri) return null;
    stored = await persistFromCacheUri({ fileId: target.id, cacheUri: result.uri, extension });
    FileSystem.deleteAsync(staged, { idempotent: true }).catch(() => {});
  } else {
    const staged = `${FileSystem.cacheDirectory}e2e-view-${messageKey}${extension}`;
    const result = await FileSystem.downloadAsync(remoteUrl, staged, { headers });
    if (!result || !result.uri) return null;
    stored = { uri: result.uri };
  }

  uriByMessage.set(messageKey, stored.uri);
  await ackOnce({ item, file: target, userId, request });
  return stored.uri;
}

/**
 * Уже сохранённая долговременная копия файла, если она есть.
 * Нужна экрану файлов: открыть с диска без сети и без повторной расшифровки.
 */
export async function existingDurableUri({ item, file }) {
  const target = file || (item && item.file);
  if (!target || !target.id) return null;
  const saved = await durableFileInfo(target.id, extensionForItem(item, target));
  return saved ? saved.uri : null;
}

/**
 * Сохранить байты, расшифрованные вызывающей стороной, и только потом
 * подтвердить получение — тот же порядок, что и в `ensureDeliveredFile`.
 * Экран файлов врача сам скачивает шифротекст с Bearer-заголовком
 * (`fetchAndDecryptFile`), а запись и ack остаются в одном месте.
 */
export async function saveFetchedFile({ item, file, userId, request, bytes }) {
  const target = file || (item && item.file);
  if (!target || !target.id || !bytes) return null;
  const extension = extensionForItem(item, target);
  const stored = await persistIncomingFile({ fileId: target.id, bytes, extension });
  uriByMessage.set(String((item && item.id) || target.id), stored.uri);
  await ackOnce({ item, file: target, userId, request });
  return stored.uri;
}

async function ackOnce({ item, file, userId, request }) {
  if (!file.id || ackedFiles.has(file.id)) return;
  // Резервируем файл до первого await: две доставки одного файла (сокет и
  // REST) не должны отправить два подтверждения.
  ackedFiles.add(file.id);
  try {
    const pair = userId ? await getLocalKeyPair(userId).catch(() => null) : null;
    const deviceKeyId = item && (item.fileKey || item.mcf2Key) && pair && pair.keyId ? String(pair.keyId) : '';
    await ackFileSaved({ request, fileId: file.id, deviceKeyId });
  } catch (error) {
    // Ack упал — копия на сервере остаётся и будет подтверждена при следующем
    // открытии/доставке; локальная копия уже сохранена.
    ackedFiles.delete(file.id);
  }
}

/** Сброс кэша путей: нужен тестам и выходу из аккаунта. */
export function resetIncomingFilesCache() {
  ackedFiles.clear();
  uriByMessage.clear();
}

export const INCOMING_FILE_DIRECTORY = VAULT_DIRECTORY;

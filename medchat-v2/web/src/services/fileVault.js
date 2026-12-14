/**
 * Долговременное хранилище полученных файлов в браузере (IndexedDB).
 *
 * Браузерная копия подтверждает релею получение файла только после записи в
 * IndexedDB: это хранилище переживает перезагрузку вкладки, тогда как Blob и
 * object URL живут в памяти страницы и исчезают вместе с ней. Пока байтов нет
 * в хранилище, файл не считается полученным — серверная копия единственная,
 * и её нельзя удалять ack'ом раньше записи (см. `incomingFiles.js`).
 *
 * Если IndexedDB недоступен (приватный режим, отключённое хранилище), запись
 * бросает исключение: молча подтвердить недолговечную копию нельзя.
 */

const DB_NAME = 'loomed-file-vault';
const DB_VERSION = 1;
const STORE = 'files';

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

/** Расширение из имени файла или MIME; всегда безопасный короткий суффикс. */
export function extensionForName(name, mimeType) {
  const fromName = /\.([a-zA-Z0-9]{1,8})$/.exec(String(name || ''));
  if (fromName) return `.${fromName[1].toLowerCase()}`;
  const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (MIME_EXTENSIONS[mime]) return MIME_EXTENSIONS[mime];
  const fromMime = mime.split('/')[1];
  const clean = String(fromMime || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8);
  return clean ? `.${clean.toLowerCase()}` : '.bin';
}

function hasIndexedDb() {
  return typeof indexedDB !== 'undefined' && !!indexedDB && typeof indexedDB.open === 'function';
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    if (!hasIndexedDb()) {
      reject(new Error('indexedDB is unavailable: durable file storage needs it'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB open failed'));
  });
}

function runTransaction(db, mode, work) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const store = tx.objectStore(STORE);
    let outcome;
    try {
      outcome = work(store);
    } catch (error) {
      reject(error);
      return;
    }
    tx.oncomplete = () => resolve(outcome && outcome.result !== undefined ? outcome.result : outcome);
    tx.onerror = () => reject(tx.error || new Error('indexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('indexedDB transaction aborted'));
  });
}

function assertWritable({ fileId, bytes }) {
  if (!fileId) throw new TypeError('persistIncomingFile requires fileId');
  if (!bytes || !bytes.length) throw new TypeError('persistIncomingFile requires bytes');
}

/** Запись одной записи в хранилище; используется обоими бэкендами. */
function describeRecord({ fileId, bytes, mimeType, name, durable }) {
  const record = {
    id: String(fileId),
    size: bytes.length,
    mimeType: mimeType || null,
    name: name || null,
    durable: !!durable,
    storedAt: new Date().toISOString(),
  };
  return { record, blob: new Blob([bytes], { type: record.mimeType || 'application/octet-stream' }) };
}

/**
 * Записать расшифрованные байты и убедиться, что они действительно легли в
 * хранилище. Возвращает описание записи или бросает: вызывающий не имеет права
 * подтверждать получение после ошибки.
 */
export async function persistIncomingFile({ fileId, bytes, mimeType, name }) {
  assertWritable({ fileId, bytes });
  if (typeof Blob === 'undefined') {
    throw new Error('Blob is unavailable: durable file storage needs it');
  }
  const { record, blob } = describeRecord({ fileId, bytes, mimeType, name, durable: true });
  const db = await openDatabase();
  try {
    await runTransaction(db, 'readwrite', (store) => store.put({ ...record, blob }));
    const saved = await readDurableFile(fileId);
    if (!saved || !saved.size) {
      throw new Error(`durable write did not land: ${record.id}`);
    }
    return record;
  } finally {
    db.close();
  }
}

/** Уже сохранённая копия, если она есть и непустая; иначе null. */
export async function durableFileInfo(fileId) {
  if (!fileId) return null;
  try {
    const saved = await readDurableFile(fileId);
    if (!saved || !saved.size) return null;
    const { blob: _blob, ...info } = saved;
    return info;
  } catch (error) {
    return null;
  }
}

/** Байты сохранённой копии вместе с описанием; null, если записи нет. */
export async function readDurableFile(fileId) {
  if (!fileId || !hasIndexedDb()) return null;
  const db = await openDatabase();
  try {
    const stored = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(String(fileId));
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error || new Error('indexedDB read failed'));
    });
    if (!stored || !stored.blob) return null;
    const { blob, ...info } = stored;
    return { ...info, size: blob.size, blob };
  } finally {
    db.close();
  }
}

export async function removeDurableFile(fileId) {
  if (!fileId || !hasIndexedDb()) return false;
  try {
    const db = await openDatabase();
    try {
      await runTransaction(db, 'readwrite', (store) => store.delete(String(fileId)));
    } finally {
      db.close();
    }
    return true;
  } catch (error) {
    return false;
  }
}

/**
 * Хранилище в памяти с тем же контрактом. Записи помечены `durable: false`,
 * поэтому оно годится для тестов и для явного «только посмотреть», но не как
 * основание для ack по умолчанию.
 */
export function createMemoryVault() {
  const records = new Map();
  const put = async ({ fileId, bytes, mimeType, name }) => {
    assertWritable({ fileId, bytes });
    if (typeof Blob !== 'undefined') {
      const { record, blob } = describeRecord({ fileId, bytes, mimeType, name, durable: false });
      records.set(record.id, { ...record, blob });
      return record;
    }
    const record = {
      id: String(fileId),
      size: bytes.length,
      mimeType: mimeType || null,
      name: name || null,
      durable: false,
      storedAt: new Date().toISOString(),
    };
    records.set(record.id, record);
    return record;
  };
  const read = async (fileId) => {
    const stored = fileId ? records.get(String(fileId)) : null;
    return stored ? { ...stored } : null;
  };
  return {
    persistIncomingFile: put,
    durableFileInfo: async (fileId) => {
      const stored = await read(fileId);
      if (!stored) return null;
      const { blob: _blob, ...info } = stored;
      return info;
    },
    readDurableFile: read,
    removeDurableFile: async (fileId) => records.delete(String(fileId)),
    reset: () => records.clear(),
  };
}

/** Хранилище по умолчанию: IndexedDB в браузере, иначе запись невозможна. */
export const fileVault = {
  persistIncomingFile,
  durableFileInfo,
  readDurableFile,
  removeDurableFile,
};

export const FILE_VAULT_DATABASE = DB_NAME;

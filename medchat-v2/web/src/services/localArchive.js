/**
 * Локальный архив полученных сообщений (IndexedDB).
 *
 * Сервер хранит сообщение только до подтверждения всеми устройствами, поэтому
 * долговременная копия — эта. В архив кладётся серверная строка как есть:
 * шифротекст и конверт, без открытого текста. При повторном открытии чата
 * строка снова проходит проверку и расшифровку тем же путём, что и с сервера.
 *
 * Без IndexedDB (тесты, приватный режим) остаётся копия в памяти процесса:
 * поведение то же, но до перезагрузки страницы.
 */

const DB_NAME = 'loomed-archive';
const DB_VERSION = 1;
const STORE = 'messages';

const memory = new Map();

function indexedDbAvailable() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('chatId', 'chatId', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB open failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('indexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('indexedDB transaction aborted'));
  });
}

/** Сохранить серверные строки чата. Ошибка пробрасывается: без записи ack нельзя. */
export async function archiveMessages(chatId, rows) {
  const list = (rows || []).filter((row) => row && row.id);
  if (!list.length) return 0;
  const records = list.map((row) => ({ ...row, chatId: String(chatId) }));

  if (!indexedDbAvailable()) {
    for (const record of records) memory.set(record.id, record);
    return records.length;
  }

  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  for (const record of records) store.put(record);
  await txDone(tx);
  db.close();
  return records.length;
}

/** Строки чата из архива, в хронологическом порядке. */
export async function archivedMessages(chatId) {
  const key = String(chatId);

  if (!indexedDbAvailable()) {
    return [...memory.values()]
      .filter((record) => record.chatId === key)
      .sort(byCreatedAt);
  }

  const db = await openDb();
  const tx = db.transaction(STORE, 'readonly');
  const index = tx.objectStore(STORE).index('chatId');
  const request = index.getAll(key);
  const rows = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error || new Error('indexedDB read failed'));
  });
  await txDone(tx);
  db.close();
  return rows.sort(byCreatedAt);
}

function byCreatedAt(a, b) {
  const left = String(a.createdAt || '');
  const right = String(b.createdAt || '');
  if (left === right) return String(a.id).localeCompare(String(b.id));
  return left < right ? -1 : 1;
}

/**
 * Объединить серверную страницу с архивом по id. Сообщения, уже удалённые
 * с релея, остаются из архива; дубликаты берутся с сервера.
 */
export function mergeArchived(serverRows, archivedRows) {
  const seen = new Set();
  const merged = [];
  for (const row of serverRows || []) {
    if (!row || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  for (const row of archivedRows || []) {
    if (!row || !row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    merged.push(row);
  }
  return merged.sort(byCreatedAt);
}

/** Тестам и выходу из аккаунта: стереть архив этого чата или весь. */
export async function clearArchive(chatId) {
  if (!indexedDbAvailable()) {
    if (chatId === undefined) memory.clear();
    else for (const [id, record] of memory) if (record.chatId === String(chatId)) memory.delete(id);
    return;
  }

  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  if (chatId === undefined) {
    store.clear();
  } else {
    const request = store.index('chatId').getAllKeys(String(chatId));
    request.onsuccess = () => {
      for (const key of request.result || []) store.delete(key);
    };
  }
  await txDone(tx);
  db.close();
}

/** Удалить одну строку из архива (команда «удалить у обоих»). */
export async function deleteFromArchive(messageId) {
  if (!indexedDbAvailable()) {
    memory.delete(String(messageId));
    return;
  }

  const db = await openDb();
  const tx = db.transaction(STORE, 'readwrite');
  tx.objectStore(STORE).delete(String(messageId));
  await txDone(tx);
  db.close();
}

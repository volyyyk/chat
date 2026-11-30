/**
 * Key backup service (web-клиент)
 * Экспорт и восстановление приватного ключа устройства через сервер.
 * Сервер хранит только шифротекст: см. keyBackupCrypto.js.
 */

import { api } from "./api";
import { getOrCreateKeyPair, getLocalKeyPair, importKeyPair } from "./e2eCrypto";
import { encryptKeyBackup, decryptKeyBackup } from "./keyBackupCrypto";

const payloadOf = (pair) =>
  JSON.stringify({
    keyId: pair.keyId,
    publicKey: pair.publicKey,
    secretKey: pair.secretKey,
    createdAt: pair.createdAt,
  });

/**
 * Зашифровать локальный ключ парольной фразой и положить на сервер.
 * Возвращает метаданные копии (без шифротекста).
 */
async function createKeyBackup(userId, passphrase) {
  const pair = await getOrCreateKeyPair(userId);
  if (!pair || !pair.secretKey) {
    throw new Error("Локальный ключ недоступен: резервную копию создать нельзя");
  }

  const blob = await encryptKeyBackup(passphrase, payloadOf(pair));
  const response = await api.put("/api/keys/backup/" + encodeURIComponent(pair.keyId), blob);
  return response.data ? response.data.data : null;
}

/** Есть ли на сервере хотя бы одна резервная копия для текущего аккаунта. */
async function listKeyBackups() {
  const response = await api.get("/api/keys/backup");
  const data = response.data ? response.data.data : [];
  return Array.isArray(data) ? data : [];
}

/**
 * Восстановить ключ на новом устройстве и положить его в локальное хранилище.
 * При неверной фразе бросок; локальный ключ в этом случае не меняется.
 */
async function restoreKeyBackup(userId, passphrase, keyId) {
  const list = await listKeyBackups();
  const target = keyId
    ? list.find((item) => item.keyId === keyId)
    : list.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))[0];
  if (!target) throw new Error("Резервных копий ключа не найдено");

  const response = await api.get("/api/keys/backup/" + encodeURIComponent(target.keyId));
  const blob = response.data ? response.data.data : null;
  if (!blob) throw new Error("Резервная копия недоступна");

  const plaintext = await decryptKeyBackup(passphrase, blob);
  let payload;
  try {
    payload = JSON.parse(plaintext);
  } catch (e) {
    throw new Error("Резервная копия повреждена");
  }

  return importKeyPair(userId, payload);
}

/** Удалить резервную копию с сервера (например, при смене устройства). */
async function deleteKeyBackup(keyId) {
  const response = await api.delete("/api/keys/backup/" + encodeURIComponent(keyId));
  return response.data ? response.data.data : null;
}

/** Локальный ключ есть на этом устройстве? */
async function hasLocalKey(userId) {
  const pair = await getLocalKeyPair(userId);
  return !!(pair && pair.keyId);
}

export { createKeyBackup, restoreKeyBackup, listKeyBackups, deleteKeyBackup, hasLocalKey };

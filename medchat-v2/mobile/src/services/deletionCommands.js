/**
 * «Удалить у обоих» на телефоне — клиентская половина команд удаления.
 *
 * Порядок тот же, что в вебе (`web/src/services/deletionCommands.js`): сначала
 * удаление в SQLite, потом ack. Пока ack не ушёл, pendant-команда остаётся на
 * сервере и будет выдана снова — поэтому удаление никогда не теряется на
 * устройстве, которое было офлайн.
 *
 * Транспорт передаётся функцией request(path, body), чтобы логика проверялась
 * jest-тестами без нативного SQLite и сети.
 */

import { ed25519 } from '@noble/curves/ed25519';

function randomCommandId() {
  const bytes = ed25519.utils.randomSecretKey().slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function fetchPendingDeletions(request, deviceKeyId) {
  const data = await request('/api/messages/deletions/pending', deviceKeyId ? { deviceKeyId } : {});
  return (data && data.commands) || [];
}

/**
 * Локально удалить и подтвердить. Ошибку ack не выбрасываем: локальная копия
 * уже удалена, команда повторится при следующей синхронизации.
 */
export async function applyDeletionCommand(request, command, { removeLocal, deviceKeyId } = {}) {
  if (typeof request !== 'function' || typeof removeLocal !== 'function') {
    throw new TypeError('applyDeletionCommand requires request and removeLocal');
  }
  const messageId = command && command.messageId;

  try {
    await removeLocal(messageId);
  } catch (error) {
    return { applied: false, acked: false, error };
  }

  try {
    await request(
      `/api/messages/deletions/${command.id}/ack`,
      deviceKeyId ? { deviceKeyId } : {}
    );
    return { applied: true, acked: true, error: null };
  } catch (error) {
    return { applied: true, acked: false, error };
  }
}

/**
 * Применить все pending-команды этого ключа: серверный сигнал приходит на все
 * устройства пользователя, поэтому подтверждать можно только строки из своего
 * pending-списка (иначе 403 на чужой tombstone).
 */
export async function syncPendingDeletions(request, deviceKeyId, { removeLocal } = {}) {
  if (typeof removeLocal !== 'function') {
    throw new TypeError('syncPendingDeletions requires removeLocal');
  }
  const pending = await fetchPendingDeletions(request, deviceKeyId);
  const deleted = [];
  const unacked = [];
  const results = [];
  for (const command of pending) {
    const outcome = await applyDeletionCommand(request, command, { removeLocal, deviceKeyId });
    results.push({ command, applied: outcome.applied, acked: outcome.acked, error: outcome.error });
    if (outcome.applied) deleted.push(command.messageId);
    if (!outcome.acked) unacked.push({ command, error: outcome.error });
  }
  return { deleted, unacked, results };
}

/**
 * Каноническая форма команды под подписью: те же поля и порядок, что в MCT1
 * на сервере (`server/src/utils/tombstoneSignature.js`). Расхождение форм
 * = отклонённая команда.
 */
export function canonicalTombstoneBytes(fields) {
  const createdAt = new Date(fields.createdAt).toISOString();
  const expiresAt = new Date(fields.expiresAt).toISOString();
  const lines = [
    'MCT1',
    String(fields.commandId),
    String(fields.messageId),
    String(fields.chatId),
    String(fields.initiatorUserId),
    String(fields.initiatorDeviceKeyId),
    String(fields.scope),
    String(fields.targets),
    createdAt,
    expiresAt,
  ];
  return new TextEncoder().encode(lines.join('\n'));
}

export { randomCommandId };

/** Семь дней — тот же срок, что сервер хранит неисполненные tombstone. */
export const COMMAND_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Запросить удаление у обоих от имени этого устройства.
 *
 * Команда подписывается Ed25519-ключом устройства (тот же, что подписывает
 * конверты): подпись покрывает id команды, сообщение, чат, инициатора,
 * устройство, scope, правило адресатов и сроки. Сервер проверяет её по
 * зарегистрированному `signingPublicKey` и отклоняет неподписанное.
 *
 * @param signing {{commandId: string, signingSecretKey: Uint8Array(32), keyId: string, userId: string, chatId: string}}
 */
export async function requestDeleteEverywhere(request, messageId, signing) {
  if (!signing || !signing.commandId || !signing.signingSecretKey || !signing.keyId) {
    throw new TypeError('requestDeleteEverywhere requires commandId, signingSecretKey and keyId');
  }
  const commandId = String(signing.commandId);
  const fields = {
    commandId,
    messageId,
    chatId: String(signing.chatId),
    initiatorUserId: String(signing.userId),
    initiatorDeviceKeyId: String(signing.keyId),
    scope: 'everywhere',
    targets: 'server-derived',
    createdAt: signing.createdAt || new Date(),
  };
  fields.expiresAt = new Date(new Date(fields.createdAt).getTime() + COMMAND_TTL_MS);
  const signature = toBase64(ed25519.sign(canonicalTombstoneBytes(fields), signing.signingSecretKey));
  return request(`/api/messages/${messageId}/delete-everywhere`, {
    signature,
    commandId,
    initiatorDeviceKeyId: String(signing.keyId),
    signedAt: new Date(fields.createdAt).toISOString(),
  });
}

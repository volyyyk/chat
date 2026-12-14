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
  for (const command of pending) {
    const outcome = await applyDeletionCommand(request, command, { removeLocal, deviceKeyId });
    if (outcome.applied) deleted.push(command.messageId);
    if (!outcome.acked) unacked.push({ command, error: outcome.error });
  }
  return { deleted, unacked };
}

/**
 * Запросить удаление у обоих от имени этого устройства.
 */
export async function requestDeleteEverywhere(request, messageId, signature) {
  return request(`/api/messages/${messageId}/delete-everywhere`, {
    signature: signature || undefined,
  });
}

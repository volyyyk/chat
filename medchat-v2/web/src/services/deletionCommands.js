/**
 * «Удалить у обоих» — клиентская половина команд удаления.
 *
 * Порядок соблюдает продуктовое правило: устройство сначала применяет удаление
 * в своём локальном хранилище (IndexedDB-архив и открытый список чата), и только
 * затем отправляет ack. Если локальное применение упало — ack не уходит, команда
 * остаётся pending и будет доставлена снова.
 *
 * Транспорт передаётся параметром (как api в relayAck), чтобы чистая логика
 * проверялась node-тестами без сборки Vite.
 */

/**
 * Канонический текст подписи: то, что подписывает устройство-инициатор.
 */
export function tombstonePayload(messageId, chatId) {
  return ["loomed-deletion-v1", messageId, chatId].join("|");
}

/**
 * Pending-команды этого устройства. deviceKeyId опускается для legacy-ящиков:
 * сервер сам отвечает на user-level строки.
 */
export async function fetchPendingDeletions(api, deviceKeyId) {
  const body = deviceKeyId ? { deviceKeyId } : {};
  const data = await api.post("/api/messages/deletions/pending", body);
  return (data && data.commands) || [];
}

/**
 * Применить удаление локально и подтвердить. Возвращает сводку; ошибки ack не
 * выбрасывает — локальное применение уже выполнено, ack повторится позже.
 *
 * deviceKeyId обязателен для per-device строки: сервер отвечает 403, если
 * устройство подтверждает чужой tombstone (см. deletionCommandService.ack).
 */
export async function applyDeletionCommand(api, command, { deleteLocal, deviceKeyId } = {}) {
  if (!api || typeof api.post !== "function" || typeof deleteLocal !== "function") {
    throw new TypeError("applyDeletionCommand requires api and deleteLocal");
  }
  const messageId = command && command.messageId;
  let removed = false;
  try {
    await deleteLocal(messageId);
    removed = true;
  } catch (error) {
    return { applied: false, acked: false, error };
  }

  try {
    await api.post(`/api/messages/deletions/${command.id}/ack`, deviceKeyId ? { deviceKeyId } : {});
    return { applied: removed, acked: true, error: null };
  } catch (error) {
    return { applied: removed, acked: false, error };
  }
}

/**
 * Применить все pending-команды этого устройства. Используется и при открытии
 * чата, и по сокет-сигналу: сервер рассылает сигнал на все устройства
 * пользователя, поэтому подтверждать можно только то, что реально пришло в
 * pending-списке этого ключа.
 */
export async function syncPendingDeletions(api, deviceKeyId, { deleteLocal } = {}) {
  if (typeof deleteLocal !== "function") {
    throw new TypeError("syncPendingDeletions requires deleteLocal");
  }
  const pending = await fetchPendingDeletions(api, deviceKeyId);
  const deleted = [];
  const unacked = [];
  for (const command of pending) {
    const outcome = await applyDeletionCommand(api, command, { deleteLocal, deviceKeyId });
    if (outcome.applied) deleted.push(command.messageId);
    if (!outcome.acked) unacked.push({ command, error: outcome.error });
  }
  return { deleted, unacked };
}

/**
 * Запросить «удалить у обоих» от имени этого устройства.
 */
export async function requestDeleteEverywhere(api, messageId, signature) {
  return api.post(`/api/messages/${messageId}/delete-everywhere`, {
    signature: signature || undefined,
  });
}

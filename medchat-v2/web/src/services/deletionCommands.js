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

import { ed25519 } from "@noble/curves/ed25519";

/** Ed25519 возвращает байты, сервер принимает подпись в base64. */
function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** Семь дней — тот же срок, что сервер хранит неисполненные tombstone. */
export const COMMAND_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Каноническая форма команды под подписью: те же поля и порядок, что в MCT1. */
export function canonicalTombstoneBytes(fields) {
  const createdAt = new Date(fields.createdAt).toISOString();
  const expiresAt = new Date(fields.expiresAt).toISOString();
  const lines = [
    "MCT1",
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
  return new TextEncoder().encode(lines.join("\n"));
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
  const results = [];
  for (const command of pending) {
    const outcome = await applyDeletionCommand(api, command, { deleteLocal, deviceKeyId });
    results.push({ command, applied: outcome.applied, acked: outcome.acked, error: outcome.error });
    if (outcome.applied) deleted.push(command.messageId);
    if (!outcome.acked) unacked.push({ command, error: outcome.error });
  }
  return { deleted, unacked, results };
}

/**
 * Запросить «удалить у обоих» от имени этого устройства.
 *
 * Команда подписывается Ed25519-ключом устройства (формат MCT1, сервер
 * проверяет её по зарегистрированному `signingPublicKey`): подпись покрывает
 * id команды, сообщение, чат, инициатора, устройство, scope, правило
 * адресатов и сроки. Без подписи сервер отклоняет команду.
 *
 * @param signing {{commandId: string, signingSecretKey: Uint8Array(32), keyId: string}}
 */
export async function requestDeleteEverywhere(api, messageId, signing) {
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
  fields.expiresAt = new Date(
    new Date(fields.createdAt).getTime() + COMMAND_TTL_MS
  );
  const signature = toBase64(ed25519.sign(canonicalTombstoneBytes(fields), signing.signingSecretKey));
  return api.post(`/api/messages/${messageId}/delete-everywhere`, {
    signature,
    commandId,
    initiatorDeviceKeyId: String(signing.keyId),
    signedAt: new Date(fields.createdAt).toISOString(),
  });
}

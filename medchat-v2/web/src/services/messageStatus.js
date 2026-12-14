/**
 * Статусы сообщений (спецификация §6.2) на веб-клиенте.
 *
 * Статус приходит с сервера (`POST /api/chats/:id/message-status`), потому что
 * доставка, прочтение и удаление — серверные события. Клиент добавляет только
 * «Отправляется» (у сообщения ещё нет server id) и «Ошибка» для неудачной
 * отправки. Подменять серверные статусы локальным оптимизмом нельзя: «принято»
 * значит, что устройство собеседника действительно сохранило сообщение.
 */

export const STATUS_LABELS = {
  sending: 'Отправляется',
  sent: 'На сервере',
  delivered: 'Принято собеседником',
  read: 'Прочитано',
  deleting: 'Удаление с сервера',
  undelivered: 'Не доставлено за 3 дня',
  failed: 'Ошибка',
};

/** Подпись статуса для UI; неизвестный статус не показываем как выдуманный. */
export function statusLabel(status) {
  return STATUS_LABELS[status] || null;
}

/** Статус сообщения, которого ещё нет на сервере. */
export const LOCAL_SENDING = 'sending';
export const LOCAL_FAILED = 'failed';

export async function fetchMessageStatuses(api, chatId, messageIds) {
  const ids = (messageIds || []).filter(Boolean).slice(0, 200);
  if (!ids.length) return {};
  const data = await api.post(`/api/chats/${chatId}/message-status`, { messageIds: ids });
  const map = {};
  for (const row of (data && data.data) || []) {
    map[row.messageId] = row.status;
  }
  return map;
}

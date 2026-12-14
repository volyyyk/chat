/**
 * Статусы сообщений (спецификация §6.2) на телефоне.
 *
 * Статус приходит с сервера, потому что доставка, прочтение и удаление —
 * серверные события. Клиент добавляет только «Отправляется» (нет server id) и
 * «Ошибка» для неудачной отправки.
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

export function statusLabel(status) {
  return STATUS_LABELS[status] || null;
}

export async function fetchMessageStatuses(request, chatId, messageIds) {
  const ids = (messageIds || []).filter(Boolean).slice(0, 200);
  if (!ids.length) return {};
  const data = await request(`/api/chats/${chatId}/message-status`, { messageIds: ids });
  const map = {};
  for (const row of (data && data.data) || []) {
    map[row.messageId] = row.status;
  }
  return map;
}

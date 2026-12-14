'use strict';

/**
 * Статусы сообщений (спецификация §6.2).
 *
 * Статус выводится из реальных событий, а не из локального оптимизма:
 *  - «Отправляется» клиент показывает сам, пока нет server id;
 *  - «На сервере» — строки в БД достаточно;
 *  - «Принято собеседником» — хотя бы одно устройство адресата подтвердило
 *    получение (message_deliveries.acked_at или receipt.deliveredAt);
 *  - «Прочитано» — адресат открыл сообщение (receipt.readAt);
 *  - «Удаление с сервера» — есть неподтверждённый tombstone по сообщению;
 *  - «Не доставлено за 3 дня» — истёк 72-часовой TTL релея, а подтверждения нет;
 *  - «Ошибка» — сообщение помечено failed.
 *
 * Получение на одном устройстве не означает получение на всех: для «Принято»
 * достаточно одного подтверждения, и это прямо оговорено в §6.2.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');

const RELAY_TTL_MS = 72 * 60 * 60 * 1000;
const MAX_IDS = 200;

function deriveStatus({ message, deliveries, receipts, tombstones, now }) {
  if (message.status === 'failed') {
    return { status: 'failed' };
  }

  const recipientRead = receipts.some((r) => r.readAt);
  if (recipientRead) return { status: 'read' };

  const delivered = receipts.some((r) => r.deliveredAt) || deliveries.some((d) => d.ackedAt);
  if (delivered) return { status: 'delivered' };

  const deletionPending = tombstones.some((t) => !t.ackedAt);
  if (deletionPending) return { status: 'deleting' };

  const createdAt = new Date(message.createdAt).getTime();
  if (Number.isFinite(createdAt) && createdAt + RELAY_TTL_MS < now) {
    return { status: 'undelivered' };
  }

  return { status: 'sent' };
}

async function loadChatParticipants(chatId) {
  const chat = await models.Chat.findByPk(chatId, {
    include: [
      { model: models.Patient, as: 'patient', attributes: ['userId'] },
      { model: models.Doctor, as: 'doctor', attributes: ['userId'] },
    ],
  });
  if (!chat) throw new AppError('Chat not found', 404, 'NOT_FOUND');

  // Legacy chats may have no chat_participants rows; the chat's own patient and
  // doctor are always participants.
  const rows = await models.ChatParticipant.findAll({
    where: { chatId: chat.id },
    attributes: ['userId'],
  });
  const participants = [
    ...new Set([
      ...rows.map((p) => String(p.userId)),
      ...(chat.patient && chat.patient.userId ? [String(chat.patient.userId)] : []),
      ...(chat.doctor && chat.doctor.userId ? [String(chat.doctor.userId)] : []),
    ]),
  ];
  return { chat, participants };
}

async function statusesForMessages({ chatId, user, messageIds }) {
  const { chat, participants } = await loadChatParticipants(chatId);
  if (!participants.includes(String(user.id))) {
    throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
  }

  const ids = [...new Set(messageIds.map(String))].slice(0, MAX_IDS);
  if (!ids.length) return [];

  const messages = await models.Message.findAll({
    where: { id: ids, chatId: chat.id },
    attributes: ['id', 'createdAt', 'status'],
  });

  const recipientIds = participants.filter((p) => p !== String(user.id));
  const Op = models.Sequelize.Op;
  const [deliveries, receipts, tombstones] = await Promise.all([
    models.MessageDelivery.findAll({
      where: { messageId: { [Op.in]: ids }, recipientUserId: { [Op.in]: recipientIds } },
      attributes: ['messageId', 'recipientUserId', 'ackedAt'],
    }),
    models.MessageReadReceipt.findAll({
      where: { messageId: { [Op.in]: ids }, userId: { [Op.in]: recipientIds } },
      attributes: ['messageId', 'userId', 'deliveredAt', 'readAt'],
    }),
    models.MessageDeletionCommand.findAll({
      where: { messageId: { [Op.in]: ids }, targetUserId: { [Op.in]: recipientIds } },
      attributes: ['messageId', 'ackedAt'],
    }),
  ]);

  const byMessage = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const key = String(row.messageId);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  };
  const deliveriesByMessage = byMessage(deliveries);
  const receiptsByMessage = byMessage(receipts);
  const tombstonesByMessage = byMessage(tombstones);

  const now = Date.now();
  return messages.map((message) => {
    const key = String(message.id);
    const outcome = deriveStatus({
      message: message.get ? message.get({ plain: true }) : message,
      deliveries: deliveriesByMessage.get(key) || [],
      receipts: receiptsByMessage.get(key) || [],
      tombstones: tombstonesByMessage.get(key) || [],
      now,
    });
    return { messageId: key, ...outcome };
  });
}

/**
 * Рассылка свежих статусов по сокету.
 *
 * Статус у каждого участника свой: отправитель видит доставку и прочтение,
 * получатель — только своё сообщение. Поэтому событие уходит в личную комнату
 * `user:<id>` каждого участника, а не в общую комнату чата.
 */
async function broadcastStatuses({ chatId, messageIds, io }) {
  if (!io || !messageIds || !messageIds.length) return 0;
  const ids = [...new Set(messageIds.map(String))].slice(0, MAX_IDS);
  if (!ids.length) return 0;
  const participants = (await loadChatParticipants(chatId)).participants;

  // Участнику нужны статусы только его собственных сообщений: о доставке чужих
  // он узнаёт как получатель, и это не его данные.
  const rows = await models.Message.findAll({
    where: { id: ids, chatId },
    attributes: ['id', 'senderId'],
  });
  const ownIdsByUser = new Map();
  for (const row of rows) {
    const sender = String(row.senderId);
    if (!ownIdsByUser.has(sender)) ownIdsByUser.set(sender, []);
    ownIdsByUser.get(sender).push(String(row.id));
  }

  let delivered = 0;
  for (const participantId of participants) {
    const ownIds = ownIdsByUser.get(participantId);
    if (!ownIds || !ownIds.length) continue;
    const own = await statusesForMessages({ chatId, user: { id: participantId }, messageIds: ownIds });
    if (!own.length) continue;
    io.to('user:' + participantId).emit('messageStatus', { chatId: String(chatId), statuses: own });
    delivered += 1;
  }
  return delivered;
}

module.exports = {
  statusesForMessages,
  broadcastStatuses,
  deriveStatus,
  RELAY_TTL_MS,
};

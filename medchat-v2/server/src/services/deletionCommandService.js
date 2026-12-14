'use strict';

/**
 * "Delete for both" commands.
 *
 * A deletion must reach a device that is offline right now, so the requester's
 * API call never waits on delivery: the server records one tombstone per
 * addressed device, purges its ephemeral copy of the payload immediately (the
 * requester and any already-saved device keep their local copies), and hands
 * each device its tombstone when it reconnects. A device applies the deletion
 * to its local store first and only then acknowledges, mirroring the relay's
 * save-then-ack order.
 *
 * Tombstones are metadata (ids plus a signature), but they still expire: seven
 * days after issue — long past the 72-hour relay TTL — an unacked tombstone is
 * swept. By then the payload itself is long gone from the relay; a device that
 * was offline for a week learns about the deletion through its own archive
 * reconciliation, not from the server.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const relay = require('./relayService');

const COMMAND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const USER_LEVEL_DEVICE = relay.USER_LEVEL_DEVICE;

function commandExpiry(now = new Date()) {
  return new Date(now.getTime() + COMMAND_TTL_MS);
}

async function participantUserIds(chatId) {
  const rows = await models.ChatParticipant.findAll({
    where: { chatId },
    attributes: ['userId'],
  });
  return [...new Set(rows.map((row) => String(row.userId)))];
}

/**
 * The requester must be a participant of the chat the message belongs to.
 * Both the sender and any recipient may issue "delete for both".
 */
async function assertParticipant(chatId, userId) {
  const ids = await participantUserIds(chatId);
  if (!ids.includes(String(userId))) {
    throw new AppError('Not a participant of this chat', 403, 'AUTHORIZATION_ERROR');
  }
  return ids;
}

/**
 * One tombstone per addressed device of the message (v3 envelopes) or per
 * participant user (legacy boxes) — the same addressing the relay uses, so a
 * device that could have received the message also learns about its deletion.
 * Idempotent: a repeated request reuses the existing rows.
 */
async function requestEverywhereDeletion({ messageId, requesterId, signature }) {
  // Idempotency past the purge: the ephemeral copy of the message is destroyed
  // by the first request, so a repeated one finds no message row — the existing
  // tombstones are the answer then, not a 404.
  const existing = await models.MessageDeletionCommand.findAll({
    where: { messageId },
    attributes: ['id', 'targetUserId', 'deviceKeyId'],
  });
  if (existing.length > 0) {
    return {
      messageId,
      commands: existing.map((row) => ({
        id: row.id,
        targetUserId: row.targetUserId,
        deviceKeyId: row.deviceKeyId,
      })),
    };
  }

  const message = await models.Message.findByPk(messageId);
  if (!message) throw new AppError('Message not found', 404, 'NOT_FOUND');

  const ids = await assertParticipant(message.chatId, requesterId);
  const targets = await relay.messageTargets(message, ids);
  const addressable = targets.filter((target) => target.userId);

  const expiresAt = commandExpiry();
  const rows = addressable.map((target) => ({
    messageId: message.id,
    chatId: message.chatId,
    issuedByUserId: String(requesterId),
    targetUserId: target.userId,
    deviceKeyId: target.deviceKeyId || USER_LEVEL_DEVICE,
    signature: signature || null,
    expiresAt,
  }));
  if (rows.length > 0) {
    await models.MessageDeletionCommand.bulkCreate(rows, { ignoreDuplicates: true });
  }

  // The server's own copy is dropped at once; the tombstones above are what
  // offline devices get instead of the payload.
  await relay.purgeMessage(message.id);

  const commands = await models.MessageDeletionCommand.findAll({
    where: { messageId: message.id },
    attributes: ['id', 'targetUserId', 'deviceKeyId'],
  });

  return {
    messageId: message.id,
    commands: commands.map((row) => ({
      id: row.id,
      targetUserId: row.targetUserId,
      deviceKeyId: row.deviceKeyId,
    })),
  };
}

/**
 * Tombstones this device has not applied yet. A device row answers only to
 * that device; the user-level row ('') is the fallback every device of the
 * user may consume for legacy boxes.
 */
function deviceFilter(userId, deviceKeyId) {
  const keyId = deviceKeyId ? String(deviceKeyId) : USER_LEVEL_DEVICE;
  if (keyId === USER_LEVEL_DEVICE) {
    return { targetUserId: String(userId) };
  }
  return {
    targetUserId: String(userId),
    [models.Sequelize.Op.or]: [{ deviceKeyId: keyId }, { deviceKeyId: USER_LEVEL_DEVICE }],
  };
}

async function listPendingDeletions({ userId, deviceKeyId }) {
  return models.MessageDeletionCommand.findAll({
    where: {
      ...deviceFilter(userId, deviceKeyId),
      ackedAt: null,
      expiresAt: { [models.Sequelize.Op.gt]: new Date() },
    },
    attributes: ['id', 'messageId', 'chatId', 'issuedByUserId', 'signature', 'createdAt'],
    order: [['createdAt', 'ASC']],
    limit: 500,
  });
}

/**
 * The device applied the deletion to its local store. Idempotent: re-acking an
 * already acked tombstone just reports the current pending count.
 */
async function ackDeletionCommand({ commandId, userId, deviceKeyId }) {
  const command = await models.MessageDeletionCommand.findByPk(commandId);
  if (!command) throw new AppError('Deletion command not found', 404, 'NOT_FOUND');
  if (String(command.targetUserId) !== String(userId)) {
    throw new AppError('Not an addressed device of this deletion', 403, 'AUTHORIZATION_ERROR');
  }
  const keyId = deviceKeyId ? String(deviceKeyId) : USER_LEVEL_DEVICE;
  if (command.deviceKeyId !== USER_LEVEL_DEVICE && command.deviceKeyId !== keyId) {
    throw mismatch();
  }

  if (!command.ackedAt) {
    await command.update({ ackedAt: new Date() });
  }
  const remaining = await models.MessageDeletionCommand.count({
    where: {
      messageId: command.messageId,
      ackedAt: null,
      expiresAt: { [models.Sequelize.Op.gt]: new Date() },
    },
  });
  return { acked: true, remaining };
}

function mismatch() {
  return new AppError('Not an addressed device of this deletion', 403, 'AUTHORIZATION_ERROR');
}

async function sweepExpired() {
  return models.MessageDeletionCommand.destroy({
    where: { expiresAt: { [models.Sequelize.Op.lt]: new Date() } },
  }).then((destroyed) => ({ expiredCommands: destroyed }));
}

module.exports = {
  COMMAND_TTL_MS,
  commandExpiry,
  requestEverywhereDeletion,
  listPendingDeletions,
  ackDeletionCommand,
  sweepExpired,
};

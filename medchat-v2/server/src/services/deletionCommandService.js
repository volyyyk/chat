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
const tombstoneSignature = require('../utils/tombstoneSignature');

const COMMAND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const USER_LEVEL_DEVICE = relay.USER_LEVEL_DEVICE;

/**
 * The signed command must be made by a key the requester actually registered
 * for this very device. Verification is fail-closed: an unknown or revoked
 * device, a missing signature or a bad signature all refuse the command — an
 * unsigned tombstone is never treated as proof.
 */
async function verifyAgainstDeviceKey({ fields, signature, userId, deviceKeyId, checkSkew = true }) {
  const fieldError = tombstoneSignature.validateTombstoneFields(fields, {
    ttlMs: COMMAND_TTL_MS,
    checkSkew,
  });
  if (fieldError) {
    throw new AppError(`Tombstone rejected: ${fieldError}`, 400, 'E2E_SIGNATURE_INVALID');
  }

  const key = await models.UserKey.findOne({
    where: { userId: String(userId), keyId: String(deviceKeyId) },
    attributes: ['signingPublicKey', 'isActive'],
  });
  if (!key || !key.isActive || !key.signingPublicKey) {
    throw new AppError('Signing device is unknown or revoked', 403, 'E2E_SIGNATURE_UNKNOWN_KEY');
  }

  const ok = tombstoneSignature.verifyTombstoneSignature(fields, signature, key.signingPublicKey);
  if (!ok) {
    throw new AppError('Tombstone signature verification failed', 400, 'E2E_SIGNATURE_INVALID');
  }
}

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
 *
 * The command must carry a valid Ed25519 signature (MCT1) made by the
 * requester's registered device key: messageId, chatId, initiator and device,
 * scope, target rule and the timestamps are all covered by the signature, so
 * a tampered field, a cross-chat transplant or a forged command fails here
 * before anything is purged.
 */
async function requestEverywhereDeletion({
  messageId,
  requesterId,
  signature,
  commandId,
  initiatorDeviceKeyId,
  signedAt,
}) {
  if (!initiatorDeviceKeyId) {
    throw new AppError('The command must name the signing device', 400, 'VALIDATION_ERROR');
  }
  if (typeof signature !== 'string' || !signature.length) {
    throw new AppError('A signed command is required', 400, 'E2E_SIGNATURE_INVALID');
  }

  // Idempotency past the purge: the ephemeral copy of the message is destroyed
  // by the first request, so a repeated one finds no message row — the existing
  // tombstones are the answer then, not a 404. The repeat must carry the same
  // signed command as the original: the caller's signature is verified over the
  // stored command id, chat and signed instant, and a replayed command with a
  // new id is refused rather than silently accepted.
  const existing = await models.MessageDeletionCommand.findAll({
    where: { messageId },
    attributes: ['id', 'targetUserId', 'deviceKeyId', 'commandId', 'chatId', 'issuedByUserId', 'expiresAt', 'createdAt', 'signedCreatedAt', 'signature'],
  });
  if (existing.length > 0) {
    const first = existing[0];
    if (!first.signature) {
      throw new AppError('This deletion carries no signature', 400, 'E2E_SIGNATURE_INVALID');
    }
    const storedCommandId = String(first.commandId || first.id);
    if (String(commandId) !== storedCommandId) {
      throw new AppError('This deletion was already issued under another command id', 409, 'DELETION_CONFLICT');
    }
    await verifyAgainstDeviceKey({
      fields: {
        commandId: storedCommandId,
        messageId,
        chatId: first.chatId,
        initiatorUserId: String(first.issuedByUserId),
        initiatorDeviceKeyId,
        scope: tombstoneSignature.SCOPE_EVERYWHERE,
        targets: tombstoneSignature.TARGETS_RULE,
        createdAt: first.signedCreatedAt || first.createdAt,
        expiresAt: first.expiresAt,
      },
      signature,
      userId: first.issuedByUserId,
      deviceKeyId: initiatorDeviceKeyId,
      checkSkew: false,
    });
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

  // The device signs its own instant: the server never mints the timestamp and
  // then verifies it, because that can never match the bytes the device signed.
  // It only checks that the signed instant is fresh and that its TTL is exactly
  // the protocol's, then stores that verified window.
  if (!signedAt) {
    throw new AppError('A signed deletion must name its issue time', 400, 'E2E_SIGNATURE_INVALID');
  }
  const createdAt = new Date(signedAt);
  if (Number.isNaN(createdAt.getTime())) {
    throw new AppError('A signed deletion must name a valid issue time', 400, 'E2E_SIGNATURE_INVALID');
  }
  const expiresAt = commandExpiry(createdAt);
  await verifyAgainstDeviceKey({
    fields: {
      commandId: commandId || messageId,
      messageId: message.id,
      chatId: message.chatId,
      initiatorUserId: String(requesterId),
      initiatorDeviceKeyId,
      scope: tombstoneSignature.SCOPE_EVERYWHERE,
      targets: tombstoneSignature.TARGETS_RULE,
      createdAt,
      expiresAt,
    },
    signature,
    userId: requesterId,
    deviceKeyId: initiatorDeviceKeyId,
  });

  const rows = addressable.map((target) => ({
    messageId: message.id,
    chatId: message.chatId,
    commandId: commandId || messageId,
    issuedByUserId: String(requesterId),
    targetUserId: target.userId,
    deviceKeyId: target.deviceKeyId || USER_LEVEL_DEVICE,
    signature,
    signedCreatedAt: createdAt,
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

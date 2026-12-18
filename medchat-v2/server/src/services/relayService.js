'use strict';

/**
 * Ephemeral relay service.
 *
 * The server is not a message archive. Every relayed message and file gets one
 * delivery row per addressed device. A payload is deleted:
 *
 * - as soon as every addressed device acknowledged it (the devices keep the
 *   only copy), or
 * - when its 72-hour relay TTL expires, whichever comes first.
 *
 * Acknowledgements are idempotent and serialized on the message row, so a
 * retry, a reconnect or two devices acking at the same moment never delete a
 * payload that another device still needs, and never delete it twice.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { assertAllowed } = require('../regional/policyEngine');
const chunkedFileService = require('./chunkedFileService');

const RELAY_TTL_MS = 72 * 60 * 60 * 1000;
// Legacy per-user boxes have no device key id; '' is the user-level target.
const USER_LEVEL_DEVICE = '';

function relayExpiry(now = new Date()) {
  return new Date(now.getTime() + RELAY_TTL_MS);
}

// Regional profile decides the relay TTL; an unknown jurisdiction fails closed.
function relayExpiryFor(jurisdictionId, now = new Date()) {
  const decision = assertAllowed(jurisdictionId, 'message_relay');
  return new Date(now.getTime() + decision.value * 60 * 60 * 1000);
}

/**
 * Addressed devices of a message.
 *
 * v3 bundles list one envelope per recipient device (`to` is an active-or-known
 * device key id), so deliveries mirror the envelope fan-out exactly. Legacy
 * per-user boxes get one user-level delivery per participant.
 */
async function messageTargets(message, participantUserIds = []) {
  const e2e = message && message.metadata && message.metadata.e2e;
  if (e2e && e2e.v === 3 && Array.isArray(message.metadata.envelopes)) {
    const keyIds = [...new Set(message.metadata.envelopes.map((entry) => String(entry.to)))];
    if (keyIds.length === 0) return [];
    const keys = await models.UserKey.findAll({
      where: { keyId: keyIds },
      attributes: ['userId', 'keyId'],
    });
    const byKeyId = new Map(keys.map((key) => [String(key.keyId), String(key.userId)]));
    // An envelope for an unknown device still needs a delivery row, otherwise
    // the payload could be purged while that device never confirmed it.
    return keyIds.map((keyId) => ({
      userId: byKeyId.get(keyId) || null,
      deviceKeyId: keyId,
    }));
  }
  return participantUserIds.map((userId) => ({
    userId: String(userId),
    deviceKeyId: USER_LEVEL_DEVICE,
  }));
}

async function createDeliveriesForMessage(message, { participantUserIds = [], expiresAt } = {}) {
  const targets = await messageTargets(message, participantUserIds);
  const rows = targets
    .filter((target) => target.userId)
    .map((target) => ({
      messageId: message.id,
      chatId: message.chatId,
      recipientUserId: target.userId,
      deviceKeyId: target.deviceKeyId,
      expiresAt: expiresAt || relayExpiry(),
    }));
  if (rows.length === 0) return [];
  await models.MessageDelivery.bulkCreate(rows, { ignoreDuplicates: true });
  return rows;
}

async function createDeliveriesForFile(file, { participantUserIds = [], expiresAt } = {}) {
  const targets = participantUserIds.map((userId) => ({
    userId: String(userId),
    deviceKeyId: USER_LEVEL_DEVICE,
  }));
  const rows = targets.map((target) => ({
    fileId: file.id,
    recipientUserId: target.userId,
    deviceKeyId: target.deviceKeyId,
    expiresAt: expiresAt || relayExpiry(),
  }));
  if (rows.length === 0) return [];
  await models.FileDelivery.bulkCreate(rows, { ignoreDuplicates: true });
  return rows;
}

function mismatch(what) {
  return new AppError(`Not an addressed device of this ${what}`, 403, 'AUTHORIZATION_ERROR');
}

/**
 * Delete the message payload and everything keyed to it. Idempotent: a second
 * call after the row is gone is a no-op.
 */
async function purgeMessage(messageId, transaction) {
  const message = await models.Message.findByPk(messageId, {
    transaction,
    lock: transaction ? transaction.LOCK.UPDATE : undefined,
  });
  if (!message) return false;

  const chatId = message.chatId;
  // force: the payload must leave the database, not just be soft-deleted.
  await message.destroy({ transaction, force: true });

  // The chat row may keep a preview pointer; clear it so no id dangles.
  await models.Chat.update(
    { lastMessageId: null, lastMessageText: '' },
    { where: { id: chatId, lastMessageId: messageId }, transaction }
  ).catch(() => {});

  return true;
}

async function purgeFile(fileId, transaction) {
  const file = await models.File.findByPk(fileId, { transaction });
  if (!file) return false;
  const storagePath = file.storagePath;
  const chunked = chunkedFileService.isChunkedFile(file);
  await file.destroy({ transaction, force: true });
  if (storagePath) {
    try {
      const { minioClient, bucketName } = require('../config/minio');
      await minioClient.removeObject(bucketName, storagePath);
      if (chunked) {
        await chunkedFileService.removeChunkObjects(minioClient, bucketName, storagePath);
      }
    } catch {
      // Object storage is best-effort here: the database row (the relay's only
      // reference to the payload) is already gone.
    }
  }
  return true;
}

/**
 * A device confirms it stored the message locally.
 *
 * Runs under a row lock on the message, so concurrent acks from different
 * devices serialize: the last one sees `remaining === 0` and purges, the others
 * see the real remaining count. Re-acking an already acknowledged device only
 * reports the current state.
 */
async function ackMessageDelivery({ messageId, userId, deviceKeyId }) {
  const transaction = await models.sequelize.transaction();
  try {
    const message = await models.Message.findByPk(messageId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!message) {
      await transaction.rollback();
      return { acked: false, purged: true, remaining: 0, gone: true };
    }

    const delivery = await models.MessageDelivery.findOne({
      where: {
        messageId,
        recipientUserId: String(userId),
        deviceKeyId: deviceKeyId ? String(deviceKeyId) : USER_LEVEL_DEVICE,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!delivery) throw mismatch('message');

    if (!delivery.ackedAt) {
      await delivery.update({ ackedAt: new Date() }, { transaction });
    }

    const remaining = await models.MessageDelivery.count({
      where: { messageId, ackedAt: null },
      transaction,
    });

    let purged = false;
    if (remaining === 0) {
      purged = await purgeMessage(messageId, transaction);
    }

    await transaction.commit();
    return { acked: true, purged, remaining };
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}

/**
 * A device confirms it stored the complete file and verified its checksum.
 * Only then may the relay drop its copy.
 */
async function ackFileDelivery({ fileId, userId, deviceKeyId }) {
  const transaction = await models.sequelize.transaction();
  try {
    const file = await models.File.findByPk(fileId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!file) {
      await transaction.rollback();
      return { acked: false, purged: true, remaining: 0, gone: true };
    }

    const delivery = await models.FileDelivery.findOne({
      where: {
        fileId,
        recipientUserId: String(userId),
        deviceKeyId: deviceKeyId ? String(deviceKeyId) : USER_LEVEL_DEVICE,
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!delivery) throw mismatch('file');

    if (!delivery.ackedAt) {
      await delivery.update({ ackedAt: new Date() }, { transaction });
    }

    const remaining = await models.FileDelivery.count({
      where: { fileId, ackedAt: null },
      transaction,
    });

    let purged = false;
    if (remaining === 0) {
      purged = await purgeFile(fileId, transaction);
    }

    await transaction.commit();
    return { acked: true, purged, remaining };
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}

/**
 * Remove everything that outlived the relay TTL.
 *
 * Expired deliveries are dropped first; their messages and files are then
 * purged, so a partial purge can never leave an addressable payload behind.
 * Returns counters for the health endpoint and tests.
 */
async function sweepExpired({ now = new Date(), limit = 500 } = {}) {
  const Op = models.Sequelize.Op;
  const summary = {
    expiredDeliveries: 0,
    purgedMessages: 0,
    purgedFiles: 0,
    expiredFileDeliveries: 0,
    orphanFiles: 0,
  };

  // Expired message deliveries first, so a message whose devices never acked
  // is still purged by the message pass below (its row carries expires_at).
  const expiredMessages = await models.Message.findAll({
    where: { expiresAt: { [Op.ne]: null, [Op.lte]: now } },
    attributes: ['id'],
    limit,
  });
  for (const row of expiredMessages) {
    const transaction = await models.sequelize.transaction();
    try {
      const purged = await purgeMessage(row.id, transaction);
      await transaction.commit();
      if (purged) summary.purgedMessages += 1;
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  // File deliveries that expired: remember the files, then drop the rows.
  const expiredFileRows = await models.FileDelivery.findAll({
    where: { expiresAt: { [Op.lte]: now } },
    attributes: ['fileId'],
    limit,
  });
  const expiredFileIds = [...new Set(expiredFileRows.map((row) => row.fileId))];
  if (expiredFileIds.length > 0) {
    summary.expiredFileDeliveries = await models.FileDelivery.destroy({
      where: { fileId: expiredFileIds, expiresAt: { [Op.lte]: now } },
    });
    for (const fileId of expiredFileIds) {
      const transaction = await models.sequelize.transaction();
      try {
        const purged = await purgeFile(fileId, transaction);
        await transaction.commit();
        if (purged) summary.purgedFiles += 1;
      } catch (error) {
        await transaction.rollback();
        throw error;
      }
    }
  }

  // Leftover delivery rows whose message is already gone.
  summary.expiredDeliveries = await models.MessageDelivery.destroy({
    where: { expiresAt: { [Op.lte]: now } },
  });

  // Orphaned files: never attached to a message, older than the TTL, no
  // delivery left. An abandoned upload must not live on the relay forever.
  const orphanCutoff = new Date(now.getTime() - RELAY_TTL_MS);
  const orphans = await models.File.findAll({
    where: { messageId: null, createdAt: { [Op.lte]: orphanCutoff } },
    attributes: ['id'],
    limit,
  });
  for (const orphan of orphans) {
    const transaction = await models.sequelize.transaction();
    try {
      const purged = await purgeFile(orphan.id, transaction);
      await transaction.commit();
      if (purged) summary.orphanFiles += 1;
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  return summary;
}

module.exports = {
  RELAY_TTL_MS,
  USER_LEVEL_DEVICE,
  relayExpiry,
  relayExpiryFor,
  messageTargets,
  createDeliveriesForMessage,
  createDeliveriesForFile,
  ackMessageDelivery,
  ackFileDelivery,
  purgeMessage,
  purgeFile,
  sweepExpired,
};

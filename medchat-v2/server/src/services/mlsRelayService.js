'use strict';

/**
 * MLS relay service (RFC 9420).
 *
 * The server never holds MLS group secrets. It stores:
 * - one-time public KeyPackages (24h TTL, locked single claim);
 * - group routing metadata (epoch, member leaf identities);
 * - MLS ciphertext (proposal / commit / application) for at most 72 hours,
 *   deleted as soon as every addressed device acknowledges local storage.
 *
 * Every state transition runs in a transaction; epoch changes from commits
 * are serialized with a row lock on mls_groups so two competing commits on
 * the same epoch cannot both win.
 */

const { Op } = require('sequelize');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { canAccessChat, getAccessibleChatIds } = require('../utils/chatAccess');

const MLS_TTL_MS = 72 * 60 * 60 * 1000;
const KEY_PACKAGE_TTL_MS = 24 * 60 * 60 * 1000;
// MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519 is the only ciphersuite the
// Loomed MLS engine negotiates (core/src/mls_engine.rs).
const ALLOWED_CIPHERSUITES = [1];
const MESSAGE_TYPES = ['application', 'proposal', 'commit'];
const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const MAX_KEY_PACKAGE_CHARS = 32 * 1024;
const MAX_CIPHERTEXT_CHARS = 1024 * 1024;
const MAX_MEMBERS_PER_COMMIT = 32;

function mlsExpiry(now = new Date()) {
  return new Date(now.getTime() + MLS_TTL_MS);
}

function keyPackageExpiry(now = new Date()) {
  return new Date(now.getTime() + KEY_PACKAGE_TTL_MS);
}

function invalid(message, code = 'VALIDATION_ERROR', status = 400, details = null) {
  return new AppError(message, status, code, details);
}

function requireBase64(value, field, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !BASE64_RE.test(value)) {
    throw invalid(`${field} must be a non-empty base64 string up to ${max} characters`);
  }
  return value;
}

function requireCiphersuite(value) {
  if (!Number.isInteger(value) || !ALLOWED_CIPHERSUITES.includes(value)) {
    throw invalid('ciphersuite is not supported', 'UNSUPPORTED_CIPHERSUITE');
  }
  return value;
}

function requireEpoch(value) {
  if (!Number.isInteger(value) || value < 0 || !Number.isSafeInteger(value)) {
    throw invalid('epoch must be a non-negative integer');
  }
  return value;
}

async function targetUserShape(targetUserId) {
  const target = await models.User.findByPk(targetUserId, { attributes: ['id', 'role', 'clinicId'] });
  if (!target) return null;
  const shape = { id: target.id, role: target.role, clinicId: target.clinicId };
  if (target.role === 'doctor') {
    const doctor = await models.Doctor.findOne({ where: { userId: target.id }, attributes: ['id'] });
    shape.doctorId = doctor ? doctor.id : undefined;
  }
  if (target.role === 'patient') {
    const patient = await models.Patient.findOne({ where: { userId: target.id }, attributes: ['id'] });
    shape.patientId = patient ? patient.id : undefined;
  }
  return shape;
}

async function enrichUser(user) {
  if (!user || !user.id) return user;
  const needsDoctor = user.role === 'doctor' && !user.doctorId;
  const needsPatient = user.role === 'patient' && !user.patientId;
  if (!needsDoctor && !needsPatient) return user;
  const shape = await targetUserShape(user.id);
  if (!shape) return user;
  // Explicit fields: the caller may be a Sequelize instance whose columns
  // live in dataValues and would be lost by object spread.
  return {
    id: user.id,
    role: user.role,
    clinicId: user.clinicId || shape.clinicId,
    doctorId: user.doctorId || shape.doctorId,
    patientId: user.patientId || shape.patientId,
  };
}

/**
 * Two users are related when they share at least one accessible chat
 * (participant, doctor/patient of the chat, or same clinic admin scope).
 * Own devices always qualify.
 */
async function usersShareChat(caller, targetUserId) {
  if (!caller || !caller.id || !targetUserId) return false;
  if (caller.id === targetUserId) return true;
  const target = await targetUserShape(targetUserId);
  if (!target) return false;
  const callerShape = await enrichUser(caller);
  const mine = new Set(await getAccessibleChatIds(callerShape));
  if (mine.size === 0) return false;
  const theirs = await getAccessibleChatIds(target);
  return theirs.some((id) => mine.has(id));
}

async function publishKeyPackage({ user, deviceId, ciphersuite, keyPackage, keyPackageRef }) {
  const userId = user && user.id;
  if (!userId) throw invalid('user is required', 'UNAUTHORIZED', 401);
  const cleanDeviceId = requireBase64(String(deviceId || ''), 'deviceId', 128);
  const suite = requireCiphersuite(ciphersuite);
  const pkg = requireBase64(keyPackage, 'keyPackage', MAX_KEY_PACKAGE_CHARS);
  const ref = requireBase64(keyPackageRef, 'keyPackageRef', 128);
  const now = new Date();

  return models.sequelize.transaction(async (transaction) => {
    // A device holds exactly one active KeyPackage; republishing rotates it.
    await models.MlsKeyPackage.update(
      { consumedAt: now, consumedByUserId: userId, consumedByDeviceId: 'replaced' },
      {
        where: { userId, deviceId: cleanDeviceId, consumedAt: null },
        transaction,
      }
    );
    const row = await models.MlsKeyPackage.create(
      {
        userId,
        deviceId: cleanDeviceId,
        ciphersuite: suite,
        keyPackage: pkg,
        keyPackageRef: ref,
        expiresAt: keyPackageExpiry(now),
      },
      { transaction }
    );
    return {
      id: row.id,
      deviceId: row.deviceId,
      ciphersuite: row.ciphersuite,
      keyPackageRef: row.keyPackageRef,
      expiresAt: row.expiresAt,
    };
  });
}

async function claimKeyPackage({ user, deviceId, targetUserId, targetDeviceId, ciphersuite }) {
  if (!user || !user.id) throw invalid('user is required', 'UNAUTHORIZED', 401);
  if (deviceId !== undefined && deviceId !== null) requireBase64(String(deviceId), 'deviceId', 128);
  const target = targetUserId || user.id;
  if (target !== user.id) {
    const allowed = await usersShareChat(user, target);
    if (!allowed) throw invalid('not allowed to claim a KeyPackage for this user', 'FORBIDDEN', 403);
  }
  const suite = ciphersuite === undefined || ciphersuite === null ? null : requireCiphersuite(ciphersuite);
  const now = new Date();

  return models.sequelize.transaction(async (transaction) => {
    const where = {
      userId: target,
      consumedAt: null,
      expiresAt: { [Op.gt]: now },
    };
    if (suite !== null) where.ciphersuite = suite;
    if (targetDeviceId) where.deviceId = requireBase64(String(targetDeviceId), 'targetDeviceId', 128);

    // SKIP LOCKED keeps two concurrent claims from taking the same package.
    const pkg = await models.MlsKeyPackage.findOne({
      where,
      order: [['createdAt', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
      skipLocked: true,
    });
    if (!pkg) throw invalid('no KeyPackage available', 'KEY_PACKAGE_NOT_FOUND', 404);

    await pkg.update(
      { consumedAt: now, consumedByUserId: user.id, consumedByDeviceId: deviceId || null },
      { transaction }
    );
    return {
      id: pkg.id,
      userId: pkg.userId,
      deviceId: pkg.deviceId,
      ciphersuite: pkg.ciphersuite,
      keyPackage: pkg.keyPackage,
      keyPackageRef: pkg.keyPackageRef,
    };
  });
}

async function createGroup({ user, deviceId, mlsGroupId, chatId, ciphersuite, identity }) {
  if (!user || !user.id) throw invalid('user is required', 'UNAUTHORIZED', 401);
  const cleanGroupId = requireBase64(String(mlsGroupId || ''), 'mlsGroupId', 128);
  const cleanDeviceId = requireBase64(String(deviceId || ''), 'deviceId', 128);
  const cleanIdentity = requireBase64(String(identity || ''), 'identity', 256);
  const suite = requireCiphersuite(ciphersuite);

  if (chatId) {
    const chat = await models.Chat.findByPk(chatId);
    if (!chat) throw invalid('chat not found', 'CHAT_NOT_FOUND', 404);
    const allowed = await canAccessChat(await enrichUser(user), chat);
    if (!allowed) throw invalid('not allowed to bind a group to this chat', 'FORBIDDEN', 403);
  }

  return models.sequelize.transaction(async (transaction) => {
    const existing = await models.MlsGroup.findOne({ where: { mlsGroupId: cleanGroupId }, transaction });
    if (existing) {
      if (
        existing.createdByUserId === user.id &&
        existing.createdByDeviceId === cleanDeviceId &&
        existing.status === 'active'
      ) {
        const members = await models.MlsGroupMember.findAll({
          where: { groupId: existing.id, status: 'active' },
          transaction,
        });
        return { group: existing, members, created: false };
      }
      throw invalid('mlsGroupId already exists', 'GROUP_EXISTS', 409);
    }
    const group = await models.MlsGroup.create(
      {
        mlsGroupId: cleanGroupId,
        chatId: chatId || null,
        ciphersuite: suite,
        epoch: 0,
        createdByUserId: user.id,
        createdByDeviceId: cleanDeviceId,
        status: 'active',
      },
      { transaction }
    );
    await models.MlsGroupMember.create(
      {
        groupId: group.id,
        userId: user.id,
        deviceId: cleanDeviceId,
        identity: cleanIdentity,
        leafIndex: 0,
        status: 'active',
        joinedEpoch: 0,
      },
      { transaction }
    );
    const members = await models.MlsGroupMember.findAll({
      where: { groupId: group.id, status: 'active' },
      transaction,
    });
    return { group, members, created: true };
  });
}

async function getGroup({ user, mlsGroupId }) {
  if (!user || !user.id) throw invalid('user is required', 'UNAUTHORIZED', 401);
  const cleanGroupId = requireBase64(String(mlsGroupId || ''), 'mlsGroupId', 128);
  const group = await models.MlsGroup.findOne({ where: { mlsGroupId: cleanGroupId } });
  if (!group) throw invalid('group not found', 'GROUP_NOT_FOUND', 404);
  const membership = await models.MlsGroupMember.findOne({
    where: { groupId: group.id, userId: user.id, status: 'active' },
  });
  let allowed = Boolean(membership);
  if (!allowed && group.chatId) {
    const chat = await models.Chat.findByPk(group.chatId);
    allowed = await canAccessChat(await enrichUser(user), chat);
  }
  if (!allowed) throw invalid('not a member of this group', 'FORBIDDEN', 403);
  const members = await models.MlsGroupMember.findAll({
    where: { groupId: group.id, status: 'active' },
    order: [['createdAt', 'ASC']],
  });
  return { group, members };
}

function emitGroupEvent(io, chatId, payload) {
  if (!io || !chatId) return;
  io.to(`chat:${chatId}`).emit('mls:message', payload);
}

async function postMessage({
  user,
  deviceId,
  mlsGroupId,
  messageType,
  epoch,
  ciphertext,
  addedDevices,
  removedIdentities,
  io,
}) {
  if (!user || !user.id) throw invalid('user is required', 'UNAUTHORIZED', 401);
  const cleanGroupId = requireBase64(String(mlsGroupId || ''), 'mlsGroupId', 128);
  const cleanDeviceId = requireBase64(String(deviceId || ''), 'deviceId', 128);
  if (!MESSAGE_TYPES.includes(messageType)) {
    throw invalid('messageType must be application, proposal or commit');
  }
  const cleanEpoch = requireEpoch(epoch);
  const body = requireBase64(ciphertext, 'ciphertext', MAX_CIPHERTEXT_CHARS);
  const added = addedDevices === undefined || addedDevices === null ? [] : addedDevices;
  const removed = removedIdentities === undefined || removedIdentities === null ? [] : removedIdentities;
  if (!Array.isArray(added) || added.length > MAX_MEMBERS_PER_COMMIT) {
    throw invalid(`addedDevices must be an array of at most ${MAX_MEMBERS_PER_COMMIT}`);
  }
  if (!Array.isArray(removed) || removed.length > MAX_MEMBERS_PER_COMMIT) {
    throw invalid(`removedIdentities must be an array of at most ${MAX_MEMBERS_PER_COMMIT}`);
  }
  if (messageType !== 'commit' && (added.length > 0 || removed.length > 0)) {
    throw invalid('membership changes are only valid on commit messages');
  }
  for (const entry of added) {
    if (!entry || typeof entry !== 'object') throw invalid('addedDevices entries must be objects');
    requireBase64(String(entry.userId || ''), 'addedDevices[].userId', 64);
    requireBase64(String(entry.deviceId || ''), 'addedDevices[].deviceId', 128);
    requireBase64(String(entry.identity || ''), 'addedDevices[].identity', 256);
    const allowed = await usersShareChat(user, entry.userId);
    if (!allowed) {
      throw invalid('cannot add a device of a user outside your chats', 'FORBIDDEN', 403);
    }
  }
  for (const identity of removed) {
    requireBase64(String(identity || ''), 'removedIdentities[]', 256);
  }

  const now = new Date();
  const result = await models.sequelize.transaction(async (transaction) => {
    const group = await models.MlsGroup.findOne({
      where: { mlsGroupId: cleanGroupId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!group) throw invalid('group not found', 'GROUP_NOT_FOUND', 404);
    if (group.status !== 'active') throw invalid('group is closed', 'GROUP_CLOSED', 409);

    const sender = await models.MlsGroupMember.findOne({
      where: { groupId: group.id, userId: user.id, deviceId: cleanDeviceId, status: 'active' },
      transaction,
    });
    if (!sender) throw invalid('device is not an active group member', 'NOT_GROUP_MEMBER', 403);

    const currentEpoch = Number(group.epoch);
    if (cleanEpoch !== currentEpoch) {
      throw invalid('message epoch does not match the group epoch', 'EPOCH_MISMATCH', 409, {
        currentEpoch,
      });
    }

    let nextEpoch = currentEpoch;
    if (messageType === 'commit') {
      nextEpoch = currentEpoch + 1;
      for (const entry of added) {
        const existing = await models.MlsGroupMember.findOne({
          where: { groupId: group.id, identity: entry.identity },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (existing && existing.status === 'active') {
          if (existing.deviceId !== entry.deviceId || existing.userId !== entry.userId) {
            throw invalid('identity already belongs to another active member', 'IDENTITY_CONFLICT', 409);
          }
          continue;
        }
        if (existing) {
          await existing.update(
            {
              status: 'active',
              userId: entry.userId,
              deviceId: entry.deviceId,
              joinedEpoch: nextEpoch,
              removedEpoch: null,
              removedAt: null,
              leafIndex: Number.isInteger(entry.leafIndex) ? entry.leafIndex : existing.leafIndex,
            },
            { transaction }
          );
        } else {
          await models.MlsGroupMember.create(
            {
              groupId: group.id,
              userId: entry.userId,
              deviceId: entry.deviceId,
              identity: entry.identity,
              leafIndex: Number.isInteger(entry.leafIndex) ? entry.leafIndex : null,
              status: 'active',
              joinedEpoch: nextEpoch,
            },
            { transaction }
          );
        }
      }
      for (const identity of removed) {
        const member = await models.MlsGroupMember.findOne({
          where: { groupId: group.id, identity, status: 'active' },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!member) throw invalid('identity is not an active member', 'NOT_GROUP_MEMBER', 409);
        await member.update(
          { status: 'removed', removedEpoch: nextEpoch, removedAt: now },
          { transaction }
        );
      }
      await group.update({ epoch: nextEpoch }, { transaction });
    }

    const message = await models.MlsMessage.create(
      {
        mlsGroupId: group.mlsGroupId,
        chatId: group.chatId,
        epoch: cleanEpoch,
        senderUserId: user.id,
        senderDeviceId: cleanDeviceId,
        messageType,
        ciphertext: body,
        expiresAt: mlsExpiry(now),
      },
      { transaction }
    );

    const members = await models.MlsGroupMember.findAll({
      where: { groupId: group.id, status: 'active' },
      transaction,
    });
    const recipients = members.filter(
      (m) => !(m.userId === user.id && m.deviceId === cleanDeviceId)
    );
    if (recipients.length === 0) {
      await models.MlsMessageReceipt.destroy({ where: { messageId: message.id }, transaction, force: true });
      await models.MlsMessage.destroy({ where: { id: message.id }, transaction, force: true });
      return {
        message: null,
        purged: true,
        recipients: 0,
        epoch: nextEpoch,
        chatId: group.chatId,
      };
    }
    await models.MlsMessageReceipt.bulkCreate(
      recipients.map((m) => ({
        messageId: message.id,
        userId: m.userId,
        deviceId: m.deviceId,
        storedAt: null,
      })),
      { transaction }
    );
    return {
      message: {
        id: message.id,
        mlsGroupId: message.mlsGroupId,
        epoch: Number(message.epoch),
        messageType: message.messageType,
        senderDeviceId: message.senderDeviceId,
        expiresAt: message.expiresAt,
        createdAt: message.createdAt,
      },
      purged: false,
      recipients: recipients.length,
      epoch: nextEpoch,
      chatId: group.chatId,
    };
  });

  if (result.message) {
    emitGroupEvent(io, result.chatId, {
      messageId: result.message.id,
      mlsGroupId: result.message.mlsGroupId,
      epoch: result.message.epoch,
      messageType: result.message.messageType,
      senderDeviceId: result.message.senderDeviceId,
      createdAt: result.message.createdAt,
    });
  }
  return result;
}

async function listMessages({ user, deviceId, mlsGroupId, sinceEpoch, limit }) {
  if (!user || !user.id) throw invalid('user is required', 'UNAUTHORIZED', 401);
  const cleanGroupId = requireBase64(String(mlsGroupId || ''), 'mlsGroupId', 128);
  const cleanDeviceId = requireBase64(String(deviceId || ''), 'deviceId', 128);
  const group = await models.MlsGroup.findOne({ where: { mlsGroupId: cleanGroupId } });
  if (!group) throw invalid('group not found', 'GROUP_NOT_FOUND', 404);
  const membership = await models.MlsGroupMember.findOne({
    where: { groupId: group.id, userId: user.id, deviceId: cleanDeviceId, status: 'active' },
  });
  if (!membership) throw invalid('device is not an active group member', 'NOT_GROUP_MEMBER', 403);
  const joinedEpoch = Number(membership.joinedEpoch) || 0;

  let max = 200;
  if (limit !== undefined && limit !== null && limit !== '') {
    const parsed = Number(limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
      throw invalid('limit must be an integer between 1 and 500');
    }
    max = parsed;
  }
  const pendingReceipts = await models.MlsMessageReceipt.findAll({
    where: { userId: user.id, deviceId: cleanDeviceId, storedAt: null },
    attributes: ['messageId'],
  });
  const pendingIds = pendingReceipts.map((r) => r.messageId);
  if (pendingIds.length === 0) {
    return {
      group: {
        mlsGroupId: group.mlsGroupId,
        chatId: group.chatId,
        epoch: Number(group.epoch),
        ciphersuite: group.ciphersuite,
      },
      messages: [],
    };
  }
  const epochFilter = {
    [Op.or]: [
      { epoch: { [Op.gte]: joinedEpoch } },
      { messageType: 'commit', epoch: joinedEpoch - 1 },
    ],
  };
  const where = {
    id: { [Op.in]: pendingIds },
    mlsGroupId: cleanGroupId,
    expiresAt: { [Op.gt]: new Date() },
    [Op.and]: [epochFilter],
  };
  if (sinceEpoch !== undefined && sinceEpoch !== null && sinceEpoch !== '') {
    const parsed = Number(sinceEpoch);
    if (!Number.isInteger(parsed) || parsed < 0) throw invalid('sinceEpoch must be a non-negative integer');
    where[Op.and].push({ epoch: { [Op.gte]: parsed } });
  }
  const rows = await models.MlsMessage.findAll({
    where,
    order: [
      ['epoch', 'ASC'],
      ['createdAt', 'ASC'],
      ['id', 'ASC'],
    ],
    limit: max,
  });
  return {
    group: {
      mlsGroupId: group.mlsGroupId,
      chatId: group.chatId,
      epoch: Number(group.epoch),
      ciphersuite: group.ciphersuite,
    },
    messages: rows.map((row) => ({
      id: row.id,
      epoch: Number(row.epoch),
      messageType: row.messageType,
      ciphertext: row.ciphertext,
      senderDeviceId: row.senderDeviceId,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    })),
  };
}

async function ackMessage({ user, deviceId, messageId }) {
  if (!user || !user.id) throw invalid('user is required', 'UNAUTHORIZED', 401);
  const cleanDeviceId = requireBase64(String(deviceId || ''), 'deviceId', 128);
  if (typeof messageId !== 'string' || messageId.length === 0 || messageId.length > 64) {
    throw invalid('messageId is required');
  }
  const now = new Date();
  return models.sequelize.transaction(async (transaction) => {
    const message = await models.MlsMessage.findByPk(messageId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!message) {
      // Already purged (all devices acked or TTL passed): idempotent.
      return { acked: false, purged: true, remaining: 0, missing: true };
    }
    const receipt = await models.MlsMessageReceipt.findOne({
      where: { messageId, userId: user.id, deviceId: cleanDeviceId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!receipt) {
      throw invalid('this device is not a recipient of the message', 'RECEIPT_MISMATCH', 409);
    }
    if (!receipt.storedAt) {
      await receipt.update({ storedAt: now }, { transaction });
    }
    const remaining = await models.MlsMessageReceipt.count({
      where: { messageId, storedAt: null },
      transaction,
    });
    if (remaining === 0) {
      await models.MlsMessageReceipt.destroy({ where: { messageId }, transaction, force: true });
      await models.MlsMessage.destroy({ where: { id: messageId }, transaction, force: true });
      return { acked: true, purged: true, remaining: 0 };
    }
    return { acked: true, purged: false, remaining };
  });
}

/**
 * Active KeyPackage metadata (never the key material itself) for every
 * participant of a chat the caller can access. Clients use this to add all
 * active devices of each participant, so a group reaches every device and
 * not just one arbitrary KeyPackage picked by claimKeyPackage.
 */
async function listKeyPackagesForChat({ user, chatId }) {
  if (!user || !user.id) throw invalid('user is required', 'UNAUTHORIZED', 401);
  if (!chatId || typeof chatId !== 'string') throw invalid('chatId is required');

  const chat = await models.Chat.findByPk(chatId);
  if (!chat) throw invalid('chat not found', 'CHAT_NOT_FOUND', 404);

  const caller = await enrichUser(user);
  const allowed = await canAccessChat(caller, chat);
  if (!allowed) throw invalid('access denied', 'FORBIDDEN', 403);

  const userIds = new Set();
  const participants = await models.ChatParticipant.findAll({
    where: { chatId: chat.id, isActive: true },
    attributes: ['userId'],
  });
  participants.forEach((p) => userIds.add(String(p.userId)));
  if (chat.doctorId) {
    const doctor = await models.Doctor.findByPk(chat.doctorId, { attributes: ['userId'] });
    if (doctor && doctor.userId) userIds.add(String(doctor.userId));
  }
  if (chat.patientId) {
    const patient = await models.Patient.findByPk(chat.patientId, { attributes: ['userId'] });
    if (patient && patient.userId) userIds.add(String(patient.userId));
  }
  userIds.add(String(user.id));

  if (userIds.size === 0) return { keyPackages: [] };
  const now = new Date();
  const rows = await models.MlsKeyPackage.findAll({
    where: {
      userId: { [Op.in]: Array.from(userIds) },
      consumedAt: null,
      expiresAt: { [Op.gt]: now },
    },
    attributes: ['id', 'userId', 'deviceId', 'ciphersuite', 'keyPackageRef', 'expiresAt'],
    order: [['createdAt', 'ASC']],
  });
  return {
    keyPackages: rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      deviceId: row.deviceId,
      ciphersuite: row.ciphersuite,
      keyPackageRef: row.keyPackageRef,
      expiresAt: row.expiresAt,
    })),
  };
}

async function purgeExpired({ now = new Date(), limit = 500 } = {}) {
  const expiredMessages = await models.MlsMessage.findAll({
    where: { expiresAt: { [Op.lte]: now } },
    attributes: ['id'],
    limit,
  });
  const messageIds = expiredMessages.map((m) => m.id);
  if (messageIds.length > 0) {
    await models.MlsMessageReceipt.destroy({ where: { messageId: messageIds }, force: true });
    await models.MlsMessage.destroy({ where: { id: messageIds }, force: true });
  }
  const expiredPackages = await models.MlsKeyPackage.findAll({
    where: { expiresAt: { [Op.lte]: now } },
    attributes: ['id'],
    limit,
  });
  const packageIds = expiredPackages.map((p) => p.id);
  if (packageIds.length > 0) {
    await models.MlsKeyPackage.destroy({ where: { id: packageIds }, force: true });
  }
  return { messages: messageIds.length, keyPackages: packageIds.length };
}

module.exports = {
  MLS_TTL_MS,
  KEY_PACKAGE_TTL_MS,
  ALLOWED_CIPHERSUITES,
  mlsExpiry,
  keyPackageExpiry,
  usersShareChat,
  publishKeyPackage,
  listKeyPackagesForChat,
  claimKeyPackage,
  createGroup,
  getGroup,
  postMessage,
  listMessages,
  ackMessage,
  purgeExpired,
};

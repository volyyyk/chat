/**
 * Chat Controller
 * Handles chat-related operations
 */

const models = require('../models');
const crypto = require('crypto');
const { AppError } = require('../middleware/errorHandler');
const CryptoService = require('../services/cryptoService');
const PaymentService = require('../services/paymentService');
const relayService = require('../services/relayService');
const messageStatusService = require('../services/messageStatusService');
const guestAccess = require('../services/guestAccessService');
const { assertAllowed } = require('../regional/policyEngine');
const { canAccessChat } = require('../utils/chatAccess');
const { buildFrontendUrl } = require('../utils/frontendUrl');
const { validateE2EEnvelope, isE2ERequired, isUserContentType } = require('../utils/e2eEnvelope');
const {
  evaluateEnvelopeSignature,
  areEnvelopeSignaturesRequired,
} = require('../utils/envelopeSignature');
const { parseMessageWindow, applyMessageWindow, encodeCursor } = require('../utils/messageCursor');
const {
  evaluateEnvelopeV3,
  filterE2eMetadataForDevices,
} = require('../utils/envelopeV3');

async function activeDeviceKeysOf(userIds) {
  return models.UserKey.findAll({
    where: { userId: userIds, isActive: true },
    attributes: ['userId', 'keyId', 'publicKey', 'algorithm', 'signingPublicKey', 'pqPublicKey'],
  });
}

async function activeDeviceKeyIds(userId) {
  const keys = await models.UserKey.findAll({
    where: { userId: String(userId), isActive: true },
    attributes: ['keyId'],
  });
  return new Set(keys.map((key) => String(key.keyId)));
}

/**
 * Verify a v3 device bundle before it is stored: every envelope must be signed
 * by the sending device, bound to this chat and sender, addressed to an active
 * device of a participant, and the bundle must cover every other active device
 * (a silently skipped device is a downgrade, not a success).
 */
async function verifyDeviceEnvelopeBundle(bundle, { chatId, senderUserId, participantIds }) {
  const deviceKeys = await activeDeviceKeysOf(participantIds);
  const byKeyId = new Map(deviceKeys.map((key) => [String(key.keyId), key]));
  const senderKeyId = String(bundle.envelopes[0].from);
  const senderDevice = byKeyId.get(senderKeyId) || null;
  for (const entry of bundle.envelopes) {
    const recipientDevice = byKeyId.get(String(entry.to));
    if (!recipientDevice) {
      return {
        ok: false,
        code: 'E2E_UNKNOWN_DEVICE',
        message: 'envelope.to ' + entry.to + ' is not an active device in this chat',
      };
    }
    const decision = evaluateEnvelopeV3(entry, senderDevice, {
      chatId,
      senderUserId,
      requireSignature: true,
      recipientDevice,
    });
    if (!decision.ok) return decision;
  }
  const covered = new Set(bundle.envelopes.map((entry) => String(entry.to)));
  const missing = deviceKeys
    .map((key) => String(key.keyId))
    .filter((keyId) => keyId !== senderKeyId && !covered.has(keyId));
  if (missing.length) {
    return {
      ok: false,
      code: 'E2E_DEVICE_UNCOVERED',
      message: 'envelope bundle is missing active device(s): ' + missing.join(', '),
    };
  }
  return { ok: true };
}

const CHAT_INCLUDE = [
  { model: models.Doctor, as: 'doctor', include: [{ model: models.User, as: 'user' }] },
  { model: models.Patient, as: 'patient', include: [{ model: models.User, as: 'user' }] },
  { model: models.Clinic, as: 'clinic' },
];

class ChatController {
  /**
   * Create new chat
   */
  static async create(req, res, next) {
    try {
      const { doctorId, patientId, clinicId, type, priority, title, settings, fileRetentionDays, createdBy } = req.body;
      const requestedRetention = fileRetentionDays || 3;
      const retentionDecision = assertAllowed(req.user.jurisdiction, 'file_retention', requestedRetention);

      // Validate participants
      const doctor = await models.Doctor.findByPk(doctorId, {
        include: [{ model: models.User, as: 'user' }],
      });
      if (!doctor) {
        throw new AppError('Doctor not found', 404, 'NOT_FOUND');
      }

      const patient = await models.Patient.findByPk(patientId, {
        include: [{ model: models.User, as: 'user' }],
      });
      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      // Создавать чат может только сам участник (или администратор клиники/
      // системы): иначе пациент создаёт переписку от имени чужого врача.
      const isAdmin = req.user.role === 'system_admin' || req.user.role === 'clinic_admin';
      if (!isAdmin) {
        if (req.user.role === 'patient' && req.user.patientId !== patientId) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        if (req.user.role === 'doctor' && req.user.doctorId !== doctorId) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        if (req.user.role !== 'patient' && req.user.role !== 'doctor') {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
      }

      // Check if chat already exists between this doctor and patient
      const existingChat = await models.Chat.findOne({
        where: { doctorId, patientId },
      });
      if (existingChat) {
        throw new AppError('Chat already exists between this doctor and patient', 409, 'DUPLICATE_ERROR');
      }

      // Generate unique chat ID
      const chatId = `CHAT_${Date.now()}_${Math.random().toString(36).substr(2, 9).toUpperCase()}`;

      // Generate encryption key for this chat
      const keyPair = CryptoService.generateX25519KeyPair();

      // Create chat
      const chat = await models.Chat.create({
        chatId,
        doctorId,
        patientId,
        clinicId: clinicId || doctor.clinicId,
        type: type || 'individual',
        priority: priority || 'normal',
        title: title || `${doctor.user?.fullName || 'Doctor'} - ${patient.user?.fullName || 'Patient'}`,
        settings: settings || {},
        fileRetentionDays: retentionDecision.value ?? requestedRetention,
        createdBy: createdBy || (req.user.role === 'doctor' ? 'doctor' : 'patient'),
        encryptionKey: keyPair.publicKey, // Store public key for reference
        isEncrypted: true,
      });

      // Create chat participants
      await models.ChatParticipant.bulkCreate([
        { chatId: chat.id, userId: doctor.userId, role: 'doctor' },
        { chatId: chat.id, userId: patient.userId, role: 'patient' },
      ]);

      // Update patient's chatCreatedAt
      await patient.update({ chatCreatedAt: new Date() });

      // Load full chat data
      const fullChat = await models.Chat.findByPk(chat.id, { include: CHAT_INCLUDE });

      res.status(201).json(fullChat);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Create an MLS group chat. The server stores no group secrets: it binds the
   * chat to a deterministic mlsGroupId and relays OpenMLS commits/messages via
   * /api/mls. Every participant must already share a chat with the creator
   * (or be the creator), so a user cannot add arbitrary accounts to a group.
   */
  static async createGroup(req, res, next) {
    try {
      if (!req.user || !req.user.id) {
        throw new AppError('Unauthorized', 401, 'UNAUTHORIZED');
      }
      if (req.user.role === 'guest' || req.user.isGuest) {
        throw new AppError('Guests cannot create MLS group chats', 403, 'GUEST_FORBIDDEN');
      }
      const requestedRetention = req.body.fileRetentionDays || 3;
      const retentionDecision = assertAllowed(req.user.jurisdiction, 'file_retention', requestedRetention);
      const rawIds = Array.isArray(req.body.participantUserIds) ? req.body.participantUserIds : [];
      const others = Array.from(
        new Set(rawIds.map((id) => String(id)).filter((id) => id && id !== String(req.user.id)))
      );
      if (others.length === 0) {
        throw new AppError('participantUserIds must include at least one other user', 400, 'VALIDATION_ERROR');
      }
      if (others.length + 1 > 50) {
        throw new AppError('Group chat cannot have more than 50 participants', 400, 'VALIDATION_ERROR');
      }

      const mlsRelayService = require('../services/mlsRelayService');
      const creatorShape = {
        id: req.user.id,
        role: req.user.role,
        doctorId: req.user.doctorId,
        patientId: req.user.patientId,
      };
      const memberRoles = [];
      for (const targetId of others) {
        const target = await models.User.findByPk(targetId, {
          attributes: ['id', 'role', 'clinicId', 'isGuest'],
        });
        if (!target) {
          throw new AppError('Participant not found', 404, 'NOT_FOUND');
        }
        if (target.role === 'guest' || target.isGuest) {
          throw new AppError('Guests cannot join MLS group chats', 403, 'GUEST_FORBIDDEN');
        }
        const shared = await mlsRelayService.usersShareChat(creatorShape, String(target.id));
        if (!shared) {
          throw new AppError(
            'Participant must share an existing chat with the group creator',
            403,
            'AUTHORIZATION_ERROR'
          );
        }
        memberRoles.push({
          userId: target.id,
          role:
            target.role === 'doctor'
              ? 'doctor'
              : target.role === 'clinic_admin' || target.role === 'system_admin'
                ? 'clinic'
                : 'patient',
        });
      }

      const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
      const publicChatId = `GROUP_${Date.now()}_${suffix}`;
      const mlsGroupId = Buffer.from(`loomed-mls-chat:${publicChatId}`, 'utf8').toString('base64');
      const createdBy =
        req.user.role === 'doctor'
          ? 'doctor'
          : req.user.role === 'clinic_admin'
            ? 'clinic'
            : req.user.role === 'system_admin'
              ? 'system'
              : 'patient';
      const creatorParticipantRole =
        req.user.role === 'doctor'
          ? 'doctor'
          : req.user.role === 'clinic_admin' || req.user.role === 'system_admin'
            ? 'clinic'
            : 'patient';
      const title = String(req.body.title || '').trim() || 'Групповой чат';

      const chat = await models.sequelize.transaction(async (transaction) => {
        const created = await models.Chat.create(
          {
            chatId: publicChatId,
            type: 'group',
            title,
            clinicId: req.user.clinicId || null,
            priority: req.body.priority || 'normal',
            status: 'active',
            settings: {},
            fileRetentionDays: retentionDecision.value ?? requestedRetention,
            createdBy,
            isEncrypted: true,
            metadata: { mls: true, mlsGroupId },
            lastMessageAt: new Date(),
          },
          { transaction }
        );
        await models.ChatParticipant.bulkCreate(
          [
            { chatId: created.id, userId: req.user.id, role: creatorParticipantRole },
            ...memberRoles.map((m) => ({ chatId: created.id, userId: m.userId, role: m.role })),
          ],
          { transaction }
        );
        return created;
      });

      const fullChat = await models.Chat.findByPk(chat.id, { include: CHAT_INCLUDE });
      res.status(201).json(fullChat);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get chat by ID
   */
  static async getById(req, res, next) {
    try {
      const { id } = req.params;

      const chat = await models.Chat.findByPk(id, { include: CHAT_INCLUDE });

      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      if (chat.status === 'deleted') {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      res.json(chat);
    } catch (error) {
      next(error);
    }
  }

  /**
   * List chats
   */
  static async list(req, res, next) {
    try {
      const { page = 1, limit = 20, doctorId, patientId, clinicId, type, status, priority, search } = req.query;
      const offset = (page - 1) * limit;

      const where = {};

      if (doctorId) where.doctorId = doctorId;
      if (patientId) where.patientId = patientId;
      if (clinicId) where.clinicId = clinicId;
      if (type) where.type = type;
      if (status) where.status = status;
      if (priority) where.priority = priority;
      if (search) {
        where.title = { [models.Sequelize.Op.iLike]: `%${search}%` };
      }

      // For non-admin users, only show chats they belong to: their doctor or
      // patient chats plus any chat (such as an MLS group) where they are a
      // ChatParticipant. A doctor/patient can be a member of a group without
      // being its doctorId/patientId.
      const { Op } = models.Sequelize;
      if (req.user.role !== 'system_admin' && req.user.role !== 'clinic_admin') {
        const access = [];
        if (req.user.doctorId) access.push({ doctorId: req.user.doctorId });
        if (req.user.patientId) access.push({ patientId: req.user.patientId });
        const participantChats = await models.ChatParticipant.findAll({
          where: { userId: req.user.id, isActive: true },
          attributes: ['chatId'],
        });
        const chatIds = participantChats.map((p) => p.chatId);
        if (chatIds.length) access.push({ id: chatIds });
        if (access.length === 0) {
          where.id = [];
        } else {
          where[Op.and] = [...(where[Op.and] || []), { [Op.or]: access }];
        }
      }

      // For clinic admins, only show chats from their clinic
      // (prefer the clinic linked to the user account, fall back to adminId)
      if (req.user.role === 'clinic_admin') {
        let clinicId = req.user.clinicId;
        if (!clinicId) {
          const clinic = await models.Clinic.findOne({ where: { adminId: req.user.id } });
          clinicId = clinic ? clinic.id : null;
        }
        if (clinicId) where.clinicId = clinicId;
      }

      const chats = await models.Chat.findAndCountAll({
        where,
        include: CHAT_INCLUDE,
        order: [['lastMessageAt', 'DESC NULLS LAST'], ['createdAt', 'DESC']],
        offset,
        limit,
      });

      // Превью последнего сообщения: отдаём конверт, а не текст. Клиент
      // расшифровывает его своим ключом, поэтому сервер по-прежнему не видит
      // открытый текст E2E-сообщений.
      const lastIds = chats.rows.map((chat) => chat.lastMessageId).filter(Boolean);
      if (lastIds.length) {
        const lastMessages = await models.Message.findAll({
          where: { id: lastIds },
          attributes: ['id', 'senderId', 'type', 'isEncrypted', 'content', 'metadata'],
        });
        const byId = new Map(lastMessages.map((m) => [String(m.id), m]));
        const previewDeviceIds = lastMessages.some(
          (m) => m.metadata && m.metadata.e2e && m.metadata.e2e.v === 3
        )
          ? await activeDeviceKeyIds(String(req.user.id))
          : null;
        chats.rows.forEach((chat) => {
          const msg = byId.get(String(chat.lastMessageId));
          if (!msg) return;
          chat.setDataValue('lastMessage', {
            id: msg.id,
            senderId: msg.senderId,
            type: msg.type,
            isEncrypted: Boolean(msg.isEncrypted),
            content: msg.isEncrypted ? '' : msg.content || '',
            metadata: previewDeviceIds
              ? filterE2eMetadataForDevices(msg.metadata, previewDeviceIds)
              : msg.metadata || null,
          });
        });
      }

      res.json({
        data: chats.rows,
        pagination: {
          page,
          limit,
          total: chats.count,
          totalPages: Math.ceil(chats.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update chat
   */
  static async update(req, res, next) {
    try {
      const { id } = req.params;
      const data = req.body;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const isAdmin = req.user.role === 'system_admin' || req.user.role === 'clinic_admin';
      const allowedFields = isAdmin
        ? ['title', 'status', 'priority', 'settings']
        : ['title', 'settings'];
      const patch = {};
      for (const field of allowedFields) {
        if (Object.prototype.hasOwnProperty.call(data, field)) {
          patch[field] = data[field];
        }
      }
      if (patch.title !== undefined) {
        if (typeof patch.title !== 'string' || patch.title.length > 255) {
          throw new AppError('Invalid chat title', 400, 'VALIDATION_ERROR');
        }
      }
      if (patch.settings !== undefined) {
        if (patch.settings === null || typeof patch.settings !== 'object' || Array.isArray(patch.settings)) {
          throw new AppError('Invalid chat settings', 400, 'VALIDATION_ERROR');
        }
        patch.settings = { ...(chat.settings || {}), ...patch.settings };
      }
      if (patch.status !== undefined && !['active', 'archived', 'closed', 'blocked'].includes(patch.status)) {
        throw new AppError('Invalid chat status', 400, 'VALIDATION_ERROR');
      }
      if (patch.priority !== undefined && !['low', 'normal', 'high', 'urgent'].includes(patch.priority)) {
        throw new AppError('Invalid chat priority', 400, 'VALIDATION_ERROR');
      }

      await chat.update(patch);

      const fullChat = await models.Chat.findByPk(chat.id, { include: CHAT_INCLUDE });
      res.json(fullChat);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete chat
   */
  static async delete(req, res, next) {
    try {
      const { id } = req.params;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Soft delete
      await chat.update({ status: 'deleted' });

      res.json({ message: 'Chat deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get chat messages
   */
  static async getMessages(req, res, next) {
    try {
      const { id } = req.params;
      // Длинные чаты: keyset-пагинация (cursor = createdAt+id, base64url) для
      // обратной прокрутки и совместимые page/limit для клиентов, которым
      // нужен total. В keyset-режиме offset и COUNT(*) по чату не считаются.
      // limit капится 1..100 (защита от ?limit=100000), page — от 1.
      const { type } = req.query;
      const window = parseMessageWindow(req.query);
      const Op = models.Sequelize.Op;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      if (chat.status === 'deleted') {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const where = { chatId: id };
      if (type) where.type = type;
      // Битый курсор игнорируется, а не роняет запрос 500.
      applyMessageWindow(where, window, Op);

      const query = {
        where,
        include: [
          { model: models.User, as: 'sender', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
          { model: models.User, as: 'receiver', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
          { model: models.File, as: 'files' },
        ],
        // id в сортировке — тай-брейк для сообщений с одинаковым createdAt.
        order: [['createdAt', 'DESC'], ['id', 'DESC']],
        limit: window.keyset ? window.limit + 1 : window.limit,
      };
      if (!window.keyset) query.offset = window.offset;

      const messages = window.keyset
        ? { rows: await models.Message.findAll(query), count: null }
        : await models.Message.findAndCountAll(query);

      let rows = messages.rows;
      let hasMore;
      if (window.keyset) {
        hasMore = rows.length > window.limit;
        if (hasMore) rows = rows.slice(0, window.limit);
      } else {
        hasMore = messages.count > window.offset + rows.length;
      }
      const ordered = rows.slice().reverse(); // Return in chronological order
      const nextCursor = encodeCursor(ordered[0]);

      const pagination = { limit: window.limit, hasMore, nextCursor };
      if (!window.keyset) {
        pagination.page = window.page;
        pagination.total = messages.count;
        pagination.totalPages = Math.ceil(messages.count / window.limit);
      }

      // v3 device envelopes: a user receives only envelopes addressed to their
      // own devices; ciphertext for other devices never leaves the relay.
      if (ordered.some((row) => row.metadata && row.metadata.e2e && row.metadata.e2e.v === 3)) {
        const deviceIds = await activeDeviceKeyIds(String(req.user.id));
        ordered.forEach((row) => {
          if (row.metadata && row.metadata.e2e && row.metadata.e2e.v === 3) {
            const filtered = filterE2eMetadataForDevices(row.metadata, deviceIds);
            if (typeof row.setDataValue === 'function') row.setDataValue('metadata', filtered);
            else row.metadata = filtered;
          }
        });
      }

      res.json({ data: ordered, pagination });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Send message to chat.
   * Payment flow:
   *  1) If body.paymentTransactionId is passed: it must be a completed message_payment
   *     transaction of this user that has not been used by any message yet.
   *     The message is marked paid without charging again (no double charge).
   *  2) Otherwise the free/paid status is resolved via PaymentService.
   *     Paid messages are charged atomically from the test balance; if the
   *     balance is insufficient, a 402 PAYMENT_REQUIRED error is returned.
   *
   * E2E flow:
   *  If body.envelope is passed, the message content is END-TO-END ENCRYPTED
   *  by the sender's device: 'envelope' carries per-recipient ciphertexts
   *  (see validateE2EEnvelope) and 'content' must be empty. The server stores
   *  the envelope in metadata.e2e and keeps NO plaintext of the message.
   */
  static async sendMessage(req, res, next) {
    try {
      const { id } = req.params;
      const {
        content, type, priority, attachments, replyToId,
        clientType, clientVersion, paymentTransactionId,
        envelope,
      } = req.body;
      const userId = req.user.id;

      const chat = await models.Chat.findByPk(id, { include: CHAT_INCLUDE });

      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      // Check access
      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // E2E: the server must never receive plaintext for envelope messages
      const isE2E = envelope !== undefined && envelope !== null;
      // v3 carries one envelope per recipient DEVICE instead of per-user boxes.
      const isDeviceBundle = isE2E && envelope.v === 3;
      // Determine receiver
      const doctorUserId = chat.doctor && chat.doctor.userId;
      const patientUserId = chat.patient && chat.patient.userId;
      const receiverId = userId === doctorUserId ? patientUserId : doctorUserId;
      // 'system' messages are generated by the server only: a client that
      // posts type=system must never succeed (it would otherwise bypass the
      // E2E gate below, which intentionally exempts the server-only type).
      if (req.body.type === 'system') {
        throw new AppError(
          'VALIDATION_ERROR: system messages are created by the server',
          400,
          'VALIDATION_ERROR'
        );
      }
      // Fail closed by default outside tests. A plaintext exception must be
      // explicitly configured for deployments that still support legacy guests.
      // The gate covers EVERY client-supplied user-content type (not just the
      // legacy five): payment, prescription, appointment and reminder carry
      // personal/medical payload and must never reach the server in the clear.
      if (!isE2E && isE2ERequired() && isUserContentType(req.body.type)) {
        throw new AppError(
          'E2E_REQUIRED: message must be sent as an encrypted envelope',
          400,
          'E2E_REQUIRED'
        );
      }
      if (isE2E) {
        const envelopeError = validateE2EEnvelope(envelope);
        if (envelopeError) {
          throw new AppError(envelopeError, 400, 'VALIDATION_ERROR');
        }
        // Sender authentication: a v2 envelope must carry an Ed25519 signature
        // that verifies against the sender device's registered signing key, and
        // a device that has such a key can never fall back to unsigned v1
        // (no silent downgrade).
        if (!isDeviceBundle && envelope.from) {
          const senderDeviceKey = await models.UserKey.findOne({
            where: { userId, keyId: envelope.from, isActive: true },
            attributes: ['userId', 'keyId', 'publicKey', 'algorithm', 'signingPublicKey', 'pqPublicKey'],
          });
          const signatureDecision = evaluateEnvelopeSignature(envelope, senderDeviceKey, {
            signaturesRequired: areEnvelopeSignaturesRequired(),
          });
          if (!signatureDecision.ok) {
            throw new AppError(signatureDecision.message, 400, signatureDecision.code);
          }
        } else if (!isDeviceBundle) {
          // v1-конверт без from не называет устройство-отправителя. Подписанный
          // v3 возможен, только когда КАЖДОЕ активное устройство чата умеет
          // подписывать; тогда неподписанный v1 — даунгрейд (no silent
          // downgrade) и отклоняется. Если хоть одно устройство без ключа
          // подписи (старый клиент), v1 — честный fallback, как и в веб-клиенте.
          const chatDevices = (
            await activeDeviceKeysOf([doctorUserId, patientUserId].filter(Boolean).map(String))
          ).filter(
            (device) => (device.algorithm || 'x25519-box') === 'x25519-box' && device.publicKey
          );
          const v3Possible =
            chatDevices.length > 0 && chatDevices.every((device) => Boolean(device.signingPublicKey));
          if (v3Possible) {
            const signatureDecision = evaluateEnvelopeSignature(
              envelope,
              { signingPublicKey: chatDevices[0].signingPublicKey },
              { signaturesRequired: areEnvelopeSignaturesRequired() }
            );
            if (!signatureDecision.ok) {
              throw new AppError(signatureDecision.message, 400, signatureDecision.code);
            }
          }
        }
        if (isDeviceBundle) {
          const bundleDecision = await verifyDeviceEnvelopeBundle(envelope, {
            chatId: String(id),
            senderUserId: String(userId),
            participantIds: [doctorUserId, patientUserId].filter(Boolean).map(String),
          });
          if (!bundleDecision.ok) {
            throw new AppError(bundleDecision.message, 400, bundleDecision.code);
          }
        }
        if (content && String(content).trim() !== '') {
          throw new AppError(
            'content must be empty for E2E messages (send ciphertext in envelope.boxes)',
            400,
            'VALIDATION_ERROR'
          );
        }
        if (!isDeviceBundle && !envelope.boxes[userId]) {
          throw new AppError(
            'E2E envelope must include a box for the sender (own devices/history)',
            400,
            'E2E_ENVELOPE_INCOMPLETE'
          );
        }
      }

      if (isE2E && !isDeviceBundle) {
        const participantIds = [doctorUserId, patientUserId].filter(Boolean).map(String);
        const missingBoxes = participantIds.filter((participantId) => !envelope.boxes[participantId]);
        if (missingBoxes.length) {
          throw new AppError(
            'E2E envelope must contain ciphertext for every chat participant',
            400,
            'E2E_ENVELOPE_INCOMPLETE'
          );
        }
      }

      let isPaid = false;
      let isFree = true;
      let freeMessageReason = null;
      let usedTransaction = null;

      if (paymentTransactionId) {
        // Pre-paid message (payment was already processed via /api/payments/process)
        const transaction = await models.Transaction.findOne({
          where: {
            id: paymentTransactionId,
            userId,
            status: 'completed',
            type: 'message_payment',
          },
        });

        if (!transaction) {
          throw new AppError('Payment transaction not found', 404, 'TRANSACTION_NOT_FOUND');
        }

        const alreadyUsed = await models.Message.count({
          where: { paymentTransactionId },
        });
        if (alreadyUsed > 0) {
          throw new AppError('Payment transaction has already been used', 409, 'TRANSACTION_ALREADY_USED');
        }

        usedTransaction = transaction;
        isPaid = true;
        isFree = false;
      } else {
        const resolution = await PaymentService.resolveMessageFree(userId, chat);
        isFree = resolution.isFree;
        freeMessageReason = resolution.reason;

        if (!isFree) {
          const charge = await PaymentService.chargeMessagePayment(userId, chat, {
            description: `Message payment in chat ${chat.chatId}`,
          });

          if (!charge.success) {
            throw new AppError(
              'Insufficient balance. Please deposit funds to send paid messages.',
              402,
              'PAYMENT_REQUIRED'
            );
          }

          usedTransaction = charge.transaction;
          isPaid = true;
        }
      }

      // Create message. For E2E messages content stays empty on the server:
      // the plaintext exists only on sender and recipient devices.
      // Idempotency: a client that retries after a network error sends the
      // same clientMessageId; the unique index (chat, sender, client_message_id)
      // makes the second insert fail atomically and we return the original.
      let clientMessageId = req.body.clientMessageId;
      if (clientMessageId !== undefined && clientMessageId !== null && clientMessageId !== '') {
        if (typeof clientMessageId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientMessageId)) {
          throw new AppError('clientMessageId must be a UUID', 400, 'VALIDATION_ERROR');
        }
      } else {
        clientMessageId = null;
      }

      let message;
      try {
        message = await models.Message.create({
          chatId: id,
          senderId: userId,
          receiverId,
          clientMessageId,
          content: isE2E ? '' : (content || ''),
        type: type || 'text',
        priority: priority || 'normal',
        attachments: attachments || [],
        replyToId,
        status: 'sent',
        isEncrypted: isE2E,
        metadata: isE2E ? { e2e: envelope } : {},
        isPaid,
        isFree,
        freeMessageReason,
        paymentTransactionId: usedTransaction ? usedTransaction.id : null,
        paymentAmount: isPaid ? Number(usedTransaction ? usedTransaction.amount : 0) : 0,
        // Native clients send 'android'/'ios'; the DB enum has mobile/web/desktop.
        clientType: ['android', 'ios'].includes(clientType)
          ? 'mobile'
          : (['mobile', 'web', 'desktop'].includes(clientType) ? clientType : null),
        clientVersion,
        // Ephemeral relay: the payload may live on the server only until every
        // addressed device acknowledges it, and never longer than 72 hours.
        expiresAt: relayService.relayExpiryFor(req.user.jurisdiction),
        });
      } catch (err) {
        // Duplicate clientMessageId: another retry already created the row.
        // Return the original message instead of surfacing a 500 or creating
        // a duplicate (the unique index made this race-free at the DB level).
        if (
          clientMessageId &&
          (err.name === 'SequelizeUniqueConstraintError' || err.original?.code === '23505')
        ) {
          const existing = await models.Message.findOne({
            where: { chatId: id, senderId: userId, clientMessageId },
          });
          if (existing) {
            const fullExisting = await models.Message.findByPk(existing.id, {
              include: [
                { model: models.User, as: 'sender', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
                { model: models.User, as: 'receiver', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
                { model: models.File, as: 'files' },
              ],
            });
            return res.status(200).json({ ...fullExisting.toJSON(), deduplicated: true });
          }
        }
        throw err;
      }

      // Link transaction to the message (for the charge path)
      if (usedTransaction && !usedTransaction.messageId) {
        await usedTransaction.update({ messageId: message.id }).catch(() => {});
      }

      // Link uploaded attachment files to the message (best-effort) so that
      // the "files" include on the reloaded message populates for both sides.
      if (Array.isArray(attachments) && attachments.length > 0) {
        await models.File.update(
          { messageId: message.id },
          { where: { id: { [models.Sequelize.Op.in]: attachments } } }
        ).catch(() => {});
      }

      // Ephemeral relay: this payload may live on the server only until every
      // addressed device acknowledges it, and never longer than 72 hours.
      const participantUserIds = [doctorUserId, patientUserId].filter(Boolean).map(String);
      await relayService.createDeliveriesForMessage(message, { participantUserIds });
      if (Array.isArray(attachments) && attachments.length > 0) {
        const attachedFiles = await models.File.findAll({
          where: { id: { [models.Sequelize.Op.in]: attachments } },
          attributes: ['id'],
        });
        for (const file of attachedFiles) {
          await relayService.createDeliveriesForFile(file, { participantUserIds });
        }
      }

      // Update chat last message + unread counters in one atomic update.
      // For E2E messages the preview stays empty: no plaintext in the DB.
      const unreadUpdate = userId === doctorUserId
        ? { unreadCountPatient: models.Sequelize.literal('unread_count_patient + 1') }
        : { unreadCountDoctor: models.Sequelize.literal('unread_count_doctor + 1') };

      await chat.update({
        lastMessageId: message.id,
        lastMessageText: isE2E ? '' : (content || ''),
        lastMessageSenderId: userId,
        lastMessageAt: new Date(),
        totalMessages: models.Sequelize.literal('total_messages + 1'),
        firstMessageAt: chat.firstMessageAt || new Date(),
        ...(isPaid
          ? {
              totalPaidMessages: models.Sequelize.literal('total_paid_messages + 1'),
              lastPaidMessageAt: new Date(),
            }
          : { totalFreeMessages: models.Sequelize.literal('total_free_messages + 1') }),
        ...unreadUpdate,
      });

      // Load full message
      const fullMessage = await models.Message.findByPk(message.id, {
        include: [
          { model: models.User, as: 'sender', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
          { model: models.User, as: 'receiver', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
          { model: models.File, as: 'files' },
        ],
      });

      // Real-time delivery via Socket.IO (best-effort)
      try {
        const io = req.app.get('io');
        if (io) {
          const messageJson = fullMessage.toJSON();
          const e2eMeta = messageJson.metadata && messageJson.metadata.e2e;
          if (e2eMeta && e2eMeta.v === 3) {
            // v3: each user's sockets receive only the envelopes for their own
            // devices, so one participant's ciphertext never lands on another's.
            const senderDeviceIds = await activeDeviceKeyIds(String(userId));
            io.to('user:' + userId).emit('newMessage', {
              ...messageJson,
              metadata: filterE2eMetadataForDevices(messageJson.metadata, senderDeviceIds),
            });
            if (receiverId) {
              const receiverDeviceIds = await activeDeviceKeyIds(String(receiverId));
              io.to('user:' + receiverId).emit('newMessage', {
                ...messageJson,
                metadata: filterE2eMetadataForDevices(messageJson.metadata, receiverDeviceIds),
              });
            }
          } else {
            io.to('chat:' + id).emit('newMessage', messageJson);
            if (receiverId) {
              io.to('user:' + receiverId).emit('newMessage', messageJson);
            }
          }
          io.to('chat:' + id).emit('chatUpdated', {
            chatId: id,
            lastMessageText: fullMessage.content,
            lastMessageAt: fullMessage.createdAt,
            senderId: userId,
          });
        }
      } catch {
        // Socket.IO not configured - ignore
      }

      res.status(201).json(fullMessage);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Mark chat messages as read
   */
  static async markAsRead(req, res, next) {
    try {
      const { id } = req.params;
      const { lastReadMessageId } = req.body;
      const userId = req.user.id;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Mark other users' messages as read
      const where = { chatId: id, senderId: { [models.Sequelize.Op.ne]: userId } };
      if (lastReadMessageId) {
        where.id = { [models.Sequelize.Op.lte]: lastReadMessageId };
      }

      await models.Message.update(
        {
          readBy: models.Sequelize.fn('array_append', models.Sequelize.col('read_by'), userId),
          status: 'read',
        },
        { where }
      );

      // Update unread counter for the reading side
      if (req.user.doctorId && req.user.doctorId === chat.doctorId) {
        await chat.update({ unreadCountDoctor: 0 });
      } else if (req.user.patientId && req.user.patientId === chat.patientId) {
        await chat.update({ unreadCountPatient: 0 });
      }

      res.json({ message: 'Messages marked as read successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get chat participants
   */
  static async getParticipants(req, res, next) {
    try {
      const { id } = req.params;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const participants = await models.ChatParticipant.findAll({
        where: { chatId: id },
        include: [{ model: models.User, as: 'user', attributes: ['id', 'firstName', 'lastName', 'avatar', 'role'] }],
      });

      // The key registry treats doctor/patient profile owners as participants
      // even when legacy/demo chats have no ChatParticipant rows. Keep this
      // endpoint consistent or mobile E2E can falsely report a missing key.
      const rows = participants.map((participant) => participant.toJSON());
      const knownUserIds = new Set(rows.map((participant) => String(participant.userId)));
      const profileUserIds = [];

      if (chat.doctorId) {
        const doctor = await models.Doctor.findByPk(chat.doctorId, { attributes: ['userId'] });
        if (doctor && doctor.userId) profileUserIds.push(doctor.userId);
      }
      if (chat.patientId) {
        const patient = await models.Patient.findByPk(chat.patientId, { attributes: ['userId'] });
        if (patient && patient.userId) profileUserIds.push(patient.userId);
      }

      const missingUserIds = [...new Set(profileUserIds.map(String))]
        .filter((userId) => !knownUserIds.has(userId));

      if (missingUserIds.length) {
        const users = await models.User.findAll({
          where: { id: missingUserIds },
          attributes: ['id', 'firstName', 'lastName', 'avatar', 'role'],
        });
        users.forEach((user) => {
          rows.push({ userId: user.id, user: user.toJSON() });
        });
      }

      res.json(rows);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get chat by chatId (for QR code)
   */
  static async getByChatId(req, res, next) {
    try {
      const { chatId } = req.params;

      const chat = await models.Chat.findOne({
        where: { chatId },
        include: CHAT_INCLUDE,
      });

      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      res.json(chat);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Generate QR code data for chat
   */
  static async generateQRCode(req, res, next) {
    try {
      const { id } = req.params;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Generate QR code data
      const qrData = {
        type: 'chat',
        chatId: chat.chatId,
        doctorId: chat.doctorId,
        clinicId: chat.clinicId,
      };

      res.json({
        qrData,
        chatId: chat.chatId,
        deepLink: buildFrontendUrl('/connect', { chatId: chat.chatId }),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * QR-приглашение для пациента без регистрации (гостевой вход).
   * Врач получает одноразовую ссылку-инвайт и QR-картинку (data URL);
   * пациент сканирует её, открывается /connect?token=... (web), там
   * согласие на обработку персональных данных, затем POST /api/guest/join.
   */
  static async createInvite(req, res, next) {
    try {
      const doctorId = req.user.doctorId;
      if (!doctorId) {
        throw new AppError('Doctor profile not found in token', 403, 'AUTHORIZATION_ERROR');
      }

      const doctor = await models.Doctor.findByPk(doctorId, {
        include: [
          { model: models.User, as: 'user' },
          { model: models.Clinic, as: 'clinic' },
        ],
      });
      if (!doctor || !doctor.user || doctor.user.status !== 'active') {
        throw new AppError('Doctor profile not found or inactive', 404, 'NOT_FOUND');
      }

      // Срок жизни: 1..90 дней, по умолчанию 7 (QR в регистратуре должен
      // жить долго; одноразовость обеспечивает привязка инвайта к гостю).
      const days = Math.min(Math.max(parseInt(req.body && req.body.expiresInDays, 10) || 7, 1), 90);

      // Выдача через общий сервис: отзыв предыдущего QR, привязка к клинике
      // и запись в аудит — одинаково для врача, клиники и импорта из МИС.
      const result = await guestAccess.issueInvite({
        doctorId,
        clinicId: doctor.clinicId || null,
        issuedByUserId: req.user.id,
        appointmentId: (req.body && req.body.appointmentId) || null,
        expiresInDays: days,
        source: 'doctor_qr',
        jurisdiction: req.user.jurisdiction,
        req,
      });

      res.status(201).json({
        inviteId: result.invite.id,
        token: result.token,
        inviteUrl: result.inviteUrl,
        qrImage: result.qrImage,
        expiresAt: result.expiresAt.toISOString(),
        doctor: {
          id: doctor.id,
          fullName: doctor.user.fullName,
          clinic: doctor.clinic ? { id: doctor.clinic.id, name: doctor.clinic.name } : null,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Слияние чатов (врач): сообщения и файлы из чата-источника переносятся
   * в текущий (целевой) чат, источник закрывается. Сценарий: пациент
   * несколько раз заходит по QR (каждый вход без регистрации создаёт
   * нового гостя), врач помечает «старый пациент» и сливает историю
   * в один чат. E2E-сообщения источника остаются зашифрованными ключами
   * гостевого устройства: у врача история видна, у второго пациента —
   * честная плашка (см. readme_for_AI.md, секция Guest).
   */
  static async merge(req, res, next) {
    try {
      const { id } = req.params; // целевой чат (основная история)
      const sourceChatId = req.body && req.body.sourceChatId;
      if (!sourceChatId || sourceChatId === id) {
        throw new AppError('sourceChatId is required and must differ from the target chat', 400, 'VALIDATION_ERROR');
      }
      if (!req.user.doctorId) {
        throw new AppError('Doctor profile not found in token', 403, 'AUTHORIZATION_ERROR');
      }

      const target = await models.Chat.findByPk(id);
      const source = await models.Chat.findByPk(sourceChatId);
      if (!target || !source) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }
      if (target.doctorId !== req.user.doctorId || source.doctorId !== req.user.doctorId) {
        throw new AppError('Access denied: both chats must belong to the doctor', 403, 'AUTHORIZATION_ERROR');
      }
      if (source.status === 'closed' || source.status === 'deleted') {
        throw new AppError('Source chat is already closed', 409, 'DUPLICATE_ERROR');
      }

      const unreadDoctor = Math.max(0, Number(source.unreadCountDoctor) || 0);
      const unreadPatient = Math.max(0, Number(source.unreadCountPatient) || 0);
      const totalMessages = Math.max(0, Number(source.totalMessages) || 0);
      const totalFiles = Math.max(0, Number(source.totalFiles) || 0);

      const movedMessages = await models.Message.update(
        { chatId: target.id },
        { where: { chatId: source.id } }
      );
      await models.File.update(
        { chatId: target.id },
        { where: { chatId: source.id } }
      );

      // «Последнее сообщение» — более свежее из двух чатов.
      const srcNewer = !target.lastMessageAt || (source.lastMessageAt && source.lastMessageAt > target.lastMessageAt);
      await target.update({
        unreadCountDoctor: models.Sequelize.literal('unread_count_doctor + ' + unreadDoctor),
        unreadCountPatient: models.Sequelize.literal('unread_count_patient + ' + unreadPatient),
        totalMessages: models.Sequelize.literal('total_messages + ' + totalMessages),
        totalFiles: models.Sequelize.literal('total_files + ' + totalFiles),
        ...(srcNewer ? {
          lastMessageId: source.lastMessageId,
          lastMessageText: source.lastMessageText,
          lastMessageSenderId: source.lastMessageSenderId,
          lastMessageAt: source.lastMessageAt,
        } : {}),
      });

      // Источник закрываем, метим метаданными слияния, участников убираем,
      // чтобы чат не висел в списках как активный.
      await source.update({
        status: 'closed',
        metadata: {
          ...(source.metadata || {}),
          mergedIntoChatId: target.id,
          mergedAt: new Date().toISOString(),
        },
      });
      await models.ChatParticipant.destroy({ where: { chatId: source.id } });

      // Real-time уведомление обеих сторон (best-effort).
      try {
        const io = req.app.get('io');
        if (io) {
          io.to('chat:' + source.id).emit('chatMerged', { mergedIntoChatId: target.id });
          io.to('chat:' + target.id).emit('chatUpdated', { chatId: target.id, mergedFromChatId: source.id });
        }
      } catch {
        // Socket.IO not configured - ignore
      }

      const fullChat = await models.Chat.findByPk(target.id, { include: CHAT_INCLUDE });
      res.json({ merged: true, movedMessages: movedMessages[0] || 0, chat: fullChat });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get chat settings
   */
  static async getSettings(req, res, next) {
    try {
      const { id } = req.params;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      res.json(chat.settings);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update chat settings
   */
  static async updateSettings(req, res, next) {
    try {
      const { id } = req.params;
      const { settings } = req.body;

      const chat = await models.Chat.findByPk(id);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessChat(req.user, chat);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      await chat.update({ settings });

      res.json(chat);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Реальные статусы сообщений (§6.2): доставка, прочтение, ожидающее удаление.
   */
  static async messageStatuses(req, res, next) {
    try {
      const statuses = await messageStatusService.statusesForMessages({
        chatId: req.params.id,
        user: req.user,
        messageIds: req.body.messageIds,
      });
      res.json({ data: statuses });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = ChatController;

/**
 * E2E Key Controller
 * Manages the PUBLIC key registry for end-to-end encrypted messages.
 *
 * Security model:
 * - Clients generate an X25519 key pair ON DEVICE. Only the public key is
 *   uploaded here; the private key stays in the device secure storage.
 * - Senders encrypt message content to each recipient's public key
 *   (ephemeral sender key + nacl.box), so the server only ever sees
 *   ciphertext for E2E messages.
 * - Chat participant keys are only served to users who can access that chat
 *   (canAccessChat), which prevents key harvesting by arbitrary users.
 */

const models = require('../models');
const { Op } = require('sequelize');
const { AppError } = require('../middleware/errorHandler');
const { canAccessChat } = require('../utils/chatAccess');
const { keyFingerprint, signingFingerprint } = require('../utils/keyFingerprint');

// X25519 public key (32) ‖ ML-KEM-768 encapsulation key (1184), the same wire
// form `core/src/pq.rs` produces for hybrid envelopes.
const PQ_PUBLIC_KEY_LEN = 32 + 1184;

function withFingerprints(key) {
  const plain = typeof key.toJSON === 'function' ? key.toJSON() : key;
  return {
    ...plain,
    fingerprint: keyFingerprint(plain),
    signingFingerprint: signingFingerprint(plain),
  };
}

function serializeVerification(record) {
  return {
    keyId: record.keyId,
    targetKeyId: record.targetKeyId,
    targetUserId: record.targetUserId,
    safetyNumber: record.safetyNumber,
    method: record.method,
    verifiedAt: record.verifiedAt,
  };
}

class KeyController {
  /**
   * Register (or rotate) the caller's public key for a logical device keyId.
   * POST /api/keys
   */
  static async registerKey(req, res, next) {
    try {
      const {
        keyId,
        publicKey,
        algorithm = 'x25519-box',
        deviceName,
        signingPublicKey,
        pqPublicKey,
      } = req.body;

      // Sanity: the value must decode to a 32-byte X25519 public key
      const raw = Buffer.from(publicKey || '', 'base64');
      if (raw.length !== 32) {
        throw new AppError(
          'publicKey must be a base64-encoded 32-byte X25519 key',
          400,
          'VALIDATION_ERROR'
        );
      }
      // Optional Ed25519 signing key: proof material for protocol v2 envelopes.
      // Registered only when the client generated one on device; never created
      // or derived by the server.
      let signingRaw = null;
      if (signingPublicKey !== undefined && signingPublicKey !== null) {
        signingRaw = Buffer.from(String(signingPublicKey), 'base64');
        if (signingRaw.length !== 32) {
          throw new AppError(
            'signingPublicKey must be a base64-encoded 32-byte Ed25519 public key',
            400,
            'VALIDATION_ERROR'
          );
        }
      }
      // Optional hybrid PQ key: X25519 public key (32) ‖ ML-KEM-768 ek (1184).
      // Only the public half is stored; the decapsulation key stays on device.
      if (pqPublicKey !== undefined && pqPublicKey !== null && pqPublicKey !== '') {
        const pqRaw = Buffer.from(String(pqPublicKey), 'base64');
        if (pqRaw.length !== PQ_PUBLIC_KEY_LEN) {
          throw new AppError(
            'pqPublicKey must be a base64-encoded ' + PQ_PUBLIC_KEY_LEN
              + '-byte hybrid key (X25519 ‖ ML-KEM-768 encapsulation key)',
            400,
            'VALIDATION_ERROR'
          );
        }
      }

      // Keep protocol ownership stable for a device keyId. This lock order
      // matches Olm upload/claim (device row first), preventing a concurrent
      // x25519 registration from replacing an Olm identity or vice versa.
      const result = await models.sequelize.transaction(async (transaction) => {
        const [foundKey, created] = await models.UserKey.findOrCreate({
          where: { userId: req.user.id, keyId },
          defaults: {
            userId: req.user.id,
            keyId,
            publicKey,
            algorithm,
            signingPublicKey: signingPublicKey || null,
            pqPublicKey: pqPublicKey || null,
            deviceName: deviceName || null,
            isActive: true,
            lastSeenAt: new Date(),
          },
          transaction,
        });

        const key = created
          ? foundKey
          : await models.UserKey.findOne({
              where: { userId: req.user.id, keyId },
              transaction,
              lock: transaction.LOCK.UPDATE,
            });
        if (!key) throw new AppError('Device key not found', 404, 'NOT_FOUND');
        if (key.algorithm !== algorithm) {
          throw new AppError('keyId is already registered for a different encryption protocol', 409, 'CONFLICT');
        }

        // A changed public key is a rotation: keep the previous fingerprint so
        // peers are shown "this device's key changed" instead of silently
        // trusting the new one.
        const encryptionKeyChanged = !created && key.publicKey !== publicKey;
        const signingKeyChanged = !created
          && signingPublicKey !== undefined
          && (key.signingPublicKey || null) !== (signingPublicKey || null);
        const pqKeyChanged = !created
          && pqPublicKey !== undefined
          && (key.pqPublicKey || null) !== (pqPublicKey || null);
        const previousFingerprint = encryptionKeyChanged
          ? keyFingerprint(key)
          : (key.previousFingerprint || null);

        if (!created) {
          const update = {
            publicKey,
            algorithm,
            deviceName: deviceName || key.deviceName,
            isActive: true,
            lastSeenAt: new Date(),
          };
          if (signingPublicKey !== undefined) {
            update.signingPublicKey = signingPublicKey || null;
          }
          if (pqPublicKey !== undefined) {
            update.pqPublicKey = pqPublicKey || null;
          }
          if (encryptionKeyChanged || signingKeyChanged || pqKeyChanged) {
            update.previousFingerprint = previousFingerprint;
            update.rotatedAt = new Date();
          }
          await key.update(update, { transaction });
        }
        return { key, created, encryptionKeyChanged, signingKeyChanged, pqKeyChanged };
      });
      const { key, created, encryptionKeyChanged, signingKeyChanged, pqKeyChanged } = result;

      res.status(created ? 201 : 200).json({
        data: {
          id: key.id,
          userId: key.userId,
          keyId: key.keyId,
          publicKey: key.publicKey,
          algorithm: key.algorithm,
          signingPublicKey: key.signingPublicKey || null,
          pqPublicKey: key.pqPublicKey || null,
          fingerprint: keyFingerprint(key),
          signingFingerprint: signingFingerprint(key),
          previousFingerprint: key.previousFingerprint || null,
          rotatedAt: key.rotatedAt || null,
          keyChanged: Boolean(encryptionKeyChanged),
          signingKeyChanged: Boolean(signingKeyChanged),
          pqKeyChanged: Boolean(pqKeyChanged),
          createdAt: key.createdAt,
          rotated: !created,
        },
        message: created
          ? 'Public key registered'
          : (encryptionKeyChanged || signingKeyChanged || pqKeyChanged ? 'Public key rotated' : 'Public key unchanged'),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * List the caller's own registered keys.
   * GET /api/keys
   */
  static async listMyKeys(req, res, next) {
    try {
      const keys = await models.UserKey.findAll({
        where: { userId: req.user.id },
        order: [['createdAt', 'ASC']],
      });
      res.json({ data: keys.map(withFingerprints) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Deactivate one of the caller's keys (device lost / replaced).
   * DELETE /api/keys/:keyId
   */
  static async deactivateKey(req, res, next) {
    try {
      const { keyId } = req.params;
      const key = await models.UserKey.findOne({
        where: { userId: req.user.id, keyId },
      });
      if (!key) {
        throw new AppError('Key not found', 404, 'NOT_FOUND');
      }
      await key.update({ isActive: false });
      res.json({ message: 'Key deactivated' });
    } catch (error) {
      next(error);
    }
  }


  /**
   * Record that the caller verified a peer device out of band (safety number
   * or QR). Only the fact and the compared number are stored.
   * POST /api/keys/verifications
   */
  static async verifyDevice(req, res, next) {
    try {
      const { keyId, targetKeyId, safetyNumber, method } = req.body;
      const ownKey = await models.UserKey.findOne({
        where: { userId: req.user.id, keyId, isActive: true },
      });
      if (!ownKey) {
        throw new AppError('Key not found', 404, 'NOT_FOUND');
      }
      const targetKey = await models.UserKey.findOne({
        where: { keyId: targetKeyId, isActive: true },
      });
      if (!targetKey || String(targetKey.userId) === String(req.user.id)) {
        throw new AppError('Target device not found', 404, 'NOT_FOUND');
      }
      const myChats = await models.ChatParticipant.findAll({
        where: { userId: req.user.id },
        attributes: ['chatId'],
      });
      const chatIds = myChats.map((row) => row.chatId);
      const shared =
        chatIds.length > 0
          ? await models.ChatParticipant.findOne({
              where: { userId: targetKey.userId, chatId: { [Op.in]: chatIds } },
            })
          : null;
      if (!shared) {
        // Someone outside the target's chats must not learn that it exists.
        throw new AppError('Target device not found', 404, 'NOT_FOUND');
      }
      const [record] = await models.DeviceVerification.findOrCreate({
        where: { userId: req.user.id, keyId, targetKeyId },
        defaults: {
          targetUserId: targetKey.userId,
          safetyNumber,
          method: method || 'manual',
          verifiedAt: new Date(),
        },
      });
      if (record.safetyNumber !== safetyNumber || record.method !== (method || 'manual')) {
        await record.update({
          safetyNumber,
          method: method || 'manual',
          verifiedAt: new Date(),
        });
      }
      res.status(201).json({ data: serializeVerification(record) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * The caller's own device confirmations. GET /api/keys/verifications
   */
  static async listVerifications(req, res, next) {
    try {
      const where = { userId: req.user.id };
      if (req.query.keyId) where.keyId = String(req.query.keyId);
      const rows = await models.DeviceVerification.findAll({
        where,
        order: [['verifiedAt', 'DESC']],
      });
      res.json({ data: rows.map(serializeVerification) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Forget a confirmation (e.g. the peer rotated its key).
   * DELETE /api/keys/verifications/:targetKeyId
   */
  static async revokeVerification(req, res, next) {
    try {
      const { targetKeyId } = req.params;
      const removed = await models.DeviceVerification.destroy({
        where: { userId: req.user.id, targetKeyId },
      });
      if (!removed) {
        throw new AppError('Verification not found', 404, 'NOT_FOUND');
      }
      res.json({ message: 'Verification revoked' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * User ids that take part in a chat: caller-independent set of explicit
   * participants plus doctor/patient profile owners.
   */
  static async chatUserIds(chat) {    const userIds = new Set();
    const participants = await models.ChatParticipant.findAll({
      where: { chatId: chat.id },
      attributes: ['userId'],
    });
    participants.forEach((p) => userIds.add(p.userId));
    if (chat.doctorId) {
      const doctor = await models.Doctor.findByPk(chat.doctorId, { attributes: ['userId'] });
      if (doctor) userIds.add(doctor.userId);
    }
    if (chat.patientId) {
      const patient = await models.Patient.findByPk(chat.patientId, { attributes: ['userId'] });
      if (patient) userIds.add(patient.userId);
    }
    return userIds;
  }

  /**
   * Upload the caller's Olm identity key and a batch of one-time keys.
   * POST /api/keys/olm
   */
  static async uploadOlmKeys(req, res, next) {
    try {
      const { keyId, identityKey, oneTimeKeys, deviceName } = req.body;
      const check = (k) => Buffer.from(k, 'base64').length === 32;
      if (!check(identityKey) || !oneTimeKeys.every(check)) {
        throw new AppError('Keys must be base64-encoded 32-byte Curve25519 keys', 400, 'VALIDATION_ERROR');
      }

      // Identity rotation and OTK replacement must be atomic. Otherwise an OTK
      // published by the previous Olm account could be claimed after this
      // device has replaced its identity key and can no longer decrypt it.
      const result = await models.sequelize.transaction(async (transaction) => {
        const [foundKey, created] = await models.UserKey.findOrCreate({
          where: { userId: req.user.id, keyId },
          defaults: {
            userId: req.user.id,
            keyId,
            publicKey: identityKey,
            algorithm: 'olm-v1',
            deviceName: deviceName || null,
            isActive: true,
            lastSeenAt: new Date(),
          },
          transaction,
        });
        // Serialize uploads for an existing device. This prevents concurrent
        // rotations from leaving OTKs associated with a different identity.
        const key = created
          ? foundKey
          : await models.UserKey.findOne({
              where: { userId: req.user.id, keyId },
              transaction,
              lock: transaction.LOCK.UPDATE,
            });
        if (!key) throw new AppError('Olm device not found', 404, 'NOT_FOUND');

        let identityRotated = false;
        if (!created) {
          if (key.algorithm !== 'olm-v1') {
            throw new AppError('keyId is already used by a non-Olm key', 409, 'CONFLICT');
          }
          identityRotated = key.publicKey !== identityKey;
          await key.update(
            { publicKey: identityKey, isActive: true, lastSeenAt: new Date() },
            { transaction }
          );
        }

        if (identityRotated) {
          // Claimed keys may still belong to in-flight sessions; only remove
          // stale keys that have not yet been disclosed to another participant.
          await models.OlmOneTimeKey.destroy({
            where: { userId: req.user.id, keyId, claimedAt: null },
            transaction,
          });
        }

        await models.OlmOneTimeKey.bulkCreate(
          [...new Set(oneTimeKeys)].map((publicKey) => ({ userId: req.user.id, keyId, publicKey })),
          { ignoreDuplicates: true, transaction }
        );
        const available = await models.OlmOneTimeKey.count({
          where: { userId: req.user.id, keyId, claimedAt: null },
          transaction,
        });
        return { created, available };
      });

      res.status(result.created ? 201 : 200).json({
        data: { keyId, availableOneTimeKeys: result.available },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Number of unclaimed one-time keys left for the caller's Olm device.
   * GET /api/keys/olm/:keyId/otk-count
   */
  static async olmKeyCount(req, res, next) {
    try {
      const { keyId } = req.params;
      const device = await models.UserKey.findOne({
        where: { userId: req.user.id, keyId, algorithm: 'olm-v1', isActive: true },
      });
      if (!device) throw new AppError('Olm device not found', 404, 'NOT_FOUND');
      const available = await models.OlmOneTimeKey.count({
        where: { userId: req.user.id, keyId, claimedAt: null },
      });
      res.json({ data: { keyId, availableOneTimeKeys: available } });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Claim one unused one-time key of a chat participant's Olm device.
   * POST /api/chats/:id/olm-claim
   * Atomic: the row is locked and marked claimed in one transaction, so a key
   * is never handed out twice.
   */
  static async claimOlmKey(req, res, next) {
    try {
      const { userId, keyId, claimId } = req.body;
      const chat = await models.Chat.findByPk(req.params.id);
      if (!chat) throw new AppError('Chat not found', 404, 'NOT_FOUND');
      if (!(await canAccessChat(req.user, chat))) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      const ids = await KeyController.chatUserIds(chat);
      if (!ids.has(userId)) {
        throw new AppError('User is not a participant of this chat', 403, 'AUTHORIZATION_ERROR');
      }

      const claimed = await models.sequelize.transaction(async (transaction) => {
        // Lock the device row before the OTK row. Upload/rotation takes locks
        // in the same order, so a claim can never pair an old identity key
        // with a one-time key from a newly rotated account.
        const device = await models.UserKey.findOne({
          where: { userId, keyId, algorithm: 'olm-v1', isActive: true },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!device) throw new AppError('Olm device not found', 404, 'NOT_FOUND');

        const priorClaim = await models.OlmOneTimeKey.findOne({
          where: { userId, keyId, claimId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (priorClaim) {
          if (!priorClaim.claimedAt || !priorClaim.claimedIdentityKey) {
            throw new AppError('Incomplete OTK claim receipt', 409, 'CLAIM_STATE_INCOMPLETE');
          }
          return { identityKey: priorClaim.claimedIdentityKey, oneTimeKey: priorClaim.publicKey };
        }

        const row = await models.OlmOneTimeKey.findOne({
          where: { userId, keyId, claimedAt: null },
          order: [['createdAt', 'ASC']],
          transaction,
          lock: transaction.LOCK.UPDATE,
        });
        if (!row) return null;
        await row.update({
          claimedAt: new Date(),
          claimId,
          claimedIdentityKey: device.publicKey,
        }, { transaction });
        return { identityKey: device.publicKey, oneTimeKey: row.publicKey };
      });
      if (!claimed) throw new AppError('No one-time keys left for this device', 409, 'NO_ONE_TIME_KEYS');

      res.json({
        data: { userId, keyId, claimId, ...claimed },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Public keys of all participants of a chat (active devices only).
   * GET /api/chats/:id/keys
   *
   * Access is restricted to users who can access the chat; without this check
   * the registry would let any authenticated user harvest everyone's keys
   * (public keys are not secret per se, but the directory should not leak
   * who talks to whom).
   */
  static async getChatKeys(req, res, next) {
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

      const userIds = await KeyController.chatUserIds(chat);
      userIds.add(req.user.id);

      const keys = await models.UserKey.findAll({
        where: {
          userId: Array.from(userIds),
          isActive: true,
        },
        attributes: [
          'userId',
          'keyId',
          'publicKey',
          'algorithm',
          'signingPublicKey',
          'pqPublicKey',
          'previousFingerprint',
          'rotatedAt',
          'deviceName',
          'lastSeenAt',
        ],
        order: [['createdAt', 'ASC']],
      });

      res.json({ data: keys.map(withFingerprints) });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = KeyController;

/**
 * Key Backup Controller
 * Blind storage for passphrase-encrypted E2E key material, so a user can move
 * their messaging identity to a new device without the server ever learning
 * the passphrase or the private key.
 *
 * Security model:
 * - The client derives the key-encryption key locally (PBKDF2-HMAC-SHA256,
 *   >= 600 000 iterations) and encrypts the key material with AES-256-GCM.
 * - Only salt, nonce, KDF parameters and the GCM ciphertext are uploaded.
 * - Every query is scoped to req.user.id; another user's backup is reported
 *   as 404, exactly like a backup that does not exist.
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const {
  MAX_BACKUP_BYTES,
  MIN_BACKUP_BYTES,
} = require('../validators/key');

const publicMeta = (row) => ({
  keyId: row.keyId,
  version: row.version,
  kdf: row.kdf,
  iterations: row.kdfIterations,
  updatedAt: row.updatedAt,
});

const encodedLength = (value) => Buffer.from(value, 'base64').length;

class KeyBackupController {
  /**
   * Store or replace the caller's encrypted key backup for one device key.
   * PUT /api/keys/backup/:keyId
   */
  static async putBackup(req, res, next) {
    try {
      const { keyId } = req.params;
      const { version = 1, kdf, iterations, salt, nonce, ciphertext } = req.body;

      const bytes = encodedLength(ciphertext);
      if (bytes < MIN_BACKUP_BYTES || bytes > MAX_BACKUP_BYTES) {
        throw new AppError('ciphertext size is out of range', 400, 'VALIDATION_ERROR');
      }

      const values = {
        userId: req.user.id,
        keyId,
        version,
        kdf,
        kdfIterations: iterations,
        salt,
        nonce,
        ciphertext,
      };

      const row = await models.sequelize.transaction(async (transaction) => {
        const existing = await models.KeyBackup.findOne({
          where: { userId: req.user.id, keyId },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });

        if (existing) {
          await existing.update(values, { transaction });
          return { row: existing, created: false };
        }

        const created = await models.KeyBackup.create(values, { transaction });
        return { row: created, created: true };
      });

      res.status(row.created ? 201 : 200).json({
        success: true,
        data: { ...publicMeta(row.row), created: row.created },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * List backup metadata for the caller. Ciphertext is never listed.
   * GET /api/keys/backup
   */
  static async listBackups(req, res, next) {
    try {
      const rows = await models.KeyBackup.findAll({
        where: { userId: req.user.id },
        order: [['updatedAt', 'DESC']],
      });

      res.json({ success: true, data: rows.map(publicMeta) });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Fetch one encrypted backup so a second device can restore the identity.
   * GET /api/keys/backup/:keyId
   */
  static async getBackup(req, res, next) {
    try {
      const { keyId } = req.params;
      const row = await models.KeyBackup.findOne({
        where: { userId: req.user.id, keyId },
      });
      if (!row) throw new AppError('Key backup not found', 404, 'NOT_FOUND');

      res.json({
        success: true,
        data: {
          ...publicMeta(row),
          salt: row.salt,
          nonce: row.nonce,
          ciphertext: row.ciphertext,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Remove the caller's backup for one device key.
   * DELETE /api/keys/backup/:keyId
   */
  static async deleteBackup(req, res, next) {
    try {
      const { keyId } = req.params;
      const removed = await models.KeyBackup.destroy({
        where: { userId: req.user.id, keyId },
        // Hard delete: a removed key backup must not linger in storage, and a
        // soft-deleted row would keep the (user_id, key_id) unique slot busy.
        force: true,
      });
      if (!removed) throw new AppError('Key backup not found', 404, 'NOT_FOUND');

      res.json({ success: true, data: { keyId, deleted: true } });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = KeyBackupController;

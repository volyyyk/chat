/**
 * Backup Service
 * Handles cloud backup and restore with password protection
 * Complies with Russian Federation Law No. 152-FZ
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { sha256Hex, sha256Verify } = require('../utils/checksum'); // hot-path SHA-256 (этап 6): native .node-аддон, честный fallback node:crypto
const { gzipCompress, gzipDecompress } = require('../utils/compress'); // hot-path gzip (этап 6): сжатие ДО шифрования, честный fallback node:zlib
const { isProductionLike } = require('../utils/runtimeEnvironment');

// Safe logger: never crash this service if winston is not loadable
let logger;
try {
  logger = require('../utils/logger');
} catch (e) {
  logger = global.logger || {
    error: (...args) => console.error('[error]', ...args),
    warn: (...args) => console.warn('[warn]', ...args),
    info: (...args) => console.info('[info]', ...args),
  };
}

const mkdir = promisify(fs.mkdir);
const writeFile = promisify(fs.writeFile);
const readFile = promisify(fs.readFile);
const unlink = promisify(fs.unlink);
const rename = promisify(fs.rename);
const BACKUP_DIR = path.resolve(__dirname, '../../backups');

function hasImportFailures(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.success === false) return true;
  if (Number.isFinite(result.errors) && result.errors > 0) return true;
  return Object.values(result).some((value) => hasImportFailures(value));
}

// New backups use authenticated encryption. Legacy AES-CBC backups remain
// readable; their historical PBKDF2 work factor is preserved for compatibility.
const ALGORITHM = 'aes-256-gcm';
const LEGACY_ALGORITHM = 'aes-256-cbc';
const MAGIC = Buffer.from('MCB2');
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const LEGACY_IV_LENGTH = 16;
const SALT_LENGTH = 32;
const ITERATIONS = 600000;
const LEGACY_ITERATIONS = 100000;
const MAX_ITERATIONS = 1000000;
const KEY_LENGTH = 32;

class BackupService {
  /**
   * Resolve only generated backup filenames; database values must never be
   * allowed to escape the dedicated backup directory.
   */
  static getBackupPath(filename) {
    if (
      typeof filename !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.(?:enc|zip)$/i.test(filename)
      || filename.includes('/') || filename.includes('\\')
    ) {
      throw new AppError('Invalid backup filename', 400, 'INVALID_BACKUP_FILENAME');
    }
    return path.join(BACKUP_DIR, filename);
  }

  /**
   * Generate encryption key from password
   * @param {string} password - Password
   * @param {Buffer} salt - Salt
   * @returns {Promise<{key: Buffer, iv: Buffer}>} Encryption key and IV
   */
  static async generateKey(password, salt, iterations = ITERATIONS) {
    return new Promise((resolve, reject) => {
      crypto.pbkdf2(
        password,
        salt,
        iterations,
        KEY_LENGTH,
        'sha256',
        (err, key) => {
          if (err) reject(err);
          else resolve({ key, iv: crypto.randomBytes(IV_LENGTH) });
        }
      );
    });
  }

  /**
   * Encrypt data
   * @param {Buffer} data - Data to encrypt
   * @param {Buffer} key - Encryption key
   * @param {Buffer} iv - Initialization vector
   * @returns {Buffer} Encrypted data
   */
  static encrypt(data, key, iv) {
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([MAGIC, iv, authTag, ciphertext]);
  }

  /**
   * Decrypt data
   * @param {Buffer} encryptedData - Encrypted data
   * @param {Buffer} key - Encryption key
   * @returns {Buffer} Decrypted data
   */
  static decrypt(encryptedData, key, algorithm = LEGACY_ALGORITHM) {
    if (algorithm === ALGORITHM) {
      const headerLength = MAGIC.length + IV_LENGTH + AUTH_TAG_LENGTH;
      if (
        encryptedData.length < headerLength
        || !encryptedData.subarray(0, MAGIC.length).equals(MAGIC)
      ) {
        throw new Error('Invalid authenticated backup envelope');
      }
      const ivStart = MAGIC.length;
      const authTagStart = ivStart + IV_LENGTH;
      const ciphertextStart = authTagStart + AUTH_TAG_LENGTH;
      const iv = encryptedData.subarray(ivStart, authTagStart);
      const authTag = encryptedData.subarray(authTagStart, ciphertextStart);
      const ciphertext = encryptedData.subarray(ciphertextStart);
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
      decipher.setAuthTag(authTag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    }

    if (algorithm !== LEGACY_ALGORITHM || encryptedData.length < LEGACY_IV_LENGTH) {
      throw new Error('Unsupported backup encryption format');
    }
    const iv = encryptedData.subarray(0, LEGACY_IV_LENGTH);
    const ciphertext = encryptedData.subarray(LEGACY_IV_LENGTH);
    const decipher = crypto.createDecipheriv(LEGACY_ALGORITHM, key, iv);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  /**
   * Verify backup password without restoring
   * @param {Object} backup - Backup DB record
   * @param {string} password - Password to verify
   * @returns {Promise<{valid: boolean}>}
   */
  static async verifyBackupPassword(backup, password) {
    if (!backup || !password) {
      return { valid: false };
    }

    // Read backup file
    const backupPath = this.getBackupPath(backup.filename);
    let encryptedData;
    try {
      encryptedData = await readFile(backupPath);
    } catch (error) {
      logger.warn(`Backup file not found for verification: ${backup.filename}`);
      return { valid: false };
    }

    // Get salt from metadata
    if (!backup.metadata || !backup.metadata.salt) {
      return { valid: false };
    }

    // Integrity check (этап 6): сверяем до расшифровки; битый файл не валиден
    if (backup.metadata.checksum && !sha256Verify(encryptedData, backup.metadata.checksum)) {
      logger.warn(`Backup integrity check failed: ${backup.filename}`);
      return { valid: false };
    }

    const salt = Buffer.from(backup.metadata.salt, 'hex');

    let key;
    try {
      const iterations = Number(backup.metadata.iterations) || LEGACY_ITERATIONS;
      if (!Number.isSafeInteger(iterations) || iterations < LEGACY_ITERATIONS || iterations > MAX_ITERATIONS) {
        return { valid: false };
      }
      const generated = await this.generateKey(password, salt, iterations);
      key = generated.key;
    } catch (error) {
      return { valid: false };
    }

    try {
      this.decrypt(encryptedData, key, backup.metadata.algorithm || LEGACY_ALGORITHM);
      return { valid: true };
    } catch (error) {
      return { valid: false };
    }
  }

  /**
   * Create backup
   * @param {string} userId - User ID
   * @param {string} name - Backup name
   * @param {string} description - Backup description
   * @param {string} password - Backup password
   * @param {Array} dataTypes - Data types to backup
   * @param {string} format - Backup format (json or zip)
   * @returns {Promise<Object>} Backup result
   */
  static async createBackup(userId, name, description, password, dataTypes, format = 'json') {
    const user = await models.User.findByPk(userId);
    if (!user) {
      throw new AppError('User not found', 404, 'NOT_FOUND');
    }

    // Normalize data types (fall back to 'all' when not provided)
    const types = Array.isArray(dataTypes) && dataTypes.length > 0
      ? dataTypes
      : ['all'];

    // Generate salt and key
    const salt = crypto.randomBytes(SALT_LENGTH);
    const { key, iv } = await this.generateKey(password, salt);

    // Collect data based on dataTypes
    const backupData = {
      // Keep the selected data types at the top level for restoreBackup.
      // The same list is also recorded in encrypted metadata for auditing.
      dataTypes: types,
    };

    // Always include user info
    backupData.user = this.sanitizeUser(user);

    // Include selected data types
    for (const dataType of types) {
      try {
        backupData[dataType] = await this.exportData(dataType, userId);
      } catch (error) {
        logger.error(`Error exporting ${dataType}:`, error);
        throw new AppError(
          `Backup export failed for data type: ${dataType}`,
          500,
          'BACKUP_EXPORT_FAILED'
        );
      }
    }

    // Add metadata
    backupData.metadata = {
      version: '2.0',
      createdAt: new Date().toISOString(),
      userId,
      name,
      description,
      dataTypes: types,
      format,
      salt: salt.toString('hex'),
      iv: iv.toString('hex'),
      algorithm: ALGORITHM,
      kdf: 'pbkdf2-sha256',
      iterations: ITERATIONS,
    };

    // Compress before authenticated encryption: JSON → gzip → AES-256-GCM.
    // The GCM tag authenticates the ciphertext before decompression or parsing.
    const jsonData = JSON.stringify(backupData, null, 2);
    const dataBuffer = gzipCompress(Buffer.from(jsonData, 'utf8'));

    // Encrypt data
    const encryptedData = this.encrypt(dataBuffer, key, iv);

    // Persist the encrypted file atomically before publishing a completed DB row.
    // A random name avoids collisions between concurrent backup requests.
    const backupDir = BACKUP_DIR;
    await mkdir(backupDir, { recursive: true });
    const filename = `${userId}_${crypto.randomUUID()}.enc`;
    const tempPath = path.join(backupDir, `.${filename}.tmp`);
    const backupPath = path.join(backupDir, filename);
    let tempCreated = false;
    let finalCreated = false;

    try {
      // Restrict backup files to the service account; never inherit a permissive umask.
      await writeFile(tempPath, encryptedData, { flag: 'wx', mode: 0o600 });
      tempCreated = true;
      await rename(tempPath, backupPath);
      tempCreated = false;
      finalCreated = true;

      const backup = await models.Backup.create({
        userId,
        name,
        description,
        filename,
        size: encryptedData.length,
        dataTypes: types,
        format,
        encrypted: true,
        status: 'completed',
        metadata: {
          salt: salt.toString('hex'),
          iv: iv.toString('hex'),
          algorithm: ALGORITHM,
          kdf: 'pbkdf2-sha256',
          iterations: ITERATIONS,
          compressed: true,
          checksum: sha256Hex(encryptedData),
        },
      });

      return {
        success: true,
        backup,
        path: backupPath,
      };
    } catch (error) {
      // Do not leave orphaned ciphertext or an incomplete temporary file.
      if (tempCreated) {
        try { await unlink(tempPath); } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') logger.error('Failed to clean temporary backup:', cleanupError);
        }
      }
      if (finalCreated) {
        try { await unlink(backupPath); } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') logger.error('Failed to clean orphaned backup:', cleanupError);
        }
      }
      throw error;
    }
  }

  /**
   * Restore backup
   * @param {string} backupId - Backup ID
   * @param {string} password - Backup password
   * @returns {Promise<Object>} Restore result
   */
  static async restoreBackup(backupId, password) {
    const backup = await models.Backup.findByPk(backupId);
    if (!backup) {
      throw new AppError('Backup not found', 404, 'NOT_FOUND');
    }

    // Read backup file
    const backupPath = this.getBackupPath(backup.filename);
    let encryptedData;
    try {
      encryptedData = await readFile(backupPath);
    } catch (error) {
      throw new AppError('Backup file not found', 404, 'NOT_FOUND');
    }

    // Integrity check (этап 6): сверяем чексумму ДО расшифровки — битый или
    // подменённый файл отклоняется сразу, без траты PBKDF2. Старые бэкапы
    // без чексуммы пропускают проверку (обратная совместимость).
    if (backup.metadata && backup.metadata.checksum) {
      if (!sha256Verify(encryptedData, backup.metadata.checksum)) {
        throw new AppError('Backup file integrity check failed', 422, 'INTEGRITY_ERROR');
      }
    }

    // Get salt from metadata. The nonce is stored in the authenticated
    // envelope; legacy CBC backups carry their IV as the first 16 bytes.
    if (!backup.metadata || !backup.metadata.salt) {
      throw new AppError('Backup encryption metadata is missing', 422, 'INVALID_BACKUP_FORMAT');
    }
    const salt = Buffer.from(backup.metadata.salt, 'hex');

    // Generate key
    const iterations = Number(backup.metadata.iterations) || LEGACY_ITERATIONS;
    if (!Number.isSafeInteger(iterations) || iterations < LEGACY_ITERATIONS || iterations > MAX_ITERATIONS) {
      throw new AppError('Unsupported backup key derivation parameters', 422, 'INVALID_BACKUP_FORMAT');
    }
    const { key } = await this.generateKey(password, salt, iterations);

    // Decrypt data. New backups use AES-GCM; metadata-less historical backups
    // are decoded with the legacy AES-CBC reader.
    let decryptedData;
    try {
      decryptedData = this.decrypt(encryptedData, key, backup.metadata.algorithm || LEGACY_ALGORITHM);
    } catch (error) {
      throw new AppError('Invalid password', 401, 'AUTHENTICATION_ERROR');
    }

    // Parse data (этап 6): сжатые бэкапы разжимаются ПОСЛЕ расшифровки;
    // старые несжатые (без metadata.compressed) читаются как раньше.
    const plain = backup.metadata && backup.metadata.compressed
      ? gzipDecompress(decryptedData)
      : decryptedData;
    const backupData = JSON.parse(plain.toString('utf8'));

    // Verify user
    const user = await models.User.findByPk(backup.userId);
    if (!user) {
      throw new AppError('User not found', 404, 'NOT_FOUND');
    }

    // Restore all selected data types in one SQL transaction. A partial
    // restore must never leave a half-updated account while reporting failure.
    const transaction = await models.sequelize.transaction();
    try {
      const restoreResults = {};
      // Prefer the root list when present, then the metadata list used by
      // the current format, and finally the database record for older exports.
      const types = Array.isArray(backupData.dataTypes)
        ? backupData.dataTypes
        : (Array.isArray(backupData.metadata?.dataTypes)
          ? backupData.metadata.dataTypes
          : (Array.isArray(backup.dataTypes) ? backup.dataTypes : []));
      if (types.length === 0) {
        throw new AppError('Backup does not contain a restorable data type list.', 422, 'INVALID_BACKUP_FORMAT');
      }
      const missingDataTypes = types.filter((dataType) => !Object.prototype.hasOwnProperty.call(backupData, dataType));
      if (missingDataTypes.length > 0) {
        throw new AppError(
          `Backup payload is missing selected data types: ${missingDataTypes.join(', ')}`,
          422,
          'INVALID_BACKUP_FORMAT'
        );
      }
      for (const dataType of types) {
        if (backupData[dataType]) {
          try {
            restoreResults[dataType] = await this.importData(dataType, backupData[dataType], user.id, transaction);
          } catch (error) {
            logger.error(`Error importing ${dataType}:`, error);
            restoreResults[dataType] = { success: false, error: error.message };
          }
        }
      }

      const failedDataTypes = Object.entries(restoreResults)
        .filter(([, result]) => hasImportFailures(result))
        .map(([dataType]) => dataType);
      if (failedDataTypes.length > 0) {
        throw new AppError(
          `Backup restore was incomplete. Failed data types: ${failedDataTypes.join(', ')}`,
          422,
          'BACKUP_RESTORE_PARTIAL',
          { failedDataTypes }
        );
      }

      // Update backup status in the same transaction as restored records.
      await backup.update({
        restoredAt: new Date(),
        restoreCount: (backup.restoreCount || 0) + 1,
      }, { transaction });
      await transaction.commit();

      return {
        success: true,
        backup,
        restoreResults,
      };
    } catch (error) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        logger.error('Backup restore transaction rollback failed:', rollbackError);
      }
      throw error;
    }
  }

  /**
   * List backups
   * @param {string} userId - User ID
   * @param {Object} options - Query options
   * @returns {Promise<Object>} List of backups
   */
  static async listBackups(userId, options = {}) {
    const { page = 1, limit = 20 } = options;

    const backups = await models.Backup.findAll({
      where: { userId },
      order: [['createdAt', 'DESC']],
      offset: (page - 1) * limit,
      limit,
    });

    const count = await models.Backup.count({ where: { userId } });

    return {
      data: backups,
      pagination: {
        page,
        limit,
        total: count,
        totalPages: Math.ceil(count / limit),
      },
    };
  }

  /**
   * Delete backup
   * @param {string} backupId - Backup ID
   * @param {string} password - User password for confirmation
   * @returns {Promise<Object>} Delete result
   */
  static async deleteBackup(backupId, password) {
    const backup = await models.Backup.findByPk(backupId);
    if (!backup) {
      throw new AppError('Backup not found', 404, 'NOT_FOUND');
    }

    // Verify user password
    const user = await models.User.unscoped().findByPk(backup.userId);
    if (!user) {
      throw new AppError('User not found', 404, 'NOT_FOUND');
    }

    const AuthService = require('./authService');
    const isValidPassword = await AuthService.comparePassword(password, user.passwordHash);
    if (!isValidPassword) {
      throw new AppError('Invalid password', 401, 'AUTHENTICATION_ERROR');
    }

    // Delete backup file
    const backupPath = this.getBackupPath(backup.filename);
    try {
      await unlink(backupPath);
    } catch (error) {
      logger.warn(`Error deleting backup file: ${error.message}`);
    }

    // Delete backup record
    await backup.destroy();

    return {
      success: true,
      message: 'Backup deleted successfully',
    };
  }

  /**
   * Export data for backup
   * @param {string} dataType - Data type to export
   * @param {string} userId - User ID
   * @returns {Promise<Array>} Exported data
   */
  static async exportData(dataType, userId) {
    if (dataType === 'all') {
      const allTypes = ['chats', 'files', 'settings'];
      const result = {};
      for (const t of allTypes) {
        try {
          result[t] = await this.exportData(t, userId);
        } catch (error) {
          logger.warn(`Skipping export of ${t}: ${error.message}`);
        }
      }
      return result;
    }

    if (dataType === 'settings') {
      const user = await models.User.findByPk(userId);
      return user ? { notificationSettings: user.notificationSettings, backupSettings: user.backupSettings } : {};
    }

    if (dataType === 'contacts') {
      // Older backup versions mislabeled chat records as "contacts". There is
      // no standalone Contact model, so new backups must not duplicate chats.
      return [];
    }

    if (dataType === 'chats') {
      // Chats where the user participates (via ChatParticipant).
      const { QueryTypes } = require('sequelize');
      const chatIds = await models.sequelize.query(
        'SELECT DISTINCT chat_id AS "chatId" FROM chat_participants WHERE user_id = $1',
        { bind: [userId], type: QueryTypes.SELECT }
      );
      const ids = chatIds.map((c) => c.chatId);
      if (ids.length === 0) return [];
      return models.Chat.findAll({ where: { id: ids } });
    }

    const model = models[dataType === 'files' ? 'File' : (dataType.charAt(0).toUpperCase() + dataType.slice(1))];
    if (!model) {
      throw new Error(`Model ${dataType} not found`);
    }

    // File ownership is represented by uploaderId, not userId.
    const where = dataType === 'files' ? { uploaderId: userId } : { userId };
    const data = await model.findAll({
      where,
      include: this.getIncludeOptions(dataType),
    });

    return data.map((item) => this.sanitizeData(item, dataType));
  }

  /**
   * Import data from backup
   * @param {string} dataType - Data type to import
   * @param {Array} data - Data to import
   * @param {string} userId - User ID
   * @returns {Promise<Object>} Import result
   */
  static async importData(dataType, data, userId, transaction = null) {
    if (dataType === 'contacts') {
      // Legacy backups stored duplicate chat rows under this unsupported type.
      return { created: 0, updated: 0, errors: 0, skipped: true, reason: 'Contacts are not a separate data model; restore chats instead.' };
    }

    if (dataType === 'settings') {
      const user = await models.User.findByPk(userId);
      if (!user) throw new Error('User not found');
      const updates = {};
      if (data && Object.prototype.hasOwnProperty.call(data, 'notificationSettings')) {
        updates.notificationSettings = data.notificationSettings;
      }
      if (data && Object.prototype.hasOwnProperty.call(data, 'backupSettings')) {
        updates.backupSettings = data.backupSettings;
      }
      if (Object.keys(updates).length === 0) {
        return { created: 0, updated: 0, errors: 0, skipped: true };
      }
      await user.update(updates, transaction ? { transaction } : {});
      return { created: 0, updated: 1, errors: 0 };
    }

    if (dataType === 'all' && data && typeof data === 'object' && !Array.isArray(data)) {
      const results = {};
      for (const [t, d] of Object.entries(data)) {
        if (t === 'users') continue; // never re-import users blindly
        try {
          results[t] = await this.importData(t, d, userId, transaction);
        } catch (error) {
          results[t] = { success: false, error: error.message };
        }
      }
      return results;
    }

    const model = models[dataType === 'files' ? 'File' : (dataType.charAt(0).toUpperCase() + dataType.slice(1))];
    if (!model) {
      throw new Error(`Model ${dataType} not found`);
    }

    const results = {
      created: 0,
      updated: 0,
      errors: 0,
    };

    for (const item of data) {
      try {
        // Check if item exists
        const existing = await model.findByPk(item.id, transaction ? { transaction } : {});
        if (existing) {
          await existing.update(item, transaction ? { transaction } : {});
          results.updated++;
        } else {
          // Set userId for the item
          item.userId = userId;
          await model.create(item, transaction ? { transaction } : {});
          results.created++;
        }
      } catch (error) {
        results.errors++;
        logger.error(`Error importing ${dataType} item ${item.id}:`, error);
      }
    }

    return results;
  }

  /**
   * Get include options for model
   * @param {string} dataType - Data type
   * @returns {Array} Include options
   */
  static getIncludeOptions(dataType) {
    const includes = {
      users: [],
      clinics: [{ model: models.User, as: 'admin' }],
      doctors: [
        { model: models.User, as: 'user' },
        { model: models.Clinic, as: 'clinic' },
      ],
      patients: [
        { model: models.User, as: 'user' },
        { model: models.Doctor, as: 'doctor' },
        { model: models.Clinic, as: 'clinic' },
      ],
      chats: [
        { model: models.Doctor, as: 'doctor' },
        { model: models.Patient, as: 'patient' },
        { model: models.Clinic, as: 'clinic' },
      ],
      messages: [
        { model: models.Chat, as: 'chat' },
        { model: models.User, as: 'sender' },
        { model: models.User, as: 'receiver' },
      ],
      files: [
        { model: models.Chat, as: 'chat' },
        { model: models.Message, as: 'message' },
        { model: models.User, as: 'uploader' },
      ],
      transactions: [
        { model: models.User, as: 'user' },
        { model: models.Doctor, as: 'doctor' },
        { model: models.Patient, as: 'patient' },
        { model: models.Clinic, as: 'clinic' },
      ],
      specialties: [],
      appointments: [
        { model: models.Doctor, as: 'doctor' },
        { model: models.Patient, as: 'patient' },
        { model: models.Clinic, as: 'clinic' },
      ],
      eprescriptions: [
        { model: models.Doctor, as: 'doctor' },
        { model: models.Patient, as: 'patient' },
        { model: models.Chat, as: 'chat' },
      ],
      reminders: [
        { model: models.User, as: 'user' },
        { model: models.Doctor, as: 'doctor' },
        { model: models.Patient, as: 'patient' },
      ],
      reviews: [
        { model: models.User, as: 'author' },
        { model: models.Doctor, as: 'doctor' },
        { model: models.Clinic, as: 'clinic' },
      ],
    };

    return includes[dataType] || [];
  }

  /**
   * Sanitize user data (remove sensitive fields)
   * @param {Object} user - User object
   * @returns {Object} Sanitized user
   */
  static sanitizeUser(user) {
    if (!user) return null;

    const sanitized = { ...user.toJSON() };
    delete sanitized.passwordHash;
    delete sanitized.privateKey;
    delete sanitized.twoFactorSecret;
    delete sanitized.ipAddress;
    delete sanitized.userAgent;

    return sanitized;
  }

  /**
   * Sanitize data (remove sensitive fields)
   * @param {Object} data - Data object
   * @param {string} dataType - Data type
   * @returns {Object} Sanitized data
   */
  static sanitizeData(data, dataType) {
    if (!data) return null;

    const sanitized = { ...data.toJSON() };

    // Remove sensitive fields based on data type
    switch (dataType) {
      case 'users':
        delete sanitized.passwordHash;
        delete sanitized.privateKey;
        delete sanitized.twoFactorSecret;
        break;
      case 'messages':
        // Keep message content (it's already encrypted)
        break;
      case 'files':
        delete sanitized.encryptionKey;
        break;
      default:
        // Remove any sensitive fields
        break;
    }

    return sanitized;
  }

  /**
   * Create encrypted backup file
   * @param {string} userId - User ID
   * @param {string} password - Password
   * @param {Array} dataTypes - Data types
   * @returns {Promise<Object>} Backup file
   */
  static async createEncryptedBackupFile(userId, password, dataTypes) {
    // Collect data
    const backupData = {};
    for (const dataType of dataTypes) {
      backupData[dataType] = await this.exportData(dataType, userId);
    }

    // Generate salt and key
    const salt = crypto.randomBytes(SALT_LENGTH);
    const { key, iv } = await this.generateKey(password, salt);

    // Serialize and encrypt
    const jsonData = JSON.stringify(backupData, null, 2);
    const dataBuffer = Buffer.from(jsonData, 'utf8');
    const encryptedData = this.encrypt(dataBuffer, key, iv);

    // Persist the encrypted helper file atomically with owner-only permissions.
    const filename = `backup_${userId}_${crypto.randomUUID()}.enc`;
    await mkdir(BACKUP_DIR, { recursive: true });
    const backupPath = this.getBackupPath(filename);
    const tempPath = path.join(BACKUP_DIR, `.${filename}.tmp`);
    let tempCreated = false;
    try {
      await writeFile(tempPath, encryptedData, { flag: 'wx', mode: 0o600 });
      tempCreated = true;
      await rename(tempPath, backupPath);
      tempCreated = false;
    } catch (error) {
      if (tempCreated) {
        try { await unlink(tempPath); } catch (cleanupError) {
          if (cleanupError.code !== 'ENOENT') logger.error('Failed to clean temporary encrypted backup:', cleanupError);
        }
      }
      throw error;
    }

    return {
      filename,
      path: backupPath,
      size: encryptedData.length,
      salt: salt.toString('hex'),
      iv: iv.toString('hex'),
      algorithm: ALGORITHM,
      kdf: 'pbkdf2-sha256',
      iterations: ITERATIONS,
    };
  }

  /**
   * Create ZIP backup (unencrypted for testing)
   * @param {string} userId - User ID
   * @param {Array} dataTypes - Data types
   * @returns {Promise<Object>} ZIP file
   */
  static async createZipBackup(userId, dataTypes) {
    if (isProductionLike()) {
      throw new AppError(
        'Unencrypted ZIP backups are disabled in production; use a password-protected backup.',
        403,
        'BACKUP_FORMAT_DISABLED'
      );
    }
    const backupDir = BACKUP_DIR;
    await mkdir(backupDir, { recursive: true });

    const filename = `backup_${userId}_${crypto.randomUUID()}.zip`;
    const backupPath = this.getBackupPath(filename);

    const output = fs.createWriteStream(backupPath, { flags: 'wx', mode: 0o600 });
    // archiver 8 — ESM-only, поэтому импорт динамический, а API — класс ZipArchive.
    const { ZipArchive } = await import('archiver');
    const archive = new ZipArchive();

    output.on('close', () => {
      logger.info(`ZIP backup created: ${backupPath}`);
    });

    archive.on('error', (err) => {
      logger.error('ZIP backup error:', err);
    });

    archive.pipe(output);

    // Add each data type as a separate JSON file
    for (const dataType of dataTypes) {
      try {
        const data = await this.exportData(dataType, userId);
        archive.append(JSON.stringify(data, null, 2), { name: `${dataType}.json` });
      } catch (error) {
        logger.warn(`Skipping ${dataType} in ZIP backup: ${error.message}`);
      }
    }

    await archive.finalize();

    return {
      filename,
      path: backupPath,
      size: fs.statSync(backupPath).size,
    };
  }
}

module.exports = BackupService;

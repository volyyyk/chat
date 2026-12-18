/**
 * File Controller
 * Handles file upload, download, and management
 */

const models = require('../models');
const { minioClient, bucketName, FILE_TYPES } = require('../config/minio');
const { AppError } = require('../middleware/errorHandler');
const CryptoService = require('../services/cryptoService');
const fs = require('fs');
const path = require('path');
const { parseFileRetention } = require('../utils/fileRetention');
const { canAccessChat, getAccessibleChatIds } = require('../utils/chatAccess');
const { assertAllowed } = require('../regional/policyEngine');
const crypto = require('crypto');
const chunked = require('../services/chunkedFileService');

function assertFileEncryptionPolicy(file) {
  if (process.env.E2E_REQUIRED === 'true' && !file.isEncrypted) {
    throw new AppError(
      'Plaintext file access is disabled in this environment. Re-upload the file through an E2E-enabled client.',
      403,
      'PLAINTEXT_FILE_DISABLED'
    );
  }
}

/**
 * Владелец файла: сравниваем и с userId, и с профилями doctor/patient
 * (ownerId для загрузок пациента/врача - это id профиля, не user.id).
 */
function isFileOwner(user, file) {
  if (!user || !file) return false;
  return !!(
    user.id === file.ownerId ||
    user.id === file.uploaderId ||
    (user.doctorId && String(user.doctorId) === String(file.ownerId)) ||
    (user.patientId && String(user.patientId) === String(file.ownerId))
  );
}

/**
 * Единые правила доступа к файлу (изоляция гостей и пользователей):
 *  - system_admin: всё;
 *  - владелец файла и тот, кто его загрузил: всё;
 *  - visibility 'public': любой авторизованный пользователь;
 *  - файл в чате (chatId): участники чата (canAccessChat). 'shared'
 *    означает «общий внутри чата», а НЕ «общий для всего сервера»;
 *  - 'shared'/'doctor_only'/'patient_only' без чата и без прав владельца:
 *    доступ запрещён.
 * Раньше 'shared'/'public' файлы мог скачать ЛЮБОЙ авторизованный
 * пользователь по id (и увидеть в списке) - утечка данных между гостями.
 */
async function canAccessFile(user, file) {
  if (!user || !file) return false;
  if (user.role === 'system_admin') return true;
  if (isFileOwner(user, file)) return true;
  if (file.visibility === 'public') return process.env.E2E_REQUIRED !== 'true';
  if (!file.chatId) return false;

  const chat = await models.Chat.findByPk(file.chatId);
  if (!chat || !(await canAccessChat(user, chat))) return false;

  if (file.visibility === 'doctor_only') return user.role === 'doctor';
  if (file.visibility === 'patient_only') return user.role === 'patient';
  if (file.visibility === 'private') return false;
  return file.visibility === 'shared';
}

function canUploadToFile(user, file) {
  if (!user || !file) return false;
  return user.role === 'system_admin' || isFileOwner(user, file);
}

function loadChunkedManifest(file) {
  if (!chunked.isChunkedFile(file)) {
    throw new AppError('File is not a chunked MCF2 upload.', 400, 'NOT_CHUNKED_FILE');
  }
  return file.metadata.chunked;
}

function parseChunkIndexParam(raw) {
  if (!/^\d+$/.test(String(raw || ''))) {
    throw new AppError('Invalid chunk index.', 400, 'VALIDATION_ERROR');
  }
  const index = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new AppError('Invalid chunk index.', 400, 'VALIDATION_ERROR');
  }
  return index;
}

async function listChunkObjects(file) {
  if (typeof minioClient.listObjects !== 'function') return [];
  return minioClient.listObjects(file.storageBucket || bucketName, chunked.chunkPrefix(file.storagePath));
}

class FileController {
  /**
   * Upload file
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async upload(req, res, next) {
    // If object storage succeeds but the SQL metadata write fails, remove the
    // unreferenced object so retries do not leak private medical files.
    let uploadedStoragePath = null;
    try {
      const { chatId, messageId, type, category, description, tags, visibility, autoDelete, deleteAfterDays } = req.body;
      if (process.env.E2E_REQUIRED === 'true' && visibility === 'public') {
        throw new AppError('Public file visibility is disabled for E2E-protected medical files.', 400, 'PUBLIC_FILE_VISIBILITY_DISABLED');
      }
      const retention = parseFileRetention(autoDelete, deleteAfterDays);
      assertAllowed(req.user.jurisdiction, 'file_retention', retention.autoDelete ? retention.deleteAfterDays : null);
      const userId = req.user.id;

      if (process.env.E2E_REQUIRED === 'true' && !chatId) {
        throw new AppError('E2E-protected files must be attached to a secure chat so the file key can be delivered to recipients.', 400, 'E2E_CHAT_REQUIRED');
      }
      if (chatId) {
        const chat = await models.Chat.findByPk(chatId);
        if (!chat || !(await canAccessChat(req.user, chat))) {
          throw new AppError('You are not a participant in this chat.', 403, 'AUTHORIZATION_ERROR');
        }
      }

      // multer's upload.single('file') sets req.file; upload.array sets req.files.
      // Accept both shapes so the route configuration cannot silently break uploads.
      const file = req.file || (req.files && req.files[0]);

      // Check if file is provided
      if (!file) {
        throw new AppError('No file provided', 400, 'VALIDATION_ERROR');
      }

      // Validate file size (max 50MB)
      const maxSize = 50 * 1024 * 1024; // 50MB
      if (file.size > maxSize) {
        throw new AppError('File size exceeds maximum limit of 50MB', 400, 'VALIDATION_ERROR');
      }

      // Validate file type
      const allowedTypes = chunked.ALLOWED_MIME_TYPES;

      if (!allowedTypes.includes(file.mimetype)) {
        throw new AppError('File type not allowed', 400, 'VALIDATION_ERROR');
      }

      const e2eFileHeader = req.get('X-MedChat-E2E-File');
      const isE2EFile = e2eFileHeader === '2' && file.mimetype === 'application/octet-stream';
      if (process.env.E2E_REQUIRED === 'true' && !isE2EFile) {
        throw new AppError(
          'End-to-end encrypted file payloads are required in this environment.',
          400,
          'E2E_FILE_REQUIRED'
        );
      }
      if (e2eFileHeader && !isE2EFile) {
        throw new AppError('Invalid E2E file envelope header or content type.', 400, 'INVALID_E2E_FILE');
      }
      // NaCl secretbox wire format: 24-byte nonce + ciphertext + 16-byte MAC.
      if (isE2EFile && file.size <= 40) {
        throw new AppError('E2E file payload is too small to contain a valid authenticated envelope.', 400, 'INVALID_E2E_FILE');
      }

      // Determine file type
      let fileType;
      if (file.mimetype.startsWith('image/')) fileType = 'image';
      else if (file.mimetype.startsWith('video/')) fileType = 'video';
      else if (file.mimetype.startsWith('audio/')) fileType = 'audio';
      else if (file.mimetype.startsWith('application/pdf')) fileType = 'document';
      else if (file.mimetype.startsWith('application/zip') || file.mimetype.startsWith('application/x-rar')) fileType = 'archive';
      else fileType = 'document';

      // Generate unique filename
      const ext = path.extname(file.originalname).toLowerCase();
      const filename = `${Date.now()}_${Math.random().toString(36).substr(2, 9)}_${userId}${ext}`;
      const storagePath = `${userId}/${filename}`;

      // Upload to MinIO
      const uploadParams = {
        Bucket: bucketName,
        Key: storagePath,
        Body: fs.createReadStream(file.path),
        ContentType: file.mimetype,
        ContentLength: file.size,
      };

      const minioResponse = await new Promise((resolve, reject) => {
        minioClient.putObject(uploadParams, (err, etag) => {
          if (err) reject(err);
          else resolve({ etag, key: storagePath });
        });
      });
      uploadedStoragePath = storagePath;

      // Get file dimensions for images/videos
      let width, height, duration;
      if (fileType === 'image') {
        width = null;
        height = null;
      } else if (fileType === 'video' || fileType === 'audio') {
        duration = null;
      }

      // Determine owner
      const ownerType = req.user.role === 'doctor' ? 'doctor' : 'patient';
      const ownerId = req.user.doctorId || req.user.patientId || req.user.id;

      // Checksum: with diskStorage there is no file.buffer, read from the temp file
      let checksum = null;
      try {
        checksum = CryptoService.hashSHA256(fs.readFileSync(file.path));
      } catch (e) {
        checksum = null;
      }

      // Create file record
      const fileRecord = await models.File.create({
        filename,
        originalFilename: file.originalname,
        storagePath,
        storageBucket: bucketName,
        fileType,
        mimeType: file.mimetype,
        extension: ext.replace('.', ''),
        size: file.size,
        width,
        height,
        duration,
        ownerType,
        ownerId,
        uploaderId: userId,
        chatId: chatId || null,
        messageId: messageId || null,
        visibility: visibility || 'shared',
        category: category || 'document',
        isEncrypted: isE2EFile,
        autoDelete: retention.autoDelete,
        deleteAfterDays: retention.deleteAfterDays,
        deleteAt: retention.deleteAt,
        description: description || null,
        tags: tags || [],
        checksum,
        virusScanStatus: 'pending',
      });

      // Clean up temporary file
      try {
        fs.unlinkSync(file.path);
      } catch (e) {
        // non-fatal
      }

      // The SQL row now owns the object; do not remove it in the error path.
      uploadedStoragePath = null;
      res.status(201).json(fileRecord);
    } catch (error) {
      if (uploadedStoragePath) {
        try {
          await minioClient.removeObject({ Bucket: bucketName, Key: uploadedStoragePath });
        } catch (cleanupError) {
          // Keep the original request failure as the primary error.
          console.error('Failed to remove orphaned uploaded object:', cleanupError.message);
        }
      }

      // Clean up temporary file on error
      const tmp = req.file || (req.files && req.files[0]);
      if (tmp && tmp.path) {
        try {
          fs.unlinkSync(tmp.path);
        } catch (e) {
          // non-fatal
        }
      }
      next(error);
    }
  }

  /**
   * Get file by ID
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getById(req, res, next) {
    try {
      const { id } = req.params;

      const file = await models.File.findByPk(id, {
        include: [
          { model: models.Chat, as: 'chat' },
          { model: models.Message, as: 'message' },
          { model: models.User, as: 'uploader' },
        ],
      });

      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessFile(req.user, file);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      assertFileEncryptionPolicy(file);

      // Increment download count
      await file.update({
        downloadCount: file.downloadCount + 1,
        lastDownloadedAt: new Date(),
      });

      res.json(file);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Download file
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async download(req, res, next) {
    try {
      const { id } = req.params;

      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }
      const allowed = await canAccessFile(req.user, file);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      assertFileEncryptionPolicy(file);

      // Check if file is expired
      if (file.deleteAt && new Date() > new Date(file.deleteAt)) {
        throw new AppError('File has been deleted', 410, 'GONE');
      }

      // Get file from MinIO
      const downloadParams = {
        Bucket: bucketName,
        Key: file.storagePath,
      };

      const fileStream = await new Promise((resolve, reject) => {
        minioClient.getObject(downloadParams, (err, dataStream) => {
          if (err) reject(err);
          else resolve(dataStream);
        });
      });

      // Set headers
      res.set({
        'Content-Type': file.mimeType || 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.originalFilename)}`,
        'Content-Length': file.size,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });

      // Stream file to response
      fileStream.pipe(res);

      // Increment download count
      await file.update({
        downloadCount: file.downloadCount + 1,
        lastDownloadedAt: new Date(),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Start a resumable MCF2 chunked upload (metadata only, no bytes).
   * The client sends the ciphertext chunks separately; the relay stores
   * only opaque chunks and the structural manifest.
   */
  static async initChunkedUpload(req, res, next) {
    try {
      const {
        chatId, messageId, category, description, tags, visibility,
        autoDelete, deleteAfterDays, originalFilename, mimeType, manifest,
      } = req.body;

      if (process.env.E2E_REQUIRED === 'true' && visibility === 'public') {
        throw new AppError('Public file visibility is disabled for E2E-protected medical files.', 400, 'PUBLIC_FILE_VISIBILITY_DISABLED');
      }
      const retention = parseFileRetention(autoDelete, deleteAfterDays);
      assertAllowed(req.user.jurisdiction, 'file_retention', retention.autoDelete ? retention.deleteAfterDays : null);

      if (process.env.E2E_REQUIRED === 'true' && !chatId) {
        throw new AppError('E2E-protected files must be attached to a secure chat so the file key can be delivered to recipients.', 400, 'E2E_CHAT_REQUIRED');
      }
      if (chatId) {
        const chat = await models.Chat.findByPk(chatId);
        if (!chat || !(await canAccessChat(req.user, chat))) {
          throw new AppError('You are not a participant in this chat.', 403, 'AUTHORIZATION_ERROR');
        }
      }

      if (typeof originalFilename !== 'string' || !originalFilename.trim() || originalFilename.length > 255) {
        throw new AppError('Invalid original filename.', 400, 'VALIDATION_ERROR');
      }
      if (typeof mimeType !== 'string' || !chunked.ALLOWED_MIME_TYPES.includes(mimeType)) {
        throw new AppError('File type not allowed', 400, 'VALIDATION_ERROR');
      }

      let normalized;
      try {
        normalized = chunked.normalizeChunkManifest(manifest);
      } catch (error) {
        throw new AppError(error.message, 400, 'COMPLETE_MANIFEST_INVALID');
      }

      const userId = req.user.id;
      const cipherSize = chunked.totalCipherSize(normalized);
      const ext = path.extname(originalFilename).replace('.', '').toLowerCase().slice(0, 20);
      const filename = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}_${userId}.mcf2`;
      const storagePath = `${userId}/${filename}`;
      const ownerType = req.user.role === 'doctor' ? 'doctor' : 'patient';
      const ownerId = req.user.doctorId || req.user.patientId || req.user.id;

      let fileRecord;
      try {
        fileRecord = await models.File.create({
          filename,
          originalFilename,
          storagePath,
          storageBucket: bucketName,
          fileType: chunked.deriveFileType(mimeType),
          mimeType: 'application/octet-stream',
          extension: ext || 'mcf2',
          size: cipherSize,
          width: null,
          height: null,
          duration: null,
          ownerType,
          ownerId,
          uploaderId: userId,
          chatId: chatId || null,
          messageId: messageId || null,
          visibility: visibility || 'shared',
          category: category || 'document',
          isEncrypted: true,
          autoDelete: retention.autoDelete,
          deleteAfterDays: retention.deleteAfterDays,
          deleteAt: retention.deleteAt,
          description: description || null,
          tags: tags || [],
          checksum: null,
          virusScanStatus: 'pending',
          status: 'uploading',
          metadata: {
            chunked: normalized,
            originalMimeType: mimeType,
          },
        });
      } catch (error) {
        next(error);
        return;
      }

      res.status(201).json({
        id: fileRecord.id,
        status: fileRecord.status,
        manifest: normalized,
        cipherSize,
        uploadedChunks: [],
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Store one encrypted chunk. PUT /api/files/:id/chunks/:index
   * Body is raw application/octet-stream ciphertext of the exact expected length.
   */
  static async uploadChunk(req, res, next) {
    try {
      const { id, index: rawIndex } = req.params;
      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }
      if (!canUploadToFile(req.user, file)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      const manifest = loadChunkedManifest(file);
      if (file.status !== 'uploading') {
        throw new AppError('Upload is already complete or closed.', 409, 'UPLOAD_CLOSED');
      }
      const index = parseChunkIndexParam(rawIndex);
      let expectedLen;
      try {
        expectedLen = chunked.expectedChunkLen(manifest, index);
      } catch (error) {
        throw new AppError(error.message, 400, 'VALIDATION_ERROR');
      }
      const body = req.body;
      if (!Buffer.isBuffer(body)) {
        throw new AppError('Chunk body must be application/octet-stream.', 400, 'VALIDATION_ERROR');
      }
      if (body.length !== expectedLen) {
        throw new AppError('Chunk length does not match the manifest.', 400, 'CHUNK_LENGTH_MISMATCH');
      }

      await minioClient.putObject({
        Bucket: file.storageBucket || bucketName,
        Key: chunked.chunkObjectKey(file.storagePath, index),
        Body: body,
        ContentType: 'application/octet-stream',
        ContentLength: body.length,
      });

      res.json({ id: file.id, index, length: body.length });
    } catch (error) {
      next(error);
    }
  }

  /**
   * List chunks already stored for a file (resumable upload/download).
   * GET /api/files/:id/chunks
   */
  static async listChunks(req, res, next) {
    try {
      const { id } = req.params;
      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }
      const manifest = loadChunkedManifest(file);
      const owner = canUploadToFile(req.user, file);
      if (!owner) {
        if (file.status !== 'active') {
          throw new AppError('File not found', 404, 'NOT_FOUND');
        }
        const allowed = await canAccessFile(req.user, file);
        if (!allowed) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        assertFileEncryptionPolicy(file);
        if (file.deleteAt && new Date() > new Date(file.deleteAt)) {
          throw new AppError('File has been deleted', 410, 'GONE');
        }
      }
      const objects = await listChunkObjects(file);
      const present = chunked.listPresentChunkIndexes(objects, file.storagePath);
      const plan = chunked.downloadPlan(manifest.totalChunks, present);
      res.json({
        id: file.id,
        status: file.status,
        manifest,
        chunks: present,
        missing: plan.missing,
        complete: plan.complete,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Stream one encrypted chunk. GET /api/files/:id/chunks/:index
   */
  static async downloadChunk(req, res, next) {
    try {
      const { id, index: rawIndex } = req.params;
      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }
      const manifest = loadChunkedManifest(file);
      if (file.status !== 'active') {
        throw new AppError('File is not available yet.', 409, 'UPLOAD_INCOMPLETE');
      }
      const allowed = await canAccessFile(req.user, file);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      assertFileEncryptionPolicy(file);
      if (file.deleteAt && new Date() > new Date(file.deleteAt)) {
        throw new AppError('File has been deleted', 410, 'GONE');
      }
      const index = parseChunkIndexParam(rawIndex);
      let expectedLen;
      try {
        expectedLen = chunked.expectedChunkLen(manifest, index);
      } catch (error) {
        throw new AppError(error.message, 400, 'VALIDATION_ERROR');
      }

      const chunkStream = await new Promise((resolve, reject) => {
        minioClient.getObject({
          Bucket: file.storageBucket || bucketName,
          Key: chunked.chunkObjectKey(file.storagePath, index),
        }, (err, dataStream) => {
          if (err) reject(err);
          else resolve(dataStream);
        });
      });

      res.set({
        'Content-Type': 'application/octet-stream',
        'Content-Length': expectedLen,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Loomed-Chunk-Index': String(index),
      });
      chunkStream.pipe(res);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Finalize a chunked upload once every chunk is stored.
   * POST /api/files/:id/chunks/complete
   */
  static async completeChunkedUpload(req, res, next) {
    try {
      const { id } = req.params;
      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }
      if (!canUploadToFile(req.user, file)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      const manifest = loadChunkedManifest(file);
      if (file.status === 'active') {
        res.json({ id: file.id, complete: true, chunks: manifest.totalChunks });
        return;
      }
      if (file.status !== 'uploading') {
        throw new AppError('Upload is closed.', 409, 'UPLOAD_CLOSED');
      }
      const objects = await listChunkObjects(file);
      const present = chunked.listPresentChunkIndexes(objects, file.storagePath);
      const plan = chunked.downloadPlan(manifest.totalChunks, present);
      if (!plan.complete) {
        res.status(409).json({
          id: file.id,
          complete: false,
          missing: plan.missing,
        });
        return;
      }
      await file.update({ status: 'active' });
      res.json({ id: file.id, complete: true, chunks: manifest.totalChunks });
    } catch (error) {
      next(error);
    }
  }

  /**
   * List files
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async list(req, res, next) {
    try {
      const { chatId, messageId, uploaderId, ownerType, ownerId, category, visibility, page = 1, limit = 20, search } = req.query;
      const offset = (page - 1) * limit;

      const where = {};
      if (process.env.E2E_REQUIRED === 'true') where.isEncrypted = true;

      if (chatId) where.chatId = chatId;
      if (messageId) where.messageId = messageId;
      if (uploaderId) where.uploaderId = uploaderId;
      if (ownerType) where.ownerType = ownerType;
      if (ownerId) where.ownerId = ownerId;
      if (category) where.category = category;
      if (visibility) where.visibility = visibility;
      if (search) {
        where.originalFilename = { [models.Sequelize.Op.iLike]: `%${search}%` };
      }

      // Non-admins: свои файлы, файлы своих профилей, public и файлы
      // чатов, к которым есть доступ. Общий 'shared' без чата больше
      // НЕ делает файл видимым всему серверу (изоляция гостей).
      if (req.user.role !== 'system_admin') {
        const accessibleChatIds = await getAccessibleChatIds(req.user);
        const ownerIds = [req.user.id, req.user.doctorId, req.user.patientId].filter(Boolean);
        const roleVisibleChatScopes = ['shared'];
        if (req.user.role === 'doctor') roleVisibleChatScopes.push('doctor_only');
        if (req.user.role === 'patient') roleVisibleChatScopes.push('patient_only');

        const visibleScopes = [
          { ownerId: ownerIds },
          { uploaderId: req.user.id },
          {
            chatId: { [models.Sequelize.Op.in]: accessibleChatIds },
            visibility: { [models.Sequelize.Op.in]: roleVisibleChatScopes },
          },
        ];
        if (process.env.E2E_REQUIRED !== 'true') {
          visibleScopes.push({ visibility: 'public' });
        }
        where[models.Sequelize.Op.or] = visibleScopes;
      }

      const files = await models.File.findAndCountAll({
        where,
        include: [
          { model: models.Chat, as: 'chat' },
          { model: models.Message, as: 'message' },
          { model: models.User, as: 'uploader' },
        ],
        order: [['createdAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: files.rows,
        pagination: {
          page,
          limit,
          total: files.count,
          totalPages: Math.ceil(files.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update file
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async update(req, res, next) {
    try {
      const { id } = req.params;
      const { description, tags, category, visibility, autoDelete, deleteAfterDays } = req.body;

      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }
      if (process.env.E2E_REQUIRED === 'true' && visibility === 'public') {
        throw new AppError('Public file visibility is disabled for E2E-protected medical files.', 400, 'PUBLIC_FILE_VISIBILITY_DISABLED');
      }

      // Check access (owner or system admin)
      if (req.user.role !== 'system_admin' && !isFileOwner(req.user, file)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const retention = parseFileRetention(
        Object.prototype.hasOwnProperty.call(req.body, 'autoDelete') ? autoDelete : file.autoDelete,
        deleteAfterDays ?? file.deleteAfterDays
      );
      assertAllowed(req.user.jurisdiction, 'file_retention', retention.autoDelete ? retention.deleteAfterDays : null);

      await file.update({
        description,
        tags,
        category,
        visibility,
        autoDelete: retention.autoDelete,
        deleteAfterDays: retention.deleteAfterDays,
        deleteAt: retention.deleteAt,
      });

      res.json(file);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete file
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async delete(req, res, next) {
    try {
      const { id } = req.params;

      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }

      // Check access (owner or system admin)
      if (req.user.role !== 'system_admin' && !isFileOwner(req.user, file)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Delete from MinIO
      const deleteParams = {
        Bucket: bucketName,
        Key: file.storagePath,
      };

      await new Promise((resolve, reject) => {
        minioClient.removeObject(deleteParams, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      if (chunked.isChunkedFile(file)) {
        await chunked.removeChunkObjects(minioClient, file.storageBucket || bucketName, file.storagePath);
      }

      // Delete from database
      await file.destroy();

      res.json({ message: 'File deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get file URL
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getUrl(req, res, next) {
    try {
      const { id } = req.params;

      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessFile(req.user, file);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      assertFileEncryptionPolicy(file);

      // Never expose raw MinIO object URLs. The private bucket is only
      // readable through this authenticated, per-file authorization route.
      res.json({ url: `/api/files/${id}/download` });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get file metadata
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getMetadata(req, res, next) {
    try {
      const { id } = req.params;

      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessFile(req.user, file);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      assertFileEncryptionPolicy(file);

      res.json({
        id: file.id,
        filename: file.filename,
        originalFilename: file.originalFilename,
        size: file.size,
        mimeType: file.mimeType,
        fileType: file.fileType,
        width: file.width,
        height: file.height,
        duration: file.duration,
        createdAt: file.createdAt,
        updatedAt: file.updatedAt,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get files by chat
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getByChat(req, res, next) {
    try {
      const { chatId } = req.params;
      const { page = 1, limit = 20, category, visibility } = req.query;
      const offset = (page - 1) * limit;

      const chat = await models.Chat.findByPk(chatId);
      if (!chat) {
        throw new AppError('Chat not found', 404, 'NOT_FOUND');
      }

      // Check access
      if (req.user.role !== 'system_admin') {
        if (req.user.id !== chat.doctorId && req.user.id !== chat.patientId) {
          const participant = await models.ChatParticipant.findOne({
            where: { chatId, userId: req.user.id },
          });
          if (!participant) {
            throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
          }
        }
      }

      const where = { chatId };
      if (category) where.category = category;
      if (visibility) where.visibility = visibility;

      const files = await models.File.findAndCountAll({
        where,
        include: [{ model: models.User, as: 'uploader' }],
        order: [['createdAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: files.rows,
        pagination: {
          page,
          limit,
          total: files.count,
          totalPages: Math.ceil(files.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get files by user
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getByUser(req, res, next) {
    try {
      const { userId } = req.params;
      const { page = 1, limit = 20, category, visibility } = req.query;
      const offset = (page - 1) * limit;

      const where = { ownerId: userId };
      if (category) where.category = category;
      if (visibility) where.visibility = visibility;

      // Check access
      if (req.user.role !== 'system_admin' && req.user.id !== userId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const files = await models.File.findAndCountAll({
        where,
        include: [{ model: models.User, as: 'uploader' }],
        order: [['createdAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: files.rows,
        pagination: {
          page,
          limit,
          total: files.count,
          totalPages: Math.ceil(files.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update medical file metadata (POST /:id/metadata).
   * fileMetadataSchema allows: patientId, appointmentId, diagnosis, notes.
   * appointmentId has no own column on files, so it is stored in the JSONB
   * metadata column together with diagnosis and notes.
   */
  static async updateMetadata(req, res, next) {
    try {
      const { id } = req.params;
      const { patientId, appointmentId, diagnosis, notes } = req.body;

      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }

      // Only the owner/uploader or a system admin may edit metadata
      if (req.user.role !== 'system_admin' && !isFileOwner(req.user, file)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const metadata = Object.assign({}, file.metadata || {});
      if (appointmentId !== undefined) metadata.appointmentId = appointmentId;
      if (diagnosis !== undefined) metadata.diagnosis = diagnosis;
      if (notes !== undefined) metadata.notes = notes;

      const updateData = { metadata };
      if (patientId !== undefined) updateData.patientId = patientId;

      await file.update(updateData);

      res.json(file);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get file preview (GET /:id/preview).
   * Streams images and PDFs inline with the same access rules as download.
   */
  static async getPreview(req, res, next) {
    try {
      const { id } = req.params;

      const file = await models.File.findByPk(id);
      if (!file) {
        throw new AppError('File not found', 404, 'NOT_FOUND');
      }

      const allowed = await canAccessFile(req.user, file);
      if (!allowed) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      assertFileEncryptionPolicy(file);

      if (file.deleteAt && new Date() > new Date(file.deleteAt)) {
        throw new AppError('File has been deleted', 410, 'GONE');
      }

      // Only passive raster formats and PDFs are previewable. SVG is deliberately
      // excluded because it can execute script when rendered inline on this origin.
      const previewableImageTypes = new Set([
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
      ]);
      if (file.mimeType !== 'application/pdf' && !previewableImageTypes.has(file.mimeType)) {
        throw new AppError('Preview not available for this file type', 415, 'UNSUPPORTED_MEDIA_TYPE');
      }

      const fileStream = await new Promise((resolve, reject) => {
        minioClient.getObject({ Bucket: bucketName, Key: file.storagePath }, (err, dataStream) => {
          if (err) reject(err);
          else resolve(dataStream);
        });
      });

      res.set({
        'Content-Type': file.mimeType || 'application/octet-stream',
        'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.originalFilename)}`,
        'Content-Length': file.size,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      fileStream.pipe(res);
    } catch (error) {
      next(error);
    }
  }

  /**
   * List files uploaded by a doctor (GET /doctor/:doctorId).
   * Access: the doctor themself, their clinic admin, or a system admin.
   */
  static async listByDoctor(req, res, next) {
    try {
      const { doctorId } = req.params;
      const { chatId, patientId, page = 1, limit = 20 } = req.query;
      const offset = (page - 1) * limit;

      const doctor = await models.Doctor.findByPk(doctorId);
      if (!doctor) {
        throw new AppError('Doctor not found', 404, 'NOT_FOUND');
      }

      if (req.user.role !== 'system_admin') {
        const isSelf = doctor.userId === req.user.id ||
          String(req.user.doctorId || '') === String(doctorId);
        const isClinicAdmin = req.user.role === 'clinic_admin' &&
          String(req.user.clinicId || '') === String(doctor.clinicId);
        if (!isSelf && !isClinicAdmin) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
      }

      const where = { ownerType: 'doctor', ownerId: doctorId };
      if (process.env.E2E_REQUIRED === 'true') where.isEncrypted = true;
      if (chatId) where.chatId = chatId;
      if (patientId) where.patientId = patientId;

      const files = await models.File.findAndCountAll({
        where,
        include: [{ model: models.User, as: 'uploader' }],
        order: [['createdAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: files.rows,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: files.count,
          totalPages: Math.ceil(files.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * List files of a patient (GET /patient/:patientId).
   * Access: the patient themself, doctors, clinic admins, or a system admin
   * (medical context: treating staff may access patient files).
   */
  static async listByPatient(req, res, next) {
    try {
      const { patientId } = req.params;
      const { chatId, page = 1, limit = 20 } = req.query;
      const offset = (page - 1) * limit;

      const patient = await models.Patient.findByPk(patientId);
      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      const where = { ownerType: 'patient', ownerId: patientId };
      if (req.user.role === 'patient') {
        const isSelf = patient.userId === req.user.id ||
          String(req.user.patientId || '') === String(patientId);
        if (!isSelf) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        if (chatId) where.chatId = chatId;
      } else if (req.user.role === 'doctor' || req.user.role === 'clinic_admin') {
        let doctorIds = [];
        if (req.user.role === 'doctor') {
          if (!req.user.doctorId) {
            throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
          }
          doctorIds = [req.user.doctorId];
        } else {
          if (!req.user.clinicId) {
            throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
          }
          const doctors = await models.Doctor.findAll({
            where: { clinicId: req.user.clinicId },
            attributes: ['id'],
          });
          doctorIds = doctors.map((doctor) => doctor.id);
        }

        if (doctorIds.length === 0) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }

        // Staff may list only files attached to chats they actually serve.
        const chats = await models.Chat.findAll({
          where: {
            patientId,
            doctorId: { [models.Sequelize.Op.in]: doctorIds },
          },
          attributes: ['id'],
        });
        const accessibleChatIds = chats.map((chat) => chat.id);
        if (accessibleChatIds.length === 0 || (chatId && !accessibleChatIds.includes(chatId))) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        where.chatId = chatId || { [models.Sequelize.Op.in]: accessibleChatIds };
        where.visibility = req.user.role === 'doctor'
          ? { [models.Sequelize.Op.in]: ['shared', 'doctor_only'] }
          : { [models.Sequelize.Op.in]: ['shared'] };
      } else if (req.user.role === 'system_admin') {
        if (chatId) where.chatId = chatId;
      } else {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      if (process.env.E2E_REQUIRED === 'true') where.isEncrypted = true;

      const files = await models.File.findAndCountAll({
        where,
        include: [{ model: models.User, as: 'uploader' }],
        order: [['createdAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: files.rows,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: files.count,
          totalPages: Math.ceil(files.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Clean up expired files
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async cleanupExpired(req, res, next) {
    try {
      // Only system admin can run cleanup
      if (req.user.role !== 'system_admin') {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Find expired files
      const now = new Date();
      const expiredFiles = await models.File.findAll({
        where: {
          deleteAt: { [models.Sequelize.Op.lte]: now },
          status: 'active',
        },
      });

      let deletedCount = 0;

      for (const file of expiredFiles) {
        try {
          // Delete from MinIO
          const deleteParams = {
            Bucket: bucketName,
            Key: file.storagePath,
          };

          await new Promise((resolve, reject) => {
            minioClient.removeObject(deleteParams, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
          if (chunked.isChunkedFile(file)) {
            await chunked.removeChunkObjects(minioClient, bucketName, file.storagePath);
          }

          // Delete from database
          await file.destroy();
          deletedCount++;
        } catch (error) {
          console.error(`Error deleting file ${file.id}:`, error.message);
        }
      }

      res.json({
        message: `Cleanup completed. Deleted ${deletedCount} expired files.`,
        deletedCount,
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = FileController;

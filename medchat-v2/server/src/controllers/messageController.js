/**
 * Message Controller
 * Handles message-related operations
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const CryptoService = require('../services/cryptoService');
const { canAccessChat, getAccessibleChatIds } = require('../utils/chatAccess');
const { parseMessageWindow, applyMessageWindow, encodeCursor } = require('../utils/messageCursor');
const { isLegacyServerCryptoEnabled } = require('../utils/legacyServerCrypto');

class MessageController {
  /**
   * Get message by ID
   */
  static async getById(req, res, next) {
    try {
      const { id } = req.params;

      const message = await models.Message.findByPk(id, {
        include: [
          { model: models.Chat, as: 'chat' },
          { model: models.User, as: 'sender', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
          { model: models.User, as: 'receiver', attributes: ['id', 'firstName', 'lastName', 'avatar'] },
          { model: models.File, as: 'files' },
          { model: models.Message, as: 'replyTo' },
        ],
      });

      if (!message) {
        throw new AppError('Message not found', 404, 'NOT_FOUND');
      }

      // Check access to the chat the message belongs to
      if (req.user.role !== 'system_admin') {
        const allowed = await canAccessChat(req.user, message.chat);
        if (!allowed && req.user.id !== message.senderId && req.user.id !== message.receiverId) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
      }

      res.json(message);
    } catch (error) {
      next(error);
    }
  }

  /**
   * List messages in chat
   */
  static async list(req, res, next) {
    try {
      const { chatId } = req.params;
      // Длинные чаты: keyset-курсор (createdAt+id) и совместимые page/limit.
      // Единая семантика с ChatController.getMessages.
      const { type } = req.query;
      const window = parseMessageWindow(req.query);
      const Op = models.Sequelize.Op;

      const chat = await models.Chat.findByPk(chatId);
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

      const where = { chatId };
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

      res.json({ data: ordered, pagination });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update message
   */
  static async update(req, res, next) {
    try {
      const { id } = req.params;
      const { content, metadata } = req.body;

      const message = await models.Message.findByPk(id);
      if (!message) {
        throw new AppError('Message not found', 404, 'NOT_FOUND');
      }

      // Check access (sender or system admin)
      if (req.user.role !== 'system_admin' && req.user.id !== message.senderId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Check if message can be edited (within 5 minutes)
      const now = new Date();
      const createdAt = new Date(message.createdAt);
      const diffMinutes = (now - createdAt) / (1000 * 60);

      if (diffMinutes > 5) {
        throw new AppError('Message cannot be edited after 5 minutes', 400, 'VALIDATION_ERROR');
      }

      await message.update({ content, metadata });

      res.json(message);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete message
   */
  static async delete(req, res, next) {
    try {
      const { id } = req.params;
      const { reason } = req.body;

      const message = await models.Message.findByPk(id);
      if (!message) {
        throw new AppError('Message not found', 404, 'NOT_FOUND');
      }

      // Check access (sender, receiver, or system admin)
      if (req.user.role !== 'system_admin' &&
          req.user.id !== message.senderId &&
          req.user.id !== message.receiverId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Soft delete
      await message.update({
        status: 'deleted',
        content: '[Message deleted]',
      });

      res.json({ message: 'Message deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Mark message as read
   */
  static async markAsRead(req, res, next) {
    try {
      const { id } = req.params;
      const userId = req.user.id;

      const message = await models.Message.findByPk(id);
      if (!message) {
        throw new AppError('Message not found', 404, 'NOT_FOUND');
      }

      if (req.user.role !== 'system_admin') {
        const chat = await models.Chat.findByPk(message.chatId);
        const allowed = await canAccessChat(req.user, chat);
        if (!allowed) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
      }

      // Mark as read
      const readBy = message.readBy || [];
      if (!readBy.includes(userId)) {
        readBy.push(userId);
        await message.update({ readBy, status: 'read' });
      }

      res.json({ message: 'Message marked as read successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Mark multiple messages as read
   */
  static async markMultipleAsRead(req, res, next) {
    try {
      const { messageIds } = req.body;
      const userId = req.user.id;

      if (!messageIds || messageIds.length === 0) {
        throw new AppError('Message IDs are required', 400, 'VALIDATION_ERROR');
      }

      // Security: only messages addressed to this user can be marked read
      await models.Message.update(
        {
          readBy: models.Sequelize.fn('array_append', models.Sequelize.col('read_by'), userId),
          status: 'read',
        },
        { where: { id: messageIds, receiverId: userId } }
      );

      res.json({ message: 'Messages marked as read successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get unread messages count
   */
  static async getUnreadCount(req, res, next) {
    try {
      const userId = req.user.id;

      // Chats the user can access (participants + own doctor/patient chats)
      const chatIds = await getAccessibleChatIds(req.user);

      if (!chatIds.length) {
        return res.json({ unreadCount: 0 });
      }

      const unreadCount = await models.Message.count({
        where: {
          chatId: chatIds,
          senderId: { [models.Sequelize.Op.ne]: userId },
          status: { [models.Sequelize.Op.ne]: 'deleted' },
          // NOT (read_by @> [userId]). Op.notContains emits "read_by NOT @>"
          // which is invalid PostgreSQL syntax (500 on every call).
          [models.Sequelize.Op.not]: [
            { readBy: { [models.Sequelize.Op.contains]: [userId] } },
          ],
        },
      });

      res.json({ unreadCount });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Search messages: Op.iLike '%query%' по content. Ускоряется GIN-индексом
   * pg_trgm (messages_content_trgm_idx, gin_trgm_ops; создаётся seed-скриптом,
   * см. src/seeds/testData.js). Честно: E2E-сообщения (content='') не ищутся -
   * plaintext у сервера отсутствует.
   */
  static async search(req, res, next) {
    try {
      const { chatId, query, page = 1, limit = 20 } = req.query;
      const offset = (page - 1) * limit;

      if (!query || query.length < 2) {
        throw new AppError('Search query must be at least 2 characters long', 400, 'VALIDATION_ERROR');
      }

      const where = {
        content: { [models.Sequelize.Op.iLike]: `%${query}%` },
        status: { [models.Sequelize.Op.ne]: 'deleted' },
      };

      if (chatId) {
        where.chatId = chatId;

        // Check access to chat
        const chat = await models.Chat.findByPk(chatId);
        if (!chat) {
          throw new AppError('Chat not found', 404, 'NOT_FOUND');
        }
        const allowed = await canAccessChat(req.user, chat);
        if (!allowed) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
      } else {
        // Search in all chats the user can access
        const chatIds = await getAccessibleChatIds(req.user);
        if (!chatIds.length) {
          return res.json({
            data: [],
            pagination: { page, limit, total: 0, totalPages: 0 },
          });
        }
        where.chatId = chatIds;
      }

      const messages = await models.Message.findAndCountAll({
        where,
        include: [
          { model: models.Chat, as: 'chat' },
          { model: models.User, as: 'sender', attributes: ['id', 'firstName', 'lastName'] },
        ],
        order: [['createdAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: messages.rows,
        pagination: {
          page,
          limit,
          total: messages.count,
          totalPages: Math.ceil(messages.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get message attachments
   */
  static async getAttachments(req, res, next) {
    try {
      const { id } = req.params;

      const message = await models.Message.findByPk(id, {
        include: [{ model: models.File, as: 'files' }],
      });

      if (!message) {
        throw new AppError('Message not found', 404, 'NOT_FOUND');
      }

      if (req.user.role !== 'system_admin') {
        if (req.user.id !== message.senderId && req.user.id !== message.receiverId) {
          const chat = await models.Chat.findByPk(message.chatId);
          const allowed = await canAccessChat(req.user, chat);
          if (!allowed) {
            throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
          }
        }
      }

      res.json(message.files);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Encrypt message for sending (LEGACY, server-side crypto).
   *
   * Disabled by default (410 LEGACY_CRYPTO_DISABLED): clients encrypt locally
   * and the server must never hold a private key. When an operator enables the
   * migration window (LEGACY_SERVER_CRYPTO_ENABLED=true) the caller has to pass
   * its own private key per call; it is used once and never stored or logged.
   * The server-held key column is dead weight and is deliberately never read.
   */
  static async encryptMessage(req, res, next) {
    try {
      if (!isLegacyServerCryptoEnabled()) {
        throw new AppError(
          'Server-side encryption is disabled. Encrypt on the client; the server is a relay and holds no private keys.',
          410,
          'LEGACY_CRYPTO_DISABLED'
        );
      }

      const { message, receiverPublicKey, senderPrivateKey } = req.body || {};

      if (!message || !receiverPublicKey || !senderPrivateKey) {
        throw new AppError(
          'Message, receiver public key and senderPrivateKey are required. The server never falls back to a stored private key.',
          400,
          'VALIDATION_ERROR'
        );
      }

      const encrypted = CryptoService.createEncryptedMessagePackage(
        message,
        senderPrivateKey,
        receiverPublicKey
      );

      res.json(encrypted);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Decrypt message (LEGACY, server-side crypto).
   *
   * Disabled by default for the same reason as encryptMessage: a server that
   * can decrypt is not an end-to-end encrypted relay. Enabling it is an
   * explicit operator decision; the caller supplies its own key per call.
   */
  static async decryptMessage(req, res, next) {
    try {
      if (!isLegacyServerCryptoEnabled()) {
        throw new AppError(
          'Server-side decryption is disabled. Decrypt on the client; the server is a relay and holds no private keys.',
          410,
          'LEGACY_CRYPTO_DISABLED'
        );
      }

      const { encryptedMessage, senderPublicKey, receiverPrivateKey } = req.body || {};

      if (!encryptedMessage || !senderPublicKey || !receiverPrivateKey) {
        throw new AppError(
          'Encrypted message, sender public key and receiverPrivateKey are required. The server never falls back to a stored private key.',
          400,
          'VALIDATION_ERROR'
        );
      }

      const decrypted = CryptoService.decryptMessagePackage(
        encryptedMessage,
        receiverPrivateKey,
        senderPublicKey
      );

      res.json({ message: decrypted });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Flag message
   */
  static async flag(req, res, next) {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      const userId = req.user.id;

      const message = await models.Message.findByPk(id);
      if (!message) {
        throw new AppError('Message not found', 404, 'NOT_FOUND');
      }

      if (req.user.role !== 'system_admin') {
        if (req.user.id !== message.senderId && req.user.id !== message.receiverId) {
          const chat = await models.Chat.findByPk(message.chatId);
          const allowed = await canAccessChat(req.user, chat);
          if (!allowed) {
            throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
          }
        }
      }

      await message.update({
        isFlagged: true,
        flagReason: reason,
        flaggedBy: userId,
        flaggedAt: new Date(),
      });

      res.json({ message: 'Message flagged successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get flagged messages (admin only)
   */
  static async getFlagged(req, res, next) {
    try {
      const { page = 1, limit = 20 } = req.query;
      const offset = (page - 1) * limit;

      if (req.user.role !== 'system_admin') {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const messages = await models.Message.findAndCountAll({
        where: { isFlagged: true },
        include: [
          { model: models.Chat, as: 'chat' },
          { model: models.User, as: 'sender', attributes: ['id', 'firstName', 'lastName'] },
        ],
        order: [['flaggedAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: messages.rows,
        pagination: {
          page,
          limit,
          total: messages.count,
          totalPages: Math.ceil(messages.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = MessageController;

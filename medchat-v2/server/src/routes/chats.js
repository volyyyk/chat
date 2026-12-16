/**
 * Chat Routes
 */

const express = require('express');
const router = express.Router();
const ChatController = require('../controllers/chatController');
const KeyController = require('../controllers/keysController');
const { claimOlmKeySchema } = require('../validators/key');
const { validate } = require('../middleware/validation');
const { authenticate, authorize, isDoctor, isPatient } = require('../middleware/auth');
const {
  createChatSchema,
  createGroupChatSchema,
  updateChatSchema,
  listChatSchema,
  chatSettingsSchema,
  markChatAsReadSchema,
  messageStatusSchema,
} = require('../validators/chat');

// All routes require authentication
router.use(authenticate());

// Clients may address a chat by its public chatId (CHAT_xxx / test-chat-xxx)
// instead of the UUID; resolve it once here so every :id handler (findByPk) works.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.param('id', async (req, res, next, value) => {
  if (UUID_RE.test(value)) return next();
  try {
    const models = require('../models');
    const chat = await models.Chat.findOne({ where: { chatId: value }, attributes: ['id'] });
    if (chat) req.params.id = chat.id;
    next();
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /api/chats:
 *   post:
 *     summary: Create new chat
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateChatRequest'
 *     responses:
 *       201:
 *         description: Chat created successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Chat'
 */
router.post('/', validate(createChatSchema), ChatController.create);

/**
 * @swagger
 * /api/chats/group:
 *   post:
 *     summary: Create MLS group chat
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 */
router.post('/group', validate(createGroupChatSchema), ChatController.createGroup);

/**
 * @swagger
 * /api/chats:
 *   get:
 *     summary: List chats
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 20
 *       - in: query
 *         name: doctorId
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: patientId
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: clinicId
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *           enum: [individual, group, consultation, followup]
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [active, archived, closed, blocked, deleted]
 *       - in: query
 *         name: priority
 *         schema:
 *           type: string
 *           enum: [low, normal, high, urgent]
 *       - in: query
 *         name: search
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: List of chats
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Chat'
 *                 pagination:
 *                   $ref: '#/components/schemas/Pagination'
 */
router.get('/', validate(listChatSchema, 'query'), ChatController.list);

/**
 * @swagger
 * /api/chats/{id}:
 *   get:
 *     summary: Get chat by ID
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Chat details
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Chat'
 */
router.get('/:id', ChatController.getById);

/**
 * @swagger
 * /api/chats/{id}:
 *   put:
 *     summary: Update chat
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/UpdateChatRequest'
 *     responses:
 *       200:
 *         description: Chat updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Chat'
 */
router.put('/:id', validate(updateChatSchema), ChatController.update);

/**
 * @swagger
 * /api/chats/{id}:
 *   delete:
 *     summary: Delete chat
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Chat deleted successfully
 */
router.delete('/:id', ChatController.delete);

/**
 * @swagger
 * /api/chats/{id}/messages:
 *   get:
 *     summary: Get chat messages
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *           default: 1
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *       - in: query
 *         name: before
 *         description: ISO-8601 createdAt курсора (самое старое загруженное сообщение)
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: after
 *         description: ISO-8601 createdAt курсора (самое старое загруженное сообщение)
 *         schema:
 *           type: string
 *           format: date-time
 *       - in: query
 *         name: type
 *         schema:
 *           type: string
 *           enum: [text, image, video, audio, file, system, payment, prescription, appointment, reminder]
 *     responses:
 *       200:
 *         description: List of messages
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Message'
 *                 pagination:
 *                   $ref: '#/components/schemas/Pagination'
 */
router.get('/:id/messages', ChatController.getMessages);

/**
 * @openapi
 * /api/chats/{id}/message-status:
 *   post:
 *     tags: [Chats]
 *     summary: Реальные статусы сообщений (доставка, прочтение, ожидающее удаление)
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [messageIds]
 *             properties:
 *               messageIds:
 *                 type: array
 *                 maxItems: 200
 *                 items:
 *                   type: string
 *                   format: uuid
 *     responses:
 *       200:
 *         description: Статусы запрошенных сообщений
 *       403:
 *         description: Пользователь не участник чата
 */
router.post('/:id/message-status', validate(messageStatusSchema), ChatController.messageStatuses);

/**
 * @swagger
 * /api/chats/{id}/messages:
 *   post:
 *     summary: Send message to chat
 *     description: >
 *       If 'envelope' is provided the message is end-to-end encrypted on the
 *       sender's device and 'content' must be empty; the server stores only
 *       the ciphertext envelope (see E2E contract in docs/readme_for_AI.md).
 *       Supported envelope algorithms: 'x25519-box' ({v, alg, epk, nonce, boxes})
 *       and 'olm-v1' ({v, alg, from, boxes, types}; types maps userId to the
 *       olm message type 0|1 and must have the same keys as boxes). The
 *       envelope must contain a box for the sender. Server only relays ciphertext.
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/CreateMessageRequest'
 *     responses:
 *       201:
 *         description: Message sent successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Message'
 */
router.post('/:id/messages', ChatController.sendMessage);

/**
 * @swagger
 * /api/chats/{id}/read:
 *   post:
 *     summary: Mark chat messages as read
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/MarkChatAsReadRequest'
 *     responses:
 *       200:
 *         description: Messages marked as read successfully
 */
router.post('/:id/read', validate(markChatAsReadSchema), ChatController.markAsRead);

/**
 * @swagger
 * /api/chats/{id}/participants:
 *   get:
 *     summary: Get chat participants
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: List of participants
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 $ref: '#/components/schemas/ChatParticipant'
 */
router.get('/:id/participants', ChatController.getParticipants);

/**
 * @swagger
 * /api/chats/{id}/keys:
 *   get:
 *     summary: Get E2E public keys of chat participants (active devices only)
 *     description: >
 *       Returns the X25519 public keys registered by the participants of this
 *       chat so the sender can encrypt the message content directly to each
 *       recipient. Requires chat access; private keys never leave devices.
 *     tags: [Chats, E2E Keys]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: List of participant public keys
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       userId:
 *                         type: string
 *                         format: uuid
 *                       keyId:
 *                         type: string
 *                       publicKey:
 *                         type: string
 *                       algorithm:
 *                         type: string
 *                       deviceName:
 *                         type: string
 *                       lastSeenAt:
 *                         type: string
 *                         format: date-time
 */
router.get('/:id/keys', KeyController.getChatKeys);

/**
 * @swagger
 * /api/chats/{id}/olm-claim:
 *   post:
 *     summary: Claim one one-time key of a chat participant's Olm device (prototype)
 *     tags: [E2E Keys]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Identity key and one single-use one-time key
 *       409:
 *         description: No one-time keys left
 */
router.post('/:id/olm-claim', validate(claimOlmKeySchema), KeyController.claimOlmKey);

/**
 * @swagger
 * /api/chats/by-chatid/{chatId}:
 *   get:
 *     summary: Get chat by chatId (for QR code)
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: chatId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Chat details
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Chat'
 */
router.get('/by-chatid/:chatId', ChatController.getByChatId);

/**
 * @swagger
 * /api/chats/{id}/qrcode:
 *   get:
 *     summary: Generate QR code for chat
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: QR code data
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 qrData:
 *                   type: object
 *                 chatId:
 *                   type: string
 *                 deepLink:
 *                   type: string
 */
router.get('/:id/qrcode', isDoctor(), ChatController.generateQRCode);

/**
 * @swagger
 * /api/chats/invites:
 *   post:
 *     summary: Создать QR-приглашение для пациента (гостевой вход без регистрации)
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               expiresInDays:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 90
 *                 default: 7
 *     responses:
 *       201:
 *         description: Одноразовый инвайт: ссылка + QR-картинка (data URL)
 */
router.post('/invites', isDoctor(), ChatController.createInvite);

/**
 * @swagger
 * /api/chats/{id}/merge:
 *   post:
 *     summary: Слить чат-источник с текущим (врач, история гостевых входов в один чат)
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [sourceChatId]
 *             properties:
 *               sourceChatId:
 *                 type: string
 *                 format: uuid
 *     responses:
 *       200:
 *         description: Сообщения и файлы перенесены, источник закрыт
 *       403:
 *         description: Оба чата должны принадлежать врачу
 *       404:
 *         description: Чат не найден
 */
router.post('/:id/merge', isDoctor(), ChatController.merge);

/**
 * @swagger
 * /api/chats/{id}/settings:
 *   get:
 *     summary: Get chat settings
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     responses:
 *       200:
 *         description: Chat settings
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 */
router.get('/:id/settings', ChatController.getSettings);

/**
 * @swagger
 * /api/chats/{id}/settings:
 *   put:
 *     summary: Update chat settings
 *     tags: [Chats]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ChatSettingsRequest'
 *     responses:
 *       200:
 *         description: Settings updated successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Chat'
 */
router.put('/:id/settings', validate(chatSettingsSchema), ChatController.updateSettings);

module.exports = router;

/**
 * E2E Key Routes
 * Public key registry for end-to-end encrypted messages.
 */

const express = require('express');
const router = express.Router();
const KeyController = require('../controllers/keysController');
const KeyBackupController = require('../controllers/keyBackupController');
const { validate } = require('../middleware/validation');
const { authenticate } = require('../middleware/auth');
const {
  registerKeySchema,
  uploadOlmKeysSchema,
  keyBackupSchema,
  keyBackupParamsSchema,
  verifyDeviceSchema,
} = require('../validators/key');

// All key routes require authentication
router.use(authenticate());

/**
 * @swagger
 * /api/keys:
 *   post:
 *     summary: Register or rotate the caller's E2E public key (device keyId)
 *     tags: [E2E Keys]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [keyId, publicKey]
 *             properties:
 *               keyId:
 *                 type: string
 *                 maxLength: 64
 *                 description: Stable device/installation label
 *               publicKey:
 *                 type: string
 *                 description: Base64-encoded 32-byte X25519 public key
 *               algorithm:
 *                 type: string
 *                 enum: [x25519-box]
 *               deviceName:
 *                 type: string
 *     responses:
 *       201:
 *         description: Key registered
 *       200:
 *         description: Existing key rotated
 */
router.post('/', validate(registerKeySchema), KeyController.registerKey);

/**
 * @swagger
 * /api/keys:
 *   get:
 *     summary: List the caller's own registered keys
 *     tags: [E2E Keys]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of keys
 */
router.get('/', KeyController.listMyKeys);

/**
 * @swagger
 * /api/keys/{keyId}:
 *   delete:
 *     summary: Deactivate one of the caller's keys (device lost/replaced)
 *     tags: [E2E Keys]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: keyId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Key deactivated
 */
/**
 * @swagger
 * /api/keys/olm:
 *   post:
 *     summary: Upload the caller's Olm identity key and one-time keys (prototype)
 *     tags: [E2E Keys]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       201:
 *         description: Device registered
 *       200:
 *         description: One-time keys added
 */
router.post('/olm', validate(uploadOlmKeysSchema), KeyController.uploadOlmKeys);
/**
 * @swagger
 * /api/keys/olm/{keyId}/otk-count:
 *   get:
 *     summary: Unclaimed one-time keys left for the caller's Olm device
 *     tags: [E2E Keys]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: availableOneTimeKeys
 *       404:
 *         description: Olm device not found
 */
router.get('/olm/:keyId/otk-count', KeyController.olmKeyCount);

/**
 * Encrypted key backup: move the E2E identity to a new device. The server
 * stores only the passphrase-encrypted blob (AES-256-GCM) with its salt,
 * nonce and KDF parameters.
 */
router.put(
  '/backup/:keyId',
  validate(keyBackupParamsSchema, 'params'),
  validate(keyBackupSchema),
  KeyBackupController.putBackup
);
router.get('/backup', KeyBackupController.listBackups);
router.get(
  '/backup/:keyId',
  validate(keyBackupParamsSchema, 'params'),
  KeyBackupController.getBackup
);
router.delete(
  '/backup/:keyId',
  validate(keyBackupParamsSchema, 'params'),
  KeyBackupController.deleteBackup
);

router.delete('/:keyId', KeyController.deactivateKey);

/**
 * Safety-number confirmations. A user records that they compared safety
 * numbers with a peer device; the list is private to that user.
 */
router.post('/verifications', validate(verifyDeviceSchema), KeyController.verifyDevice);
router.get('/verifications', KeyController.listVerifications);
router.delete('/verifications/:targetKeyId', KeyController.revokeVerification);

module.exports = router;

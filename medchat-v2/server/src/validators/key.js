/**
 * E2E Key Validators
 */

const Joi = require('joi');

// Base64 string of exactly 32 bytes (X25519 public key)
const base64PublicKey = Joi.string()
  .base64({ paddingRequired: false })
  .min(43)
  .max(44)
  .required();

// Optional Ed25519 signing key published with the device record (32 bytes):
// proof material for v3 envelopes and tombstone signatures. The controller
// re-checks the decoded length; here base64 shape is enough.
const base64SigningKey = Joi.string()
  .base64({ paddingRequired: false })
  .min(43)
  .max(44)
  .optional()
  .allow(null);

// Optional hybrid PQ key: X25519 (32 bytes) ‖ ML-KEM-768 encapsulation key
// (1184 bytes), base64 of exactly 1216 bytes (1622 chars unpadded).
const base64PqPublicKey = Joi.string()
  .base64({ paddingRequired: false })
  .min(1622)
  .max(1624)
  .optional()
  .allow(null, '');

const registerKeySchema = Joi.object({
  keyId: Joi.string().min(8).max(64).required(),
  publicKey: base64PublicKey,
  algorithm: Joi.string().valid('x25519-box').default('x25519-box'),
  deviceName: Joi.string().max(100).optional().allow(null, ''),
  signingPublicKey: base64SigningKey,
  pqPublicKey: base64PqPublicKey,
});

const olmKey = Joi.string().base64({ paddingRequired: false }).min(43).max(44);

// Olm device upload: identity key plus a batch of one-time keys
const uploadOlmKeysSchema = Joi.object({
  keyId: Joi.string().min(8).max(64).required(),
  identityKey: olmKey.required(),
  oneTimeKeys: Joi.array().items(olmKey).min(1).max(100).required(),
  deviceName: Joi.string().max(100).optional().allow(null, ''),
});

const claimOlmKeySchema = Joi.object({
  userId: Joi.string().uuid().required(),
  keyId: Joi.string().min(8).max(64).required(),
  claimId: Joi.string().pattern(/^[0-9a-f]{32}$/).required(),
});

// Encrypted key backup: opaque blob plus the parameters needed to decrypt it.
// Limits keep a backup small enough for TEXT storage and one request.
const MAX_BACKUP_BYTES = 64 * 1024;
const MIN_BACKUP_BYTES = 16; // AES-GCM tag only, anything shorter is malformed

const base64Bytes = (min, max) =>
  Joi.string()
    .base64({ paddingRequired: false })
    .custom((value, helpers) => {
      const size = Buffer.from(value, 'base64').length;
      if (size < min || size > max) return helpers.error('any.invalid');
      return value;
    });

const keyBackupSchema = Joi.object({
  version: Joi.number().integer().valid(1).default(1),
  kdf: Joi.string().valid('PBKDF2-SHA256').required(),
  iterations: Joi.number().integer().min(600000).max(10000000).required(),
  salt: base64Bytes(16, 32).required(),
  nonce: base64Bytes(12, 12).required(),
  ciphertext: base64Bytes(MIN_BACKUP_BYTES, MAX_BACKUP_BYTES).required(),
});

const keyBackupParamsSchema = Joi.object({
  keyId: Joi.string().min(8).max(64).required(),
});

// Out-of-band confirmation of a peer device (safety numbers / QR).
// The number is what the user compared on screen: digits and spaces only.
const verifyDeviceSchema = Joi.object({
  keyId: Joi.string().min(8).max(64).required(),
  targetKeyId: Joi.string().min(8).max(64).required(),
  safetyNumber: Joi.string()
    .pattern(/^[0-9 ]{12,120}$/)
    .required(),
  method: Joi.string().valid('qr', 'numeric', 'manual').default('manual'),
});

module.exports = {
  registerKeySchema,
  uploadOlmKeysSchema,
  claimOlmKeySchema,
  keyBackupSchema,
  keyBackupParamsSchema,
  verifyDeviceSchema,
  MAX_BACKUP_BYTES,
  MIN_BACKUP_BYTES,
};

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

const registerKeySchema = Joi.object({
  keyId: Joi.string().min(8).max(64).required(),
  publicKey: base64PublicKey,
  algorithm: Joi.string().valid('x25519-box').default('x25519-box'),
  deviceName: Joi.string().max(100).optional().allow(null, ''),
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

module.exports = {
  registerKeySchema,
  uploadOlmKeysSchema,
  claimOlmKeySchema,
};

'use strict';

/**
 * Signatures for "delete for both" tombstone commands (format MCT1).
 *
 * A tombstone is the only instruction that can make a device destroy its
 * local copy, so it must not be forgeable by anyone who can reach the API.
 * The command is signed by the initiator's device with the same Ed25519
 * signing key the device already registered for envelope v2/v3
 * (`UserKey.signingPublicKey`) — no new algorithm, no new key material.
 *
 * Canonical form: the fields below, newline-joined, UTF-8 encoded. Every
 * field is validated server-side, so tampering with any of them breaks the
 * signature:
 *   version, commandId, messageId, chatId, initiatorUserId,
 *   initiatorDeviceKeyId, scope, targets, createdAt, expiresAt
 *
 * `targets` is the literal rule, not a list: the server always derives the
 * addressed devices itself (the same addressing the relay uses), so a client
 * cannot nominate extra or foreign devices, and a device registered after
 * signing still gets its tombstone.
 */

const crypto = require('crypto');

const FORMAT = 'MCT1';
const SCOPE_EVERYWHERE = 'everywhere';
const TARGETS_RULE = 'server-derived';
/** Commands older than this are rejected; a replayed one cannot be re-signed. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Canonical bytes the signature covers.
 * @param {object} fields
 * @param {string} fields.commandId
 * @param {string} fields.messageId
 * @param {string} fields.chatId
 * @param {string} fields.initiatorUserId
 * @param {string} fields.initiatorDeviceKeyId
 * @param {string} [fields.scope] only 'everywhere' exists
 * @param {string} [fields.targets] only the server-derived rule exists
 * @param {Date|number|string} fields.createdAt
 * @param {Date|number|string} fields.expiresAt
 * @returns {Buffer}
 */
function canonicalTombstoneBytes(fields) {
  const createdAt = new Date(fields.createdAt).toISOString();
  const expiresAt = new Date(fields.expiresAt).toISOString();
  const lines = [
    FORMAT,
    String(fields.commandId),
    String(fields.messageId),
    String(fields.chatId),
    String(fields.initiatorUserId),
    String(fields.initiatorDeviceKeyId),
    String(fields.scope),
    String(fields.targets),
    createdAt,
    expiresAt,
  ];
  return Buffer.from(lines.join('\n'), 'utf8');
}

function ed25519PublicKey(raw32) {
  return crypto.createPublicKey({
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(raw32)]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Verify a base64 signature over the canonical bytes against the raw 32-byte
 * Ed25519 public key registered for the device.
 * @returns {boolean}
 */
function verifyTombstoneSignature(fields, signatureBase64, signingPublicKeyBase64) {
  if (typeof signatureBase64 !== 'string' || typeof signingPublicKeyBase64 !== 'string') {
    return false;
  }
  let signature;
  let rawKey;
  try {
    signature = Buffer.from(signatureBase64, 'base64');
    rawKey = Buffer.from(signingPublicKeyBase64, 'base64');
  } catch {
    return false;
  }
  if (signature.length !== 64 || rawKey.length !== 32) return false;
  try {
    return crypto.verify(
      null,
      canonicalTombstoneBytes(fields),
      ed25519PublicKey(rawKey),
      signature
    );
  } catch {
    return false;
  }
}

/**
 * Client-side signing (used by tests; browsers and the mobile app sign with
 * @noble/curves instead). Accepts a 32-byte Ed25519 seed as a Buffer.
 * @returns {string} base64 signature
 */
function signTombstone(fields, signingSecretKey32) {
  const seed = Buffer.isBuffer(signingSecretKey32)
    ? signingSecretKey32
    : Buffer.from(signingSecretKey32);
  if (seed.length !== 32) throw new TypeError('Ed25519 seed must be 32 bytes');
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  return crypto.sign(null, canonicalTombstoneBytes(fields), privateKey).toString('base64');
}

/**
 * Structural + freshness validation, independent of the signature. Returns the
 * error message or null when the fields are usable.
 *
 * `checkSkew` is off only when re-checking an already stored command: a repeat
 * may arrive long after the original, but its TTL still has to hold.
 */
function validateTombstoneFields(fields, { now = new Date(), ttlMs, checkSkew = true } = {}) {
  if (!fields || typeof fields !== 'object') return 'signature fields are missing';
  if (!UUID_RE.test(String(fields.commandId || ''))) return 'commandId is not a UUID';
  if (!UUID_RE.test(String(fields.messageId || ''))) return 'messageId is not a UUID';
  if (!UUID_RE.test(String(fields.chatId || ''))) return 'chatId is not a UUID';
  if (!UUID_RE.test(String(fields.initiatorUserId || ''))) return 'initiatorUserId is not a UUID';
  if (!KEY_ID_RE.test(String(fields.initiatorDeviceKeyId || ''))) {
    return 'initiatorDeviceKeyId is malformed';
  }
  if (fields.scope !== SCOPE_EVERYWHERE) return 'unknown scope';
  if (fields.targets !== TARGETS_RULE) return 'unknown targets rule';

  const createdAt = new Date(fields.createdAt);
  const expiresAt = new Date(fields.expiresAt);
  if (Number.isNaN(createdAt.getTime())) return 'createdAt is not a date';
  if (Number.isNaN(expiresAt.getTime())) return 'expiresAt is not a date';
  if (ttlMs && expiresAt.getTime() !== createdAt.getTime() + ttlMs) {
    return 'expiresAt does not match the command TTL';
  }
  if (Math.abs(now.getTime() - createdAt.getTime()) > MAX_CLOCK_SKEW_MS) {
    if (checkSkew) return 'command is outside the clock-skew window';
  }
  if (expiresAt.getTime() <= now.getTime()) return 'command has expired';
  return null;
}

module.exports = {
  FORMAT,
  SCOPE_EVERYWHERE,
  TARGETS_RULE,
  MAX_CLOCK_SKEW_MS,
  UUID_RE,
  KEY_ID_RE,
  canonicalTombstoneBytes,
  verifyTombstoneSignature,
  signTombstone,
  validateTombstoneFields,
};

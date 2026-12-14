/**
 * E2E envelope validation utilities.
 *
 * The E2E envelope contains ONLY ciphertext (see docs/readme_for_AI.md,
 * "E2E contract"). Two algorithms are accepted:
 *   - 'x25519-box': { v: 1, alg, epk, nonce, boxes: { userId: base64 } }
 *   - 'olm-v1':     { v: 1, alg, from: senderKeyId, boxes: { userId: base64 },
 *                     types: { userId: 0|1 } }
 *     (types keys must equal boxes keys; no other top-level fields allowed;
 *     epk/nonce are rejected as unknown fields)
 * Protocol v2 adds `from` (sender device keyId) and `sig` (base64 Ed25519
 * signature over the canonical envelope without sig); see
 * utils/envelopeSignature.js. v1 stays accepted for legacy clients until
 * E2E_REQUIRE_SIGNATURES=true.
 * The server acts as a dumb relay for these blobs and must never see plaintext.
 * It checks shape and sizes, and (for v2) verifies the sender signature.
 */

const { validateDeviceEnvelopeBundle } = require('./envelopeV3');

// E2E envelope sanity limits (defensive; clients send far less).
// Один бокс на устройство ("userId:keyId"), поэтому лимит считается с запасом
// на несколько устройств у каждого участника.
const E2E_MAX_BOXES = 64;
const E2E_MAX_BOX_CHARS = 32 * 1024; // per-recipient ciphertext
const E2E_MAX_ENVELOPE_CHARS = 256 * 1024;

const OLM_ALLOWED_FIELDS_V1 = ['v', 'alg', 'from', 'boxes', 'types'];
const OLM_ALLOWED_FIELDS_V2 = ['v', 'alg', 'from', 'boxes', 'types', 'sig'];
const BOX_ALLOWED_FIELDS_V1 = ['v', 'alg', 'epk', 'nonce', 'boxes'];
const BOX_ALLOWED_FIELDS_V2 = ['v', 'alg', 'epk', 'nonce', 'boxes', 'from', 'sig'];
const OLM_FROM_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;
const ED25519_SIG_RE = /^[A-Za-z0-9+/]{86}==$/;

/**
 * Validate an E2E envelope.
 * v1: unsigned (legacy clients). v2: additionally carries `from` (sender
 * device keyId) and `sig` (base64 Ed25519 signature) — the caller verifies it
 * with envelopeSignature.evaluateEnvelopeSignature.
 * @param {*} envelope
 * @returns {string|null} error message, or null when the envelope is valid
 */
function validateE2EEnvelope(envelope) {
  if (typeof envelope !== 'object' || envelope === null) return 'envelope must be an object';
  // Protocol v3 carries one envelope per recipient device in a bundle.
  if (envelope.v === 3 && Array.isArray(envelope.envelopes)) {
    return validateDeviceEnvelopeBundle(envelope);
  }
  if (envelope.v !== 1 && envelope.v !== 2) return 'envelope.v must be 1 or 2';
  const isV2 = envelope.v === 2;
  if (envelope.alg !== 'x25519-box' && envelope.alg !== 'olm-v1') {
    return 'envelope.alg must be "x25519-box"';
  }
  const isOlm = envelope.alg === 'olm-v1';
  const allowed = isV2
    ? (isOlm ? OLM_ALLOWED_FIELDS_V2 : BOX_ALLOWED_FIELDS_V2)
    : (isOlm ? OLM_ALLOWED_FIELDS_V1 : null);
  if (allowed) {
    for (const key of Object.keys(envelope)) {
      if (!allowed.includes(key)) return 'envelope has unknown field: ' + key;
    }
  }
  if (isOlm || isV2) {
    if (typeof envelope.from !== 'string' || !OLM_FROM_RE.test(envelope.from)) {
      return 'envelope.from must be a sender keyId (1-64 chars of A-Za-z0-9_.:-)';
    }
  }
  if (isV2) {
    if (typeof envelope.sig !== 'string' || !ED25519_SIG_RE.test(envelope.sig)) {
      return 'envelope.sig must be a base64 Ed25519 signature (64 bytes)';
    }
    if (!isOlm) {
      if (typeof envelope.epk !== 'string' || envelope.epk.length < 43 || envelope.epk.length > 44) {
        return 'envelope.epk must be a base64 X25519 ephemeral public key';
      }
      if (typeof envelope.nonce !== 'string' || envelope.nonce.length !== 32) {
        return 'envelope.nonce must be a base64 24-byte nonce';
      }
    }
    const v2BoxesError = validateBoxes(envelope.boxes, true);
    if (v2BoxesError) return v2BoxesError;
    if (JSON.stringify(envelope).length > E2E_MAX_ENVELOPE_CHARS) {
      return 'envelope exceeds 256KB';
    }
    return null;
  }
  if (!isOlm) {
    if (typeof envelope.epk !== 'string' || envelope.epk.length < 43 || envelope.epk.length > 44) {
      return 'envelope.epk must be a base64 X25519 ephemeral public key';
    }
    if (typeof envelope.nonce !== 'string' || envelope.nonce.length !== 32) {
      return 'envelope.nonce must be a base64 24-byte nonce';
    }
  }
  const boxesError = validateBoxes(envelope.boxes, isOlm);
  if (boxesError) return boxesError;
  if (isOlm) {
    const types = envelope.types;
    if (typeof types !== 'object' || types === null || Array.isArray(types)) {
      return 'envelope.types must be an object { userId: 0|1 }';
    }
    const userIds = Object.keys(envelope.boxes);
    const typeIds = Object.keys(types);
    if (typeIds.length !== userIds.length || !typeIds.every((k) => Object.prototype.hasOwnProperty.call(envelope.boxes, k))) {
      return 'envelope.types keys must match envelope.boxes keys';
    }
    for (const uid of typeIds) {
      if (types[uid] !== 0 && types[uid] !== 1) {
        return 'envelope.types[' + uid + '] must be 0 or 1';
      }
    }
  }
  if (JSON.stringify(envelope).length > E2E_MAX_ENVELOPE_CHARS) {
    return 'envelope exceeds 256KB';
  }
  return null;
}

function validateBoxes(boxes, requireBase64) {
  if (typeof boxes !== 'object' || boxes === null) {
    return 'envelope.boxes must be an object { userId: base64 ciphertext }';
  }
  const userIds = Object.keys(boxes);
  if (userIds.length === 0) return 'envelope.boxes must not be empty';
  if (userIds.length > E2E_MAX_BOXES) return 'envelope.boxes exceeds ' + E2E_MAX_BOXES + ' recipients';
  for (const uid of userIds) {
    const ct = boxes[uid];
    if (typeof ct !== 'string' || ct.length === 0 || ct.length > E2E_MAX_BOX_CHARS) {
      return 'envelope.boxes[' + uid + '] must be a non-empty base64 string up to 32KB';
    }
    if (requireBase64 && !BASE64_RE.test(ct)) {
      return 'envelope.boxes[' + uid + '] must contain only base64 characters';
    }
  }
  return null;
}

/**
 * Is plaintext sending forbidden? Default: yes. Explicit E2E_REQUIRED
 * ('true'/'false') wins; otherwise on, except under NODE_ENV=test.
 */
function isE2ERequired(env = process.env) {
  if (env.E2E_REQUIRED === 'true') return true;
  if (env.E2E_REQUIRED === 'false') return false;
  return env.NODE_ENV !== 'test';
}

/**
 * Message types a CLIENT may post with user-controlled content. Every type in
 * the Message.type enum that carries personal or medical payload must be sent
 * as an E2E envelope; only server-generated event records are exempt, and the
 * server creates those itself (never via this user-facing gate).
 *
 * 'system' is server-generated only (client-supplied type values are clamped
 * to known user types), so it is intentionally NOT in this list: the user
 * facing sendMessage route must not accept it, and legacy guest/system flows
 * that legitimately post plaintext system events do not go through here.
 */
const USER_CONTENT_TYPES = [
  'text',
  'image',
  'video',
  'audio',
  'file',
  'payment',
  'prescription',
  'appointment',
  'reminder',
];

/**
 * Classify a requested message type for the E2E gate.
 * Unknown/absent types are treated as user content (fail closed).
 * @param {*} type
 * @returns {boolean} true when this type must carry an E2E envelope
 */
function isUserContentType(type) {
  if (type === undefined || type === null || type === '') return true;
  if (typeof type !== 'string') return true;
  return USER_CONTENT_TYPES.includes(type);
}

module.exports = {
  isE2ERequired,
  isUserContentType,
  USER_CONTENT_TYPES,
  validateE2EEnvelope,
  E2E_MAX_BOXES,
  E2E_MAX_BOX_CHARS,
  E2E_MAX_ENVELOPE_CHARS,
};

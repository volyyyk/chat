/**
 * Signed E2E envelopes (protocol v2).
 *
 * A v2 envelope carries the sender's device keyId in `from` and an Ed25519
 * signature in `sig` over the canonical form of the envelope without `sig`.
 * Recipients verify the signature with the sender device's registered
 * signing key, so a relay (or a compromised server) cannot alter `boxes`,
 * `epk`, `nonce` or `from` without breaking the signature.
 *
 * Canonical form (must match every client implementation byte for byte):
 *   UTF-8 encoding of JSON with object keys sorted lexicographically at every
 *   level, no whitespace, `sig` removed.
 *
 * Downgrade policy:
 *  - A device that has a registered signing key MUST send v2: a v1 envelope
 *    from that keyId is rejected, so the server can never strip signature
 *    support from a device that has it.
 *  - Envelopes from devices without a signing key (legacy clients) stay
 *    accepted until E2E_REQUIRE_SIGNATURES=true is set at rollout.
 */

const crypto = require('node:crypto');

// DER prefix of an Ed25519 SubjectPublicKeyInfo; Node accepts only DER keys.
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function stableClone(value) {
  if (Array.isArray(value)) return value.map(stableClone);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableClone(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Canonical bytes a v2 envelope signature covers (envelope without `sig`).
 * @param {object} envelope
 * @returns {Buffer}
 */
function canonicalEnvelopeBytes(envelope) {
  const clone = stableClone(envelope);
  delete clone.sig;
  return Buffer.from(JSON.stringify(clone), 'utf8');
}

function ed25519PublicKey(raw) {
  return crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
}

/**
 * Verify a v2 envelope signature against a device's signing public key.
 * @param {object} envelope
 * @param {string} signingPublicKeyBase64 32-byte Ed25519 public key, base64
 * @returns {boolean}
 */
function verifyEnvelopeSignature(envelope, signingPublicKeyBase64) {
  if (!envelope || typeof envelope !== 'object') return false;
  if (typeof envelope.sig !== 'string' || typeof envelope.from !== 'string') return false;
  const rawKey = Buffer.from(signingPublicKeyBase64 || '', 'base64');
  if (rawKey.length !== 32) return false;
  const signature = Buffer.from(envelope.sig, 'base64');
  if (signature.length !== 64) return false;
  try {
    return crypto.verify(null, canonicalEnvelopeBytes(envelope), ed25519PublicKey(rawKey), signature);
  } catch {
    return false;
  }
}

/**
 * Are signatures mandatory for every envelope? Default: no (legacy clients
 * still send v1). Turn on with E2E_REQUIRE_SIGNATURES=true once clients that
 * sign are released.
 * @param {NodeJS.ProcessEnv} env
 */
function areEnvelopeSignaturesRequired(env = process.env) {
  return env.E2E_REQUIRE_SIGNATURES === 'true';
}

/**
 * Decide whether an envelope may be accepted, given the sender device's
 * stored signing key (null when the device never registered one).
 * @param {object} envelope
 * @param {{ signingPublicKey?: string|null }|null} senderKey
 * @param {{ signaturesRequired?: boolean }} [options]
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
function evaluateEnvelopeSignature(envelope, senderKey, options = {}) {
  const signaturesRequired = options.signaturesRequired === true;
  const signingPublicKey = senderKey && senderKey.signingPublicKey ? senderKey.signingPublicKey : null;

  if (envelope && envelope.v === 2) {
    if (!signingPublicKey) {
      return {
        ok: false,
        code: 'E2E_SIGNATURE_UNKNOWN_KEY',
        message: 'Signed envelope from a device without a registered signing key',
      };
    }
    if (!verifyEnvelopeSignature(envelope, signingPublicKey)) {
      return {
        ok: false,
        code: 'E2E_SIGNATURE_INVALID',
        message: 'Envelope signature does not verify against the sender device key',
      };
    }
    return { ok: true };
  }

  if (signingPublicKey) {
    return {
      ok: false,
      code: 'E2E_SIGNATURE_REQUIRED',
      message: 'This device has a signing key: unsigned (v1) envelopes are not accepted (no silent downgrade)',
    };
  }
  if (signaturesRequired) {
    return {
      ok: false,
      code: 'E2E_SIGNATURE_REQUIRED',
      message: 'E2E_REQUIRE_SIGNATURES is enabled: envelope must be signed (v2)',
    };
  }
  return { ok: true };
}

module.exports = {
  canonicalEnvelopeBytes,
  verifyEnvelopeSignature,
  areEnvelopeSignaturesRequired,
  evaluateEnvelopeSignature,
};

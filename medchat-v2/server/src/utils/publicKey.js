'use strict';

const crypto = require('node:crypto');

// DER prefixes of X25519 / Ed25519 SubjectPublicKeyInfo (RFC 8410, OIDs
// 1.3.101.110 and 1.3.101.111); Node's crypto accepts only DER keys.
const SPKI_PREFIX = {
  x25519: Buffer.from('302a300506032b656e032100', 'hex'),
  ed25519: Buffer.from('302a300506032b6570032100', 'hex'),
};

/**
 * Check that a base64 string is a raw public key of the given curve type:
 * the key is parsed by Node's crypto and re-exported byte-for-byte, so a
 * truncated key or trailing garbage is rejected without hard-coding a size.
 * @param {'x25519'|'ed25519'} keyType
 * @param {string} base64
 * @returns {boolean}
 */
function isValidPublicKey(keyType, base64) {
  const prefix = SPKI_PREFIX[keyType];
  if (!prefix || typeof base64 !== 'string' || base64.length === 0) return false;
  const der = Buffer.concat([prefix, Buffer.from(base64, 'base64')]);
  try {
    const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === keyType
      && key.export({ format: 'der', type: 'spki' }).equals(der);
  } catch {
    return false;
  }
}

module.exports = { isValidPublicKey };

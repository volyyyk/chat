/**
 * Deterministic key fingerprints.
 *
 * A fingerprint is a short, stable digest of one device key entry. Clients
 * show it next to a contact's device ("safety number") so two people can
 * compare it out of band: if the server ever swaps a public key, the
 * fingerprint changes and the comparison fails. The server only relays
 * public material; it cannot forge a fingerprint that matches the old one
 * without producing a hash collision.
 */

const crypto = require('node:crypto');

const FINGERPRINT_DOMAIN = 'medchat-key-v1';

/**
 * Fingerprint of an encryption key entry.
 * @param {{ userId: string, keyId: string, algorithm?: string, publicKey: string }} entry
 * @returns {string} base64url-encoded SHA-256 (43 chars)
 */
function keyFingerprint(entry) {
  const parts = [
    FINGERPRINT_DOMAIN,
    String(entry.userId || ''),
    String(entry.keyId || ''),
    String(entry.algorithm || 'x25519-box'),
    String(entry.publicKey || ''),
  ];
  return crypto.createHash('sha256').update(parts.join('|'), 'utf8').digest('base64url');
}

/**
 * Fingerprint of a device's Ed25519 signing key.
 * @param {{ userId: string, keyId: string, signingPublicKey: string }} entry
 * @returns {string|null} base64url-encoded SHA-256, or null when no key
 */
function signingFingerprint(entry) {
  if (!entry || !entry.signingPublicKey) return null;
  const parts = [
    FINGERPRINT_DOMAIN + '-sig',
    String(entry.userId || ''),
    String(entry.keyId || ''),
    String(entry.signingPublicKey),
  ];
  return crypto.createHash('sha256').update(parts.join('|'), 'utf8').digest('base64url');
}

module.exports = {
  FINGERPRINT_DOMAIN,
  keyFingerprint,
  signingFingerprint,
};

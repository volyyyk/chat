/**
 * Legacy server-side crypto endpoints (/api/messages/encrypt, /decrypt).
 *
 * These routes date from a design where the server generated and kept each
 * user's X25519 key pair, so it could encrypt and decrypt message content for
 * the client. That contradicts the E2E contract: the server is a relay and
 * must never hold private keys or see plaintext.
 *
 * They stay mounted (removing a public endpoint breaks old clients silently,
 * and existing rows keep their data) but are OFF unless an operator turns them
 * on explicitly with LEGACY_SERVER_CRYPTO_ENABLED=true, which is only meant for
 * a controlled migration window.
 */
const LEGACY_SERVER_CRYPTO_ENV = 'LEGACY_SERVER_CRYPTO_ENABLED';

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean} true only when an operator enabled the legacy endpoints
 */
function isLegacyServerCryptoEnabled(env = process.env) {
  return env[LEGACY_SERVER_CRYPTO_ENV] === 'true';
}

module.exports = {
  LEGACY_SERVER_CRYPTO_ENV,
  isLegacyServerCryptoEnabled,
};

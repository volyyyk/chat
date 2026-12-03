'use strict';

const crypto = require('node:crypto');

/**
 * Store only keyed digests of short-lived authentication codes and password
 * reset tokens. The application secret is kept outside the database, so a
 * database-only disclosure does not expose active verification codes.
 */
function hashOneTimeToken(token, purpose, subject = '') {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 8) {
    throw new Error('JWT_SECRET must be configured before hashing one-time tokens');
  }

  return crypto
    .createHmac('sha256', secret)
    .update(`${purpose}:${subject}:${String(token)}`, 'utf8')
    .digest('hex');
}

function safeHexEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(left) || !/^[a-f0-9]{64}$/i.test(right)) {
    return false;
  }

  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');
  return leftBuffer.length === rightBuffer.length &&
    crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

module.exports = {
  hashOneTimeToken,
  safeHexEqual,
};

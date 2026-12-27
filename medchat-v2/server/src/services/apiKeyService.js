'use strict';

/**
 * Partner API key generation and verification.
 * Raw keys look like `lmk_<base64url(24 bytes)>` and are shown once; only the
 * SHA-256 hash and a short prefix are persisted.
 */

const crypto = require('crypto');
const { AppError } = require('../middleware/errorHandler');

const KEY_PREFIX = 'lmk_';
const ALLOWED_SCOPES = Object.freeze(['read', 'write']);

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey || ''), 'utf8').digest('hex');
}

function generateRawKey() {
  return KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
}

function normalizeScopes(scopes) {
  const list = Array.isArray(scopes) ? scopes : ['read'];
  const cleaned = [...new Set(list.filter((s) => ALLOWED_SCOPES.includes(s)))];
  if (cleaned.length === 0) {
    throw new AppError('Укажите хотя бы одну область доступа: read или write', 400, 'VALIDATION_ERROR');
  }
  return cleaned;
}

async function createApiKey(record, { name, ownerUserId, scopes = ['read'], expiresAt = null } = {}) {
  const cleanName = String(name || '').trim().slice(0, 120);
  if (!cleanName) {
    throw new AppError('Укажите название ключа', 400, 'VALIDATION_ERROR');
  }
  const normalizedScopes = normalizeScopes(scopes);
  let expiry = null;
  if (expiresAt) {
    expiry = new Date(expiresAt);
    if (Number.isNaN(expiry.getTime()) || expiry.getTime() <= Date.now()) {
      throw new AppError('Срок действия ключа должен быть в будущем', 400, 'VALIDATION_ERROR');
    }
  }
  const rawKey = generateRawKey();
  const created = await record.create({
    name: cleanName,
    keyPrefix: rawKey.slice(0, 12),
    keyHash: hashApiKey(rawKey),
    ownerUserId,
    scopes: normalizedScopes,
    expiresAt: expiry,
  });
  const plain = typeof created.get === 'function' ? created.get({ plain: true }) : created;
  return {
    id: plain.id,
    name: plain.name,
    keyPrefix: plain.keyPrefix,
    scopes: plain.scopes,
    expiresAt: plain.expiresAt,
    createdAt: plain.createdAt,
    apiKey: rawKey,
  };
}

async function verifyApiKey(record, rawKey, { requiredScope = 'read' } = {}) {
  if (!rawKey || typeof rawKey !== 'string' || !rawKey.startsWith(KEY_PREFIX)) {
    throw new AppError('Неверный или отсутствующий API-ключ', 401, 'UNAUTHORIZED');
  }
  const hash = hashApiKey(rawKey);
  const found = await record.findOne({ where: { keyHash: hash } });
  if (!found) {
    throw new AppError('Неверный или отсутствующий API-ключ', 401, 'UNAUTHORIZED');
  }
  const key = typeof found.get === 'function' ? found.get({ plain: true }) : found;
  if (key.revokedAt) {
    throw new AppError('API-ключ отозван', 401, 'API_KEY_REVOKED');
  }
  if (key.expiresAt && new Date(key.expiresAt).getTime() <= Date.now()) {
    throw new AppError('Срок действия API-ключа истёк', 401, 'API_KEY_EXPIRED');
  }
  const scopes = Array.isArray(key.scopes) ? key.scopes : [];
  if (requiredScope && !scopes.includes(requiredScope)) {
    throw new AppError('Недостаточно прав для этого ключа', 403, 'FORBIDDEN');
  }
  if (found && typeof found.update === 'function') {
    found.update({ lastUsedAt: new Date() }).catch(() => {});
  }
  return key;
}

module.exports = {
  KEY_PREFIX,
  ALLOWED_SCOPES,
  hashApiKey,
  generateRawKey,
  normalizeScopes,
  createApiKey,
  verifyApiKey,
};

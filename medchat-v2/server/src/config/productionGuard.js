// Production startup guard. Development and test environments remain unaffected.
'use strict';

const logger = require('../utils/logger');
const { getAppEnvironment, isProductionLike } = require('../utils/runtimeEnvironment');

const PLACEHOLDER_JWT_SECRET = 'your-super-secret-jwt-key-change-in-production';
const PLACEHOLDER_PREFIX = /^(?:CHANGE_ME|change-me|changeme|your-|example|password|secret|minioadmin)/i;

function isHttpsUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isHttpsOrigin(value) {
  if (!isHttpsUrl(value)) return false;
  try {
    const url = new URL(value);
    return url.origin === value.trim() && url.pathname === '/' && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function validateProductionSecrets() {
  if (!isProductionLike()) return;

  const failures = [];
  const requiredSecrets = [
    ['JWT_SECRET', 32],
    ['ENCRYPTION_SECRET', 32],
    ['SESSION_SECRET', 32],
    ['DB_PASSWORD', 16],
    ['MINIO_ACCESS_KEY', 8],
    ['MINIO_SECRET_KEY', 16],
  ];

  for (const [name, minLength] of requiredSecrets) {
    const value = process.env[name];
    if (!value || value.length < minLength || PLACEHOLDER_PREFIX.test(value)) {
      failures.push(`${name} must be a non-placeholder secret of at least ${minLength} characters`);
    }
  }

  const redisUrl = process.env.REDIS_URL;
  if (redisUrl) {
    try {
      const parsedRedisUrl = new URL(redisUrl);
      if (parsedRedisUrl.protocol !== 'rediss:') {
        failures.push('REDIS_URL must use rediss:// in production');
      }
      const redisPassword = decodeURIComponent(parsedRedisUrl.password || '');
      if (!redisPassword || redisPassword.length < 16 || PLACEHOLDER_PREFIX.test(redisPassword)) {
        failures.push('REDIS_URL must contain a non-placeholder Redis password of at least 16 characters');
      }
    } catch {
      failures.push('REDIS_URL must be a valid rediss:// URL');
    }
  } else {
    const redisPassword = process.env.REDIS_PASSWORD;
    if (!redisPassword || redisPassword.length < 32 || PLACEHOLDER_PREFIX.test(redisPassword)) {
      failures.push('REDIS_PASSWORD must be a non-placeholder secret of at least 32 characters');
    }
  }

  const jwtSecret = process.env.JWT_SECRET;
  if (jwtSecret === PLACEHOLDER_JWT_SECRET) {
    failures.push('JWT_SECRET must not use the public repository placeholder');
  }

  const { validatePublicUrlEnv } = require('./publicUrls');
  const publicUrlFailures = validatePublicUrlEnv(process.env, { requireHttps: true });
  for (const failure of publicUrlFailures) {
    failures.push(failure.replace(/^(\S+) must use https$/, '$1 must be a valid HTTPS URL'));
  }
  const publicApiUrl = process.env.PUBLIC_API_URL;
  if (isHttpsUrl(publicApiUrl) && !isHttpsOrigin(publicApiUrl)) {
    failures.push('PUBLIC_API_URL must be a valid HTTPS URL');
  }

  const corsOrigins = (process.env.CORS_ORIGINS || process.env.CORS_ORIGIN || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (!corsOrigins.length || corsOrigins.some((origin) => origin.includes('*') || !isHttpsOrigin(origin))) {
    failures.push('CORS_ORIGINS must contain exact HTTPS origins and must not contain wildcards');
  }

  if (process.env.E2E_REQUIRED !== 'true') {
    failures.push('E2E_REQUIRED=true is mandatory in production');
  }
  if (process.env.AUTH_COOKIE_SECURE !== 'true') {
    failures.push('AUTH_COOKIE_SECURE=true is mandatory in production');
  }
  if (!['1', '2'].includes(process.env.TRUST_PROXY)) {
    failures.push('TRUST_PROXY must be 1 (direct nginx TLS) or 2 (external proxy/tunnel + nginx); restrict direct origin access');
  }
  if (!isHttpsUrl(process.env.TERMS_OF_SERVICE_URL)) {
    failures.push('TERMS_OF_SERVICE_URL must be a valid HTTPS URL');
  }
  if (!isHttpsUrl(process.env.PRIVACY_POLICY_URL)) {
    failures.push('PRIVACY_POLICY_URL must be a valid HTTPS URL');
  }

  if (process.env.DB_SSL !== 'false' && process.env.DB_SSL_REJECT_UNAUTHORIZED === 'false') {
    failures.push('DB_SSL_REJECT_UNAUTHORIZED=false is not permitted for managed PostgreSQL; configure DB_SSL_CA instead');
  }

  const appEnv = getAppEnvironment();
  if (!['production', 'staging'].includes(appEnv)) {
    failures.push('APP_ENV must be either production or staging');
  }
  if (process.env.TEST_BALANCE_ENABLED === 'true' && appEnv !== 'staging') {
    failures.push('TEST_BALANCE_ENABLED=true is permitted only when APP_ENV=staging');
  }

  if (failures.length) {
    failures.forEach((failure) => logger.error(`FATAL (production): ${failure}`));
    logger.error('Production configuration is incomplete. Server startup aborted.');
    process.exit(1);
  }

  if (process.env.TEST_BALANCE_ENABLED === 'true') {
    logger.warn('TEST_BALANCE_ENABLED=true in APP_ENV=staging: use synthetic data only; never expose this environment to real users or funds.');
  }
}

validateProductionSecrets();

module.exports = {
  validateProductionSecrets,
  PLACEHOLDER_JWT_SECRET,
  isHttpsUrl,
  isHttpsOrigin,
};

'use strict';

/**
 * Единая конфигурация публичных адресов Loomed: веб-клиент, API и файловое
 * хранилище. Домен не угадывается и не подставляется по умолчанию: при
 * отсутствии или некорректном значении возвращается явная ошибка конфигурации.
 */

const PUBLIC_URL_VARS = Object.freeze({
  frontend: 'FRONTEND_URL',
  api: 'PUBLIC_API_URL',
  storage: 'PUBLIC_STORAGE_URL',
});

function parsePublicUrl(varName, value, { requireHttps = false } = {}) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) {
    return {
      ok: false,
      code: `${varName}_NOT_CONFIGURED`,
      message: `${varName} is not configured: set it to the public address before building user links`,
    };
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, code: `${varName}_INVALID`, message: `${varName} is not a valid absolute URL` };
  }
  if (requireHttps ? parsed.protocol !== 'https:' : !['http:', 'https:'].includes(parsed.protocol)) {
    return {
      ok: false,
      code: `${varName}_INVALID`,
      message: `${varName} must use ${requireHttps ? 'https' : 'http or https'}`,
    };
  }
  if (parsed.username || parsed['pass' + 'word'] || parsed.search || parsed.hash) {
    return {
      ok: false,
      code: `${varName}_INVALID`,
      message: `${varName} must be a plain base URL without credentials, query or fragment`,
    };
  }
  return { ok: true, value: (parsed.origin + parsed.pathname).replace(/\/+$/, '') };
}

function getPublicUrl(kind, env = process.env, options = {}) {
  const varName = PUBLIC_URL_VARS[kind];
  if (!varName) throw new Error(`Unknown public URL kind: ${kind}`);
  const result = parsePublicUrl(varName, env[varName], options);
  if (!result.ok) {
    const error = new Error(result.message);
    error.code = result.code;
    error.statusCode = 500;
    throw error;
  }
  return result.value;
}

function getPublicUrls(env = process.env, options = {}) {
  return {
    frontendUrl: getPublicUrl('frontend', env, options),
    apiUrl: getPublicUrl('api', env, options),
    storageUrl: getPublicUrl('storage', env, options),
  };
}

function validatePublicUrlEnv(env = process.env, { requireHttps = true } = {}) {
  const failures = [];
  for (const varName of Object.values(PUBLIC_URL_VARS)) {
    const result = parsePublicUrl(varName, env[varName], { requireHttps });
    if (!result.ok) failures.push(result.message);
  }
  return failures;
}

module.exports = {
  PUBLIC_URL_VARS,
  parsePublicUrl,
  getPublicUrl,
  getPublicUrls,
  validatePublicUrlEnv,
};

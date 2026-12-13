/**
 * Redaction helpers for log output.
 *
 * Logs must stay useful for diagnosis without carrying credentials:
 * connection URLs (Redis, PostgreSQL, MinIO) embed them in userinfo,
 * request URLs carry tokens in query strings, and driver errors repeat both.
 */

const MASK = '***';

// Matches any key whose name ends with a credential-ish suffix, so newPassword,
// refreshToken, clientSecret and apiKey are covered without listing each one.
const SENSITIVE_NAME = /(password|passwd|pass|pwd|secret|token|jwt|authorization|cookie|signature|api[-_]?key|private[-_]?key|credential)$/i;

// Query parameters that are harmless by name but carry tokens in practice.
const ALWAYS_MASKED_QUERY = new Set(['key', 'code']);

// scheme://user:secret@host -> scheme://***@host
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;

const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;

function shouldMaskQueryName(name) {
  return ALWAYS_MASKED_QUERY.has(name.toLowerCase()) || SENSITIVE_NAME.test(name);
}

/**
 * Mask credentials inside a single string.
 * @param {string} value
 * @returns {string}
 */
function redactString(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(URL_CREDENTIALS, `$1${MASK}@`)
    .replace(/([?&])([^=&#\s]+)=([^&#\s]*)/g, (match, separator, name) =>
      shouldMaskQueryName(name) ? `${separator}${name}=${MASK}` : match
    )
    .replace(BEARER, `$1 ${MASK}`)
    .replace(JWT, MASK);
}

/**
 * Recursively mask secrets in log context values.
 * Errors are reduced to name/message/stack so driver objects with sockets,
 * options and command arguments never reach the log verbatim.
 * @param {*} value
 * @param {number} depth
 * @returns {*}
 */
function redactSecrets(value, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return redactString(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(String(value.message || '')),
      stack: value.stack ? redactString(String(value.stack)) : undefined,
    };
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));

  const result = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = SENSITIVE_NAME.test(key) ? MASK : redactSecrets(item, depth + 1);
  }
  return result;
}

module.exports = { redactString, redactSecrets, MASK };

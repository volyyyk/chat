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

// Names that hold a whole connection descriptor instead of a single value.
const EXTRA_SENSITIVE_NAME = /(dsn|connection[-_]?string|session[-_]?id|sessionid)$/i;

// scheme://user:secret@host -> scheme://***@host.
// Userinfo is matched up to the last "@" of the authority, so a password that
// itself contains "@" is masked whole instead of leaving its tail in the log.
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s?#]*@)/gi;

const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// Basic credentials only in a header context: "Basic authentication" is prose,
// "Authorization: Basic dXNlcjpwYXNz" is a credential.
const BASIC = /\b(Authorization\s*:\s*Basic\s+)[A-Za-z0-9+/=]+/gi;

const AUTH_SCHEME = /\b(Authorization\s*:\s*(?:Token|Api-?Key|Digest|SSWS)\s+)[^\s,;"']+/gi;

const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;

// key=value outside a URL and "key":"value" pairs, so objects stringified into
// a message by a caller cannot smuggle a credential past the key-name check.
const BARE_KEY_VALUE = /\b([A-Za-z0-9_.-]{2,64})=([^\s,;&"'}]+)/g;

// A sensitive key in stringified JSON. The value may be an escaped string or a
// bare scalar, so a numeric or boolean value is masked as well as a string one.
const JSON_PAIR = /"([^"\\]{1,64})"\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null)/g;

// Shapes produced by util.inspect and pasted into a message: an unquoted key
// with a colon, a single-quoted key, and a Map or Set pair written as key => value.
const INSPECT_PAIR = /(['"]?)([A-Za-z_$][\w$.-]{1,63})\1\s*(=>|:)\s*('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[^\n,;}]+)/g;

// Values the dedicated header rules already own; masking them again would eat
// the scheme word an operator needs to read the line.
const AUTH_VALUE = /^(?:Bearer|Basic|Token|Digest|SSWS|Api-?Key)\b/i;

function isSensitiveName(name) {
  if (typeof name !== 'string' || name.length === 0) return false;
  return EXTRA_SENSITIVE_NAME.test(name) || SENSITIVE_NAME.test(name);
}

function shouldMaskQueryName(name) {
  return ALWAYS_MASKED_QUERY.has(name.toLowerCase()) || isSensitiveName(name);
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
    .replace(JSON_PAIR, (match, name) => (isSensitiveName(name) ? `"${name}":"${MASK}"` : match))
    .replace(INSPECT_PAIR, (match, quote, name, separator, rawValue) => {
      if (!isSensitiveName(name)) return match;
      const scheme = rawValue.replace(/^['"]/, '');
      if (AUTH_VALUE.test(scheme)) return match;
      const masked = /^['"]/.test(rawValue) ? `${rawValue[0]}${MASK}${rawValue[0]}` : MASK;
      return `${quote}${name}${quote}${separator}${masked}`;
    })
    .replace(BARE_KEY_VALUE, (match, name) => (shouldMaskQueryName(name) ? `${name}=${MASK}` : match))
    .replace(BEARER, `$1 ${MASK}`)
    .replace(BASIC, `$1${MASK}`)
    .replace(AUTH_SCHEME, `$1${MASK}`)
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
function redactSecrets(value, depth = 0, seen = new WeakSet()) {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return redactString(value);
  if (value === null || value === undefined || typeof value !== 'object') return value;

  if (value instanceof Error) {
    // Driver errors keep sockets, options and command arguments as own
    // properties; only the diagnostic fields survive, and every one of their
    // strings (stack and cause included) is sanitised on its own.
    const error = {
      name: redactString(String(value.name || 'Error')),
      message: redactString(String(value.message || '')),
      stack: value.stack ? redactString(String(value.stack)) : undefined,
    };
    if (value.code !== undefined) error.code = redactSecrets(value.code, depth + 1, seen);
    if (value.cause !== undefined) error.cause = redactSecrets(value.cause, depth + 1, seen);
    return error;
  }

  // A log context can point back at itself; report the cycle instead of
  // walking it until the depth limit.
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1, seen));
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length} bytes>`;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Map) {
    const result = {};
    for (const [key, item] of value.entries()) {
      result[String(key)] = isSensitiveName(String(key)) ? MASK : redactSecrets(item, depth + 1, seen);
    }
    return result;
  }
  if (value instanceof Set) return Array.from(value, (item) => redactSecrets(item, depth + 1, seen));

  const result = {};
  for (const [key, item] of Object.entries(value)) {
    result[key] = isSensitiveName(key) ? MASK : redactSecrets(item, depth + 1, seen);
  }
  return result;
}

/**
 * Turn a caught value into one redacted log line: the stack when the value is
 * an Error (it carries the driver text and the call path), its text otherwise.
 * @param {*} error
 * @returns {string}
 */
function formatError(error) {
  if (error && typeof error.stack === 'string') return redactString(error.stack);
  return redactString(String(error));
}

module.exports = { redactString, redactSecrets, formatError, isSensitiveName, MASK };

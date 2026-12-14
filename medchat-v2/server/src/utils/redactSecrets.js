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

// A log context can hold a getter that throws, a Proxy whose traps throw or a
// revoked Proxy. Reading it must never take the log line down and must never
// hide the rest of the context, so every read and every type check is guarded
// and a failed read becomes a marker that still names what could not be read.
const UNREADABLE = '[unreadable]';
const TRUNCATED = '[truncated]';
const MAX_FAILURE_TEXT = 100;
// A hostile object can also claim an enormous length or iterate forever.
const MAX_ITEMS = 1000;

function describeFailure(error) {
  let message = '';
  try {
    message = error && typeof error.message === 'string' ? error.message : '';
  } catch {
    message = '';
  }
  // A thrown message is caller data too and may quote a credential itself.
  const text = redactString(message).replace(/\s+/g, ' ').trim().slice(0, MAX_FAILURE_TEXT);
  return text ? `${UNREADABLE}: ${text}` : UNREADABLE;
}

function attempt(read) {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    return { ok: false, failure: describeFailure(error) };
  }
}

/**
 * Read one property without letting a throwing getter or a Proxy trap escape.
 * @param {*} target
 * @param {string|number} key
 * @returns {*}
 */
function safeRead(target, key) {
  const read = attempt(() => target[key]);
  return read.ok ? read.value : read.failure;
}

/**
 * String(value) for values whose toString or Symbol.toPrimitive may throw.
 * @param {*} value
 * @returns {string}
 */
function safeText(value) {
  const read = attempt(() => String(value));
  return read.ok ? read.value : read.failure;
}

function isKindOf(value, Constructor) {
  const check = attempt(() => value instanceof Constructor);
  return check.ok ? check.value : false;
}

// instanceof walks the prototype chain, so a Proxy whose getPrototypeOf trap
// throws (or a revoked Proxy) fails here before any property is read. That is
// reported instead of silently classifying the value as a plain object.
const KIND_CHECKS = [
  ['Error', Error],
  ['Date', Date],
  ['Map', Map],
  ['Set', Set],
];

function classify(value) {
  for (const [kind, Constructor] of KIND_CHECKS) {
    const check = attempt(() => value instanceof Constructor);
    if (!check.ok) return { kind: null, failure: check.failure };
    if (check.value) return { kind, failure: null };
  }
  return { kind: 'object', failure: null };
}

// Walk an iterable one step at a time: a throwing iterator keeps what it had
// already produced, and the result says whether it was cut short.
function collect(makeIterable) {
  const items = [];
  const iterable = attempt(makeIterable);
  if (!iterable.ok) return { items, failure: iterable.failure, truncated: false };
  const iterator = attempt(() => iterable.value[Symbol.iterator]());
  if (!iterator.ok) return { items, failure: iterator.failure, truncated: false };
  for (;;) {
    if (items.length >= MAX_ITEMS) return { items, failure: null, truncated: true };
    const step = attempt(() => iterator.value.next());
    if (!step.ok) return { items, failure: step.failure, truncated: false };
    if (!step.value || step.value.done) return { items, failure: null, truncated: false };
    items.push(step.value.value);
  }
}

// Driver errors keep sockets, options and command arguments as own properties;
// only the diagnostic fields survive, and every one of their strings (stack and
// cause included) is sanitised on its own.
function redactError(value, depth, seen) {
  const name = safeRead(value, 'name');
  const message = safeRead(value, 'message');
  const stack = safeRead(value, 'stack');
  const error = {
    name: redactString(safeText(name || 'Error')),
    message: redactString(safeText(message || '')),
    stack: stack === undefined || stack === null || stack === '' ? undefined : redactString(safeText(stack)),
  };
  const code = safeRead(value, 'code');
  if (code !== undefined) error.code = redactSecrets(code, depth + 1, seen);
  const cause = safeRead(value, 'cause');
  if (cause !== undefined) error.cause = redactSecrets(cause, depth + 1, seen);
  return error;
}

function redactArray(value, depth, seen) {
  const lengthRead = attempt(() => value.length);
  const length = lengthRead.ok && Number.isInteger(lengthRead.value) && lengthRead.value > 0 ? lengthRead.value : 0;
  const items = [];
  for (let index = 0; index < length; index += 1) {
    if (items.length >= MAX_ITEMS) {
      items.push(TRUNCATED);
      break;
    }
    items.push(redactSecrets(safeRead(value, index), depth + 1, seen));
  }
  return items;
}

function redactMap(value, depth, seen) {
  const collected = collect(() => value.entries());
  if (collected.failure) return collected.failure;
  const result = {};
  for (const entry of collected.items) {
    const name = safeText(safeRead(entry, 0));
    result[name] = isSensitiveName(name) ? MASK : redactSecrets(safeRead(entry, 1), depth + 1, seen);
  }
  if (collected.truncated) result[TRUNCATED] = TRUNCATED;
  return result;
}

function redactSet(value, depth, seen) {
  const collected = collect(() => value);
  if (collected.failure) return collected.failure;
  const items = collected.items.map((item) => redactSecrets(item, depth + 1, seen));
  if (collected.truncated) items.push(TRUNCATED);
  return items;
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
  if (depth > 6) return TRUNCATED;
  if (typeof value === 'string') return redactString(value);
  if (value === null || value === undefined) return value;
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'symbol') return redactString(safeText(value));
  // JSON has no bigint, and JSON.stringify throws on one.
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;

  if (isKindOf(value, Error)) return redactError(value, depth, seen);

  // A log context can point back at itself; report the cycle instead of
  // walking it until the depth limit.
  if (seen.has(value)) return '[circular]';
  seen.add(value);

  const arrayCheck = attempt(() => Array.isArray(value));
  if (!arrayCheck.ok) return arrayCheck.failure;
  if (arrayCheck.value) return redactArray(value, depth, seen);
  const bufferCheck = attempt(() => Buffer.isBuffer(value));
  if (bufferCheck.ok && bufferCheck.value) {
    const length = attempt(() => value.length);
    return `<Buffer ${length.ok ? length.value : UNREADABLE} bytes>`;
  }
  const kind = classify(value);
  if (kind.failure) return kind.failure;
  if (kind.kind === 'Date') {
    const iso = attempt(() => value.toISOString());
    return iso.ok ? iso.value : iso.failure;
  }
  if (kind.kind === 'Map') return redactMap(value, depth, seen);
  if (kind.kind === 'Set') return redactSet(value, depth, seen);

  // Object.keys reads descriptors, not getters, so one throwing getter only
  // marks its own property instead of losing every key in the context.
  const keys = attempt(() => Object.keys(value));
  if (!keys.ok) return keys.failure;
  const result = {};
  for (const key of keys.value) {
    result[key] = isSensitiveName(key) ? MASK : redactSecrets(safeRead(value, key), depth + 1, seen);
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
  if (error) {
    const stack = attempt(() => error.stack);
    if (stack.ok && typeof stack.value === 'string') return redactString(stack.value);
  }
  return redactString(safeText(error));
}

module.exports = { redactString, redactSecrets, formatError, isSensitiveName, safeRead, safeText, MASK };

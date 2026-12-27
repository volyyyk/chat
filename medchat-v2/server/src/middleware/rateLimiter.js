/**
 * Rate Limiter Middleware
 * Limits the number of requests per IP address.
 *
 * Counters live in Redis: the limiter has to stay correct across restarts and
 * across several server processes. The in-memory store is per process and
 * resets on restart, so it is used only when it is asked for explicitly
 * (RATE_LIMIT_STORE=memory in development, or the unit-test environment).
 * A broken Redis setup never degrades into MemoryStore silently: the store is
 * built without a catch, so startup fails instead.
 *
 * An outage fails closed and fast: a client that is not ready is rejected at
 * once and a command on a ready but stalled connection is cut off by
 * STORE_COMMAND_TIMEOUT_MS, instead of every request waiting out node-redis'
 * 5 s send timeout while Redis is already struggling.
 */

// Именованный экспорт: дефолтный помечен deprecated и уйдёт в следующей мажорной
// версии пакета.
const { rateLimit } = require('express-rate-limit');
const { isProductionLike } = require('../utils/runtimeEnvironment');
const logger = require('../utils/logger');

// Значение лимитера из env: пустое, нулевое, отрицательное и нечисловое
// значение заменяется дефолтом. v8 при limit=0 бросает ERR_ERL_MAX_ZERO на
// каждом запросе, отрицательный limit блокирует навсегда, — обе опечатки в
// конфиге означали бы полный отказ авторизации вместо защиты от брутфорса.
function positiveIntFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(String(raw).trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Where the limiter counters live. Unset means Redis everywhere except the
// unit-test environment, which must not require a running Redis.
const STORE_MODES = ['redis', 'memory'];

function resolveStoreMode(env = process.env) {
  const explicit = String(env.RATE_LIMIT_STORE || '').trim().toLowerCase();
  if (explicit) {
    if (!STORE_MODES.includes(explicit)) {
      throw new Error(
        `RATE_LIMIT_STORE must be one of ${STORE_MODES.join('|')}, got "${explicit}"`
      );
    }
    if (explicit === 'memory' && isProductionLike(env)) {
      throw new Error(
        'RATE_LIMIT_STORE=memory is refused in production: counters would be per process and reset on restart'
      );
    }
    return explicit;
  }
  return env.NODE_ENV === 'test' ? 'memory' : 'redis';
}

const storeMode = resolveStoreMode();

// Wait for one store command at most this long. Every limiter command goes
// through Redis, so this number is the worst-case latency the limiter can add
// to a request: raising it makes an outage hurt more, lowering it rejects
// healthy-but-slow replies. RATE_LIMIT_STORE_TIMEOUT_MS overrides it.
const STORE_COMMAND_TIMEOUT_MS = positiveIntFromEnv('RATE_LIMIT_STORE_TIMEOUT_MS', 1000);

// reason — машинный токен причины из закрытого списка (см.
// STORE_FAILURE_SAFE_REASONS), detail — текст для человека. В лог уходит только
// токен: текст ошибки остаётся внутри и до logger не доходит.
function storeUnavailable(reason, detail = reason) {
  const error = new Error(`rate limit store unavailable: ${detail}`);
  error.code = 'RATE_LIMIT_STORE_UNAVAILABLE';
  error.storeReason = reason;
  return error;
}

// Rejects with a store error when the promise does not settle in time. Every
// limiter command goes through it: HTTP stores and the WebSocket counter alike.
function withDeadline(promise, timeoutMs, reason) {
  // A command abandoned at the deadline may still settle later: consume its
  // rejection so it never surfaces as an unhandled rejection.
  if (promise && typeof promise.catch === 'function') promise.catch(() => {});
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(storeUnavailable('command-timeout', reason)), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// After a command finds the client not ready, the next ones fail at once for
// this long instead of each waiting out the deadline: a flood during an outage
// must not tie up a second per request.
const STORE_OUTAGE_COOLDOWN_MS = 5000;
let storeOutageUntil = 0;

// passOnStoreError: false блокирует запрос, но express-rate-limit передаёт
// ошибку хранилища в next(err), и она доходила до клиента как 500 с текстом
// Redis внутри (в dev). Этот обработчик превращает её в один общий 503 с
// Retry-After; остальные ошибки уходят в глобальный errorHandler.
function isStoreFailure(error) {
  if (!error) return false;
  return (
    error.code === 'RATE_LIMIT_STORE_UNAVAILABLE' ||
    /rate limit store unavailable|NOSCRIPT uploading script failed/.test(
      String(error.message || '')
    )
  );
}

// Диагностика отказа стора строится только из закрытых справочников: текст
// ошибки (message) в лог не передаётся вообще, а code и name проходят проверку
// формата и принадлежности списку. Угадывать форматы секретов регулярками не
// нужно: redis://user:pass@host, PASSWORD=, Bearer-токен, секрет без имени поля
// и секрет в кавычках живут исключительно в message, который не логируется.
//
// Поля диагностики:
//   reason — токен причины из STORE_FAILURE_SAFE_REASONS ('unknown', если
//            причина не определена достоверно);
//   code   — errno-код из STORE_FAILURE_SAFE_CODES (например ECONNREFUSED);
//   name   — имя класса ошибки из STORE_FAILURE_SAFE_ERROR_NAMES.
const STORE_FAILURE_FIELD_LIMIT = 200;
const STORE_FAILURE_CODE_FORMAT = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

// Errno сокета и DNS, которые реально приходят от node-redis и libuv, и наш
// собственный код отказа: только они попадают в поле code.
const STORE_FAILURE_SAFE_CODES = new Set([
  'RATE_LIMIT_STORE_UNAVAILABLE',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
]);

// Имена классов из node-redis и стандартных ошибок: фиксированный список, а не
// произвольное значение error.name.
const STORE_FAILURE_SAFE_ERROR_NAMES = new Set([
  'Error',
  'RedisError',
  'ClientClosedError',
  'SocketClosedUnexpectedlyError',
  'ConnectionTimeoutError',
  'MaxRetriesPerRequestError',
  'PingTimeoutError',
]);

const STORE_FAILURE_SAFE_REASONS = new Set([
  'unknown',
  'store-unavailable',
  'outage-cooldown',
  'client-not-ready',
  'command-timeout',
  'connection-refused',
  'connection-reset',
  'connection-closed',
  'timeout',
  'dns-not-found',
  'dns-temporary-failure',
  'host-unreachable',
  'network-unreachable',
  'script-not-loaded',
]);

const STORE_FAILURE_REASON_BY_CODE = new Map([
  ['RATE_LIMIT_STORE_UNAVAILABLE', 'store-unavailable'],
  ['ECONNREFUSED', 'connection-refused'],
  ['ECONNRESET', 'connection-reset'],
  ['EPIPE', 'connection-closed'],
  ['ETIMEDOUT', 'timeout'],
  ['EAI_AGAIN', 'dns-temporary-failure'],
  ['ENOTFOUND', 'dns-not-found'],
  ['EHOSTUNREACH', 'host-unreachable'],
  ['ENETUNREACH', 'network-unreachable'],
]);

// rate-limit-redis теряет code, оборачивая сбой загрузки Lua в NOSCRIPT: причину
// достаём сопоставлением message с закрытым списком шаблонов. Наружу уходит
// только токен, сам текст не логируется.
const STORE_FAILURE_REASON_BY_MESSAGE = [
  [/NOSCRIPT/, 'script-not-loaded'],
  [/rate limit store unavailable/, 'store-unavailable'],
];

function allowedStoreFailureCode(value) {
  if (typeof value !== 'string' || !STORE_FAILURE_CODE_FORMAT.test(value)) return undefined;
  return STORE_FAILURE_SAFE_CODES.has(value) ? value : undefined;
}

function allowedStoreFailureName(value) {
  if (typeof value !== 'string') return undefined;
  return STORE_FAILURE_SAFE_ERROR_NAMES.has(value) ? value : undefined;
}

function storeFailureReason(error, code) {
  if (!error) return 'unknown';
  const declared = error.storeReason;
  if (typeof declared === 'string' && STORE_FAILURE_SAFE_REASONS.has(declared)) return declared;
  if (code && STORE_FAILURE_REASON_BY_CODE.has(code)) return STORE_FAILURE_REASON_BY_CODE.get(code);
  for (const [pattern, reason] of STORE_FAILURE_REASON_BY_MESSAGE) {
    if (pattern.test(String(error.message || ''))) return reason;
  }
  return 'unknown';
}

function storeFailureDiagnostics(error) {
  const code = error ? allowedStoreFailureCode(error.code) : undefined;
  const name = error ? allowedStoreFailureName(error.name) : undefined;
  const diagnostics = { reason: storeFailureReason(error, code) };
  if (code) diagnostics.code = code.slice(0, STORE_FAILURE_FIELD_LIMIT);
  if (name) diagnostics.name = name.slice(0, STORE_FAILURE_FIELD_LIMIT);
  return diagnostics;
}

function storeFailureHandler(error, req, res, next) {
  if (!isStoreFailure(error)) return next(error);
  const retryAfter = Math.ceil(STORE_OUTAGE_COOLDOWN_MS / 1000);
  logger.error(
    'rate limit store unavailable: request rejected (fail closed)',
    storeFailureDiagnostics(error)
  );
  res.set('Retry-After', String(retryAfter));
  return res.status(503).json({
    success: false,
    error: {
      code: 'RATE_LIMIT_STORE_UNAVAILABLE',
      message: 'Rate limiting is temporarily unavailable, please try again later',
      retryAfter,
    },
  });
}

// Waits until node-redis reports ready, but never longer than the deadline. A
// fresh process is in exactly this state while its first connection is opening,
// and the stores load their Lua script at module load; failing that init would
// only produce startup noise because the client is up a moment later.
function waitUntilReady(redis, timeoutMs) {
  if (typeof redis.once !== 'function' || typeof redis.removeListener !== 'function') {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let timer;
    const onReady = () => {
      clearTimeout(timer);
      resolve(true);
    };
    timer = setTimeout(() => {
      redis.removeListener('ready', onReady);
      resolve(false);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    redis.once('ready', onReady);
  });
}

// node-redis keeps commands in a queue while the socket reconnects and only
// rejects them after its own 5 s send timeout. Waiting at most the deadline for
// readiness and then rejecting turns that into a bounded store error, which
// express-rate-limit surfaces instead of letting the request through
// (passOnStoreError: false). The deadline also covers a client that still
// reports ready while its connection is a black hole.
async function sendRedisCommand(redis, command) {
  if (redis.isReady === false) {
    if (Date.now() < storeOutageUntil) {
      throw storeUnavailable('outage-cooldown', 'Redis outage cooldown');
    }
    const ready = await waitUntilReady(redis, STORE_COMMAND_TIMEOUT_MS);
    if (!ready) {
      storeOutageUntil = Date.now() + STORE_OUTAGE_COOLDOWN_MS;
      throw storeUnavailable('client-not-ready', 'Redis client is not ready');
    }
  }
  return withDeadline(
    redis.sendCommand(command),
    STORE_COMMAND_TIMEOUT_MS,
    `no reply within ${STORE_COMMAND_TIMEOUT_MS} ms`
  );
}

// rate-limit-redis v6 is CommonJS with a named export: require() returns
// { RedisStore, default }, so the bare module object is not a constructor.
// undefined store tells express-rate-limit to use its own MemoryStore, which is
// only reachable when that choice has been made explicitly.
// Every limiter needs its own key prefix: with the store default ("rl:") the
// global, credential and guest limits would share one counter per IP, and the
// tightest limit (10 login attempts) would trip on ordinary traffic.
function createRateLimitStore(limiterName) {
  if (storeMode === 'memory') return undefined;
  const { RedisStore } = require('rate-limit-redis');
  if (typeof RedisStore !== 'function') {
    throw new TypeError('rate-limit-redis did not expose the RedisStore constructor');
  }
  const redis = require('../config/redis');
  if (!redis || typeof redis.sendCommand !== 'function') {
    throw new TypeError('Redis client does not expose sendCommand');
  }
  // v6 calls sendCommand(...command); node-redis wants the whole command as one array.
  return new RedisStore({
    prefix: `rl:${limiterName}:`,
    sendCommand: (...command) => sendRedisCommand(redis, command),
  });
}

if (storeMode === 'memory' && process.env.NODE_ENV !== 'test') {
  logger.warn(
    'Rate limiter: in-memory store, counters are per process and reset on restart (RATE_LIMIT_STORE=memory)'
  );
}

const baseOptions = {
  windowMs: positiveIntFromEnv('RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000), // 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  // express-rate-limit v8: дефолтный keyGenerator это req.ip с корректной
  // обработкой IPv6 (ipKeyGenerator); кастомный (req) => req.ip больше не нужен
};

// Сколько секунд осталось до конца окна. Раньше это поле содержало resetTime в
// epoch-секундах: клиент не может превратить его в «подождите N секунд», не
// зная часы сервера, и оно расходилось с заголовком Retry-After.
function secondsUntilReset(rateLimitInfo) {
  const resetAt = rateLimitInfo && rateLimitInfo.resetTime;
  const resetMs = resetAt ? new Date(resetAt).getTime() : NaN;
  if (!Number.isFinite(resetMs)) return Math.ceil(baseOptions.windowMs / 1000);
  return Math.max(0, Math.ceil((resetMs - Date.now()) / 1000));
}

// Пути вне общего лимита. Проверка идёт по границе сегмента, а не по префиксу
// строки: иначе /health освобождал /healthz, /ready — /readiness, а /api-docs —
// любой /api-docs-*. Express по умолчанию не строг ни к регистру, ни к
// завершающему слэшу, поэтому /health и /health/ — один и тот же обработчик.
const RATE_LIMIT_SKIP_EXACT_PATHS = ['/health', '/ready'];
const RATE_LIMIT_SKIP_PREFIX_PATHS = ['/api-docs', '/static'];

function normaliseRequestPath(req) {
  let raw = req && typeof req.path === 'string' ? req.path : '';
  // Внутри app.use('/api/chats', ...) Express уже срезал префикс из req.path,
  // поэтому полный путь берём из originalUrl (без query), иначе sync-лимитер
  // видит укороченный путь и пропускает запросы, которые обязан считать.
  if (req && typeof req.originalUrl === 'string') {
    raw = req.originalUrl.split('?')[0];
  }
  const withoutTrailingSlash = raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  return withoutTrailingSlash.toLowerCase();
}

// Сегмент '..' (в т.ч. в percent-encoding) означает попытку выйти из
// освобождённого префикса к защищённым обработчикам. Такие запросы не
// освобождаются от лимита: иначе /static/../api/* долбится 404-ами мимо
// бюджетов без ограничений.
//
// Раскодирование повторяется до устойчивого значения: %2e%2e и %252e%2e
// указывают на тот же защищённый маршрут, как только путь раскодирует ещё
// один слой (прокси, статика, будущий код), поэтому решение об освобождении не
// должно зависеть от числа слоёв кодирования. Ограничение в MAX_PATH_DECODE_ROUNDS
// не даёт зациклиться на патологических входах.
const MAX_PATH_DECODE_ROUNDS = 64;

function decodePathRepeatedly(requestPath) {
  let decoded = requestPath;
  for (let round = 0; round < MAX_PATH_DECODE_ROUNDS && decoded.includes('%'); round += 1) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      // Битая escape-последовательность (например, '%' из имени файла вроде
      // 100%25.png после первого раскодирования) не раскодируется дальше:
      // проверка идёт по тому, что удалось прочитать.
      return decoded;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  if (decoded.includes('%')) {
    try {
      if (decodeURIComponent(decoded) !== decoded) return `${decoded}/..`;
    } catch {
      // Некорректный escape дальше не раскодируется: путь проверяется как есть.
    }
  }
  return decoded;
}

function hasDotDotSegment(decodedPath) {
  // '\' — разделитель пути на Windows-хостинге статики; на Linux он обычный
  // символ, но резать по нему сегменты дешевле, чем ждать такого развёртывания.
  return decodedPath.split(/[/\\]/).some((segment) => segment === '..');
}

function isRateLimitSkipPath(req) {
  const requestPath = normaliseRequestPath(req);
  if (hasDotDotSegment(decodePathRepeatedly(requestPath))) return false;
  if (RATE_LIMIT_SKIP_EXACT_PATHS.includes(requestPath)) return true;
  // /api-docs и /static смонтированы как префиксы: под ними живут ассеты
  // (swagger-ui.css, /static/app.js), но соседние /api-docs-foo и /statics —
  // уже не они.
  return RATE_LIMIT_SKIP_PREFIX_PATHS.some(
    (prefix) => requestPath === prefix || requestPath.startsWith(prefix + '/')
  );
}

// Rate limiting configuration
const rateLimiter = rateLimit({
  ...baseOptions,
  // v8: опция называется limit (max - устаревший алиас v7)
  limit: positiveIntFromEnv('RATE_LIMIT_MAX_REQUESTS', 300), // 300 requests per window
  store: createRateLimitStore('global'),
  passOnStoreError: false, // fail closed if the Redis-backed limiter store errors
  skip: (req) => isRateLimitSkipPath(req) || isSyncPollRequest(req),
  handler: (req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests, please try again later',
        retryAfter: secondsUntilReset(req.rateLimit),
        limit: req.rateLimit.limit,
        remaining: req.rateLimit.remaining,
        reset: new Date(req.rateLimit.resetTime).toISOString(),
      },
    });
  },
});

// Endpoints, на которых проверяется секрет: пароль, одноразовый код или
// токен сброса. Только они входят в жёсткий брутфорс-лимит.
// Сессионное обслуживание страницы входа (/refresh, /me, /logout,
// /oauth/config) сюда не входит: две загрузки формы расходовали 4 из 10
// попыток и вход отдавал 429 на 15 минут.
const AUTH_BRUTE_FORCE_PATHS = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/auth/change-password',
  '/api/auth/verify-email',
  '/api/auth/resend-verification',
  '/api/auth/phone',
  '/api/auth/oauth/telegram',
  '/api/auth/oauth/vk',
];

// Лимитер монтируется на абсолютные пути из AUTH_BRUTE_FORCE_PATHS, поэтому
// префикс /api/auth в req.path не срезается и path-based skip здесь не нужен:
// брутфорс-бюджет тратят только эндпоинты с проверкой секрета, остальные
// маршруты /api/auth остаются под общим лимитером.
const authRateLimiter = rateLimit({
  ...baseOptions,
  limit: positiveIntFromEnv('RATE_LIMIT_AUTH_MAX', 10), // 10 login attempts per window
  store: createRateLimitStore('auth'),
  passOnStoreError: false,
  handler: (req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many authentication attempts, please try again later',
      },
    });
  },
});

// Брутфорс-бюджет — на эндпоинты с проверкой секрета, остальное под /api/auth
// живёт под общим лимитером.
function mountAuthRateLimiter(app, authRouter) {
  app.use(AUTH_BRUTE_FORCE_PATHS, authRateLimiter, storeFailureHandler);
  app.use('/api/auth', authRouter);
}

// Гостевые эндпоинты без сессии тратят ресурсы до аутентификации: /join
// создаёт пользователя и чат, /transfer/consume выдаёт сессию по одноразовому
// токену, /invites/<token> читает БД на каждый показ QR. Общий лимит
// (300/15 мин на IP) для них слишком щедрый, а брутфорс-бюджет входа
// (10/15 мин) слишком тесный: в приёмной за одним NAT-адресом сидят десятки
// пациентов, и несколько таких входов с одного IP — норма, а не атака.
const GUEST_ABUSE_PATHS = [
  '/api/guest/join',
  '/api/guest/invites',
  '/api/guest/transfer/consume',
];

const guestRateLimiter = rateLimit({
  ...baseOptions,
  limit: positiveIntFromEnv('RATE_LIMIT_GUEST_MAX', 120),
  store: createRateLimitStore('guest'),
  passOnStoreError: false,
  handler: (req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many guest requests, please try again later',
        retryAfter: secondsUntilReset(req.rateLimit),
      },
    });
  },
});

function mountGuestRateLimiter(app, guestRouter) {
  app.use(GUEST_ABUSE_PATHS, guestRateLimiter, storeFailureHandler);
  app.use('/api/guest', guestRouter);
}

// Штатная синхронизация открытого чата: Android и веб-клиенты опрашивают
// GET /api/chats/:id/messages, /keys и список чатов по таймеру (каждые 4 с —
// это 225 запросов за 15 минут с одного устройства). Общий бюджет на IP
// (100–300 за окно) такой поток режет 429, и отправка сообщений с того же
// адреса начинает падать вместе с опросом. Поэтому GET-чтения чатов и ключей
// считает отдельный лимитер со своим бюджетом, а записи (POST) остаются под
// общим лимитером.
const SYNC_POLL_GET_PREFIXES = ['/api/chats', '/api/keys'];

function isSyncPollRequest(req) {
  const method = req && typeof req.method === 'string' ? req.method.toUpperCase() : '';
  if (method !== 'GET') return false;
  const requestPath = normaliseRequestPath(req);
  if (hasDotDotSegment(decodePathRepeatedly(requestPath))) return false;
  return SYNC_POLL_GET_PREFIXES.some(
    (prefix) => requestPath === prefix || requestPath.startsWith(prefix + '/')
  );
}

const syncRateLimiter = rateLimit({
  ...baseOptions,
  limit: positiveIntFromEnv('RATE_LIMIT_SYNC_MAX', 3000),
  store: createRateLimitStore('sync'),
  passOnStoreError: false,
  skip: (req) => !isSyncPollRequest(req),
  handler: (req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests, please try again later',
        retryAfter: secondsUntilReset(req.rateLimit),
        limit: req.rateLimit.limit,
        remaining: req.rateLimit.remaining,
        reset: new Date(req.rateLimit.resetTime).toISOString(),
      },
    });
  },
});

function mountSyncRateLimiter(app) {
  app.use(SYNC_POLL_GET_PREFIXES, syncRateLimiter, storeFailureHandler);
}

// WebSocket rate limiter: shared per-user fixed window, fail-closed on a Redis
// outage. node-redis queues commands while its socket is down and rejects them
// only after the 5 s send timeout, so a plain eval() stalled every realtime
// event for 5 s and then reported "rate_limited". The readiness check below
// turns that stall into an immediate, logged rejection.
const WS_STORE_ERROR_LOG_INTERVAL_MS = 60 * 1000;
let lastWsStoreErrorLogAt = 0;

function wsStoreUnavailable(error, reason) {
  const now = Date.now();
  // Log at most once a minute: one outage would otherwise print a line per event.
  if (now - lastWsStoreErrorLogAt >= WS_STORE_ERROR_LOG_INTERVAL_MS) {
    lastWsStoreErrorLogAt = now;
    // Текст ошибки не логируется: только закрытые токены причины, кода и имени.
    // reason задаётся вызывающим кодом только для состояний без объекта ошибки
    // и тоже проходит проверку по закрытому списку.
    const diagnostics = reason && STORE_FAILURE_SAFE_REASONS.has(reason)
      ? { reason }
      : storeFailureDiagnostics(error);
    logger.error(
      error
        ? 'WebSocket rate limiter: Redis unavailable, realtime events rejected'
        : 'WebSocket rate limiter: Redis client is not ready, realtime events rejected',
      diagnostics
    );
  }
  return false;
}

const wsRateLimiter = {
  windowMs: 15 * 60 * 1000,
  max: 1000, // 1000 events per user per 15 minutes
  // bucket разделяет счётчики по классу события. Печать (typing) — самое частое
  // событие и не должна расходовать бюджет входа в комнату: иначе несколько
  // минут печати лишали бы пользователя доставки сообщений до конца окна.
  track: async (socket, bucket = 'events') => {
    const userId = socket && socket.user && socket.user.id;
    if (!userId) return false;
    const redis = require('../config/redis');
    if (!redis || typeof redis.eval !== 'function') return wsStoreUnavailable();
    // Only an explicit not-ready client is skipped: a command sent to it waits
    // out the 5 s queue timeout and fails anyway.
    if (redis.isReady === false) return wsStoreUnavailable(null, 'client-not-ready');

    try {
      // All sockets for the same account share one atomic fixed-window counter.
      // The Lua script sets the TTL only on the first event in the window.
      const key = bucket === 'events'
        ? 'ws:user:' + userId
        : 'ws:user:' + userId + ':' + bucket;
      const count = Number(await withDeadline(
        redis.eval(
          "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); end; return count",
          { keys: [key], arguments: [String(wsRateLimiter.windowMs)] }
        ),
        STORE_COMMAND_TIMEOUT_MS,
        `no reply within ${STORE_COMMAND_TIMEOUT_MS} ms`
      ));
      return Number.isFinite(count) && count <= wsRateLimiter.max;
    } catch (err) {
      return wsStoreUnavailable(err);
    }
  },
};

module.exports = {
  rateLimiter,
  authRateLimiter,
  guestRateLimiter,
  syncRateLimiter,
  SYNC_POLL_GET_PREFIXES,
  mountSyncRateLimiter,
  AUTH_BRUTE_FORCE_PATHS,
  GUEST_ABUSE_PATHS,
  mountAuthRateLimiter,
  mountGuestRateLimiter,
  storeFailureHandler,
  wsRateLimiter,
  RATE_LIMIT_STORE_MODE: storeMode,
  resolveStoreMode,
};

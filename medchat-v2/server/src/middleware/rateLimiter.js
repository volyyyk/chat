/**
 * Rate Limiter Middleware
 * Limits the number of requests per IP address.
 * Uses a Redis store when Redis and rate-limit-redis are available, so the
 * counters are shared by every process and survive a restart. Without the
 * package or the client it reports the reason and uses the in-memory store,
 * which keeps the server able to start; runtime store errors fail closed.
 */

const rateLimit = require('express-rate-limit');

// Prefer Redis-backed store, fall back to in-memory
function createRedisStore() {
  try {
    // rate-limit-redis v6 is `module.exports = { RedisStore }`: the module
    // object itself is not a constructor.
    const { RedisStore } = require('rate-limit-redis');
    const redis = require('../config/redis');
    if (redis && typeof redis.sendCommand === 'function') {
      // sendCommand must receive the command parts as separate arguments
      return new RedisStore({ sendCommand: (...args) => redis.sendCommand(...args) });
    }
  } catch (err) {
    // rate-limit-redis or redis not available - use default MemoryStore.
    // Say so: a silent fallback hides per-process counters and a reset on restart.
    console.error('Rate limit store unavailable, using the in-memory store:', err.message);
  }
  return undefined;
}

const baseOptions = {
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  // express-rate-limit v8: дефолтный keyGenerator это req.ip с корректной
  // обработкой IPv6 (ipKeyGenerator); кастомный (req) => req.ip больше не нужен
};

// Rate limiting configuration
const rateLimiter = rateLimit({
  ...baseOptions,
  // v8: опция называется limit (max - устаревший алиас v7)
  limit: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 300, // 300 requests per window
  store: createRedisStore(),
  passOnStoreError: false, // fail closed if the Redis-backed limiter store errors
  skip: (req) => {
    // Skip rate limiting for certain paths
    const skipPaths = [
      '/health',
      '/ready',
      '/api-docs',
      '/static',
    ];
    return skipPaths.some((path) => req.path.startsWith(path));
  },
  handler: (req, res) => {
    const retryAfter = req.rateLimit.resetTime;
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests, please try again later',
        retryAfter: Math.ceil(retryAfter / 1000),
        limit: req.rateLimit.limit,
        remaining: req.rateLimit.remaining,
        reset: new Date(req.rateLimit.resetTime).toISOString(),
      },
    });
  },
});

// Auth-specific rate limiter (more restrictive: brute-force protection).
// Mounted only at /api/auth. Express strips that prefix, so req.path is /login,
// /register, etc.; there must be no path-based skip.
const authRateLimiter = rateLimit({
  ...baseOptions,
  limit: parseInt(process.env.RATE_LIMIT_AUTH_MAX) || 10, // 10 login attempts per window
  store: createRedisStore(),
  passOnStoreError: false,
  // Mounted at /api/auth: Express strips that mount prefix from req.path.
  // Do not path-skip here; /login and /register must always be rate limited.
  handler: (req, res) => {
    res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many authentication attempts, please try again later',
      },
    });
  },
});

// WebSocket rate limiter: shared per-user fixed window and fail-closed on Redis errors.
const wsRateLimiter = {
  windowMs: 15 * 60 * 1000,
  max: 1000, // 1000 events per user per 15 minutes
  track: async (socket) => {
    try {
      const redis = require('../config/redis');
      const userId = socket && socket.user && socket.user.id;
      if (!userId || !redis || typeof redis.eval !== 'function') return false;

      // All sockets for the same account share one atomic fixed-window counter.
      // The Lua script sets the TTL only on the first event in the window.
      const key = 'ws:user:' + userId;
      const count = Number(await redis.eval(
        "local count = redis.call('INCR', KEYS[1]); if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); end; return count",
        { keys: [key], arguments: [String(wsRateLimiter.windowMs)] }
      ));
      return Number.isFinite(count) && count <= wsRateLimiter.max;
    } catch (err) {
      global.logger
        ? global.logger.error('WebSocket rate limiter store unavailable')
        : console.error('WebSocket rate limiter store unavailable');
      return false;
    }
  },
};

module.exports = {
  rateLimiter,
  authRateLimiter,
  wsRateLimiter,
};

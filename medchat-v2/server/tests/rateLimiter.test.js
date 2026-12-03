'use strict';

jest.mock('express-rate-limit', () => jest.fn((options) => ({ options })));
jest.mock('rate-limit-redis', () => class RedisStore {});
jest.mock('../src/config/redis', () => ({ sendCommand: jest.fn(), multi: jest.fn() }));

const rateLimit = require('express-rate-limit');
const redis = require('../src/config/redis');
const { rateLimiter, authRateLimiter, wsRateLimiter } = require('../src/middleware/rateLimiter');

describe('rate limiter security configuration', () => {
  test('does not path-skip auth routes mounted at /api/auth', () => {
    const authOptions = rateLimit.mock.calls[1][0];

    // Express strips the /api/auth mount prefix, so req.path is /login,
    // /register, etc. The auth limiter must not have a path-based skip.
    expect(authOptions.skip).toBeUndefined();
    expect(authOptions.passOnStoreError).toBe(false);
    expect(authRateLimiter.options).toBe(authOptions);
  });

  test('fails closed when the Redis-backed global limiter store errors', () => {
    const globalOptions = rateLimit.mock.calls[0][0];
    expect(globalOptions.passOnStoreError).toBe(false);
    expect(rateLimiter.options).toBe(globalOptions);
  });
  test('uses one atomic per-user counter across websocket connections', async () => {
    const exec = jest.fn().mockResolvedValue([1, 1]);
    const pExpire = jest.fn().mockReturnValue({ exec });
    const incr = jest.fn().mockReturnValue({ pExpire });
    redis.multi.mockReturnValue({ incr });

    const allowed = await wsRateLimiter.track({ user: { id: 'user-123' }, id: 'socket-a' });

    expect(allowed).toBe(true);
    expect(incr).toHaveBeenCalledWith('ws:user:user-123');
    expect(pExpire).toHaveBeenCalledWith('ws:user:user-123', 15 * 60 * 1000);
  });

  test('fails closed when websocket rate-limit storage is unavailable', async () => {
    const previousLogger = global.logger;
    global.logger = { error: jest.fn() };
    redis.multi.mockImplementation(() => {
      throw new Error('redis unavailable');
    });
    try {
      await expect(wsRateLimiter.track({ user: { id: 'user-123' } })).resolves.toBe(false);
    } finally {
      global.logger = previousLogger;
    }
  });

});

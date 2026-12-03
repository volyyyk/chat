'use strict';

jest.mock('express-rate-limit', () => jest.fn((options) => ({ options })));
jest.mock('rate-limit-redis', () => class RedisStore {});
jest.mock('../src/config/redis', () => ({ sendCommand: jest.fn() }));

const rateLimit = require('express-rate-limit');
const { rateLimiter, authRateLimiter } = require('../src/middleware/rateLimiter');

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
});

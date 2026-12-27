'use strict';

// Проверка fail-closed на реальном express-rate-limit: отказ Redis-стора не
// должен пропускать запрос в обработчик, даже если стор упал целиком.
//
// Стор здесь явно Redis (RATE_LIMIT_STORE=redis): в тестовом окружении по
// умолчанию MemoryStore, и тогда отказ стора проверить не на чем.
process.env.RATE_LIMIT_STORE = 'redis';

let mockStoreBehaviour = 'ok';

// Форма модуля как у rate-limit-redis v6: CommonJS с именованным экспортом.
jest.mock('rate-limit-redis', () => ({
  RedisStore: class RedisStore {
    async increment() {
      if (mockStoreBehaviour === 'store-failure') throw mockStoreFailureError();
      if (mockStoreBehaviour === 'throw') throw new Error('redis store unavailable');
      return { totalHits: 1, resetTime: new Date(Date.now() + 60 * 1000) };
    }

    async decrement() {
      if (mockStoreBehaviour === 'store-failure') throw mockStoreFailureError();
      if (mockStoreBehaviour === 'throw') throw new Error('redis store unavailable');
      return undefined;
    }

    async resetKey() {
      if (mockStoreBehaviour === 'store-failure') throw mockStoreFailureError();
      if (mockStoreBehaviour === 'throw') throw new Error('redis store unavailable');
      return undefined;
    }
  },
}));

// Такую ошибку бросает sendRedisCommand: код и текст совпадают с контрактом,
// поэтому её обрабатывает storeFailureHandler (503), а не общий errorHandler.
// В текст намеренно вложены секреты: ни лог, ни тело ответа их содержать не должны.
function mockStoreFailureError() {
  const error = new Error(
    'rate limit store unavailable: Redis outage cooldown ' +
      'redis://default:supersecret@10.0.0.5:6379/0 PASSWORD=supersecret',
  );
  error.code = 'RATE_LIMIT_STORE_UNAVAILABLE';
  return error;
}

jest.mock('../src/config/redis', () => ({ sendCommand: jest.fn(), eval: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

const express = require('express');
const supertest = require('supertest');

const logger = require('../src/utils/logger');

const {
  rateLimiter,
  authRateLimiter,
  storeFailureHandler,
} = require('../src/middleware/rateLimiter');

function buildApp(limiter) {
  const app = express();
  const handler = jest.fn((req, res) => res.json({ ok: true }));
  app.use(limiter);
  app.get('/api/messages', handler);
  app.post('/api/auth/login', handler);
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    return res.status(500).json({ error: { code: 'RATE_LIMIT_STORE_ERROR' } });
  });
  return { app, handler };
}

describe('rate limiter store failures', () => {
  afterEach(() => {
    mockStoreBehaviour = 'ok';
  });

  test('lets requests through while the Redis store answers', async () => {
    const { app, handler } = buildApp(authRateLimiter);
    const response = await supertest(app).post('/api/auth/login').send({});

    expect(response.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  test('fails closed when the credential limiter store errors', async () => {
    mockStoreBehaviour = 'throw';
    const { app, handler } = buildApp(authRateLimiter);
    const response = await supertest(app).post('/api/auth/login').send({});

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('RATE_LIMIT_STORE_ERROR');
    expect(handler).not.toHaveBeenCalled();
  });

  test('fails closed when the global limiter store errors', async () => {
    mockStoreBehaviour = 'throw';
    const { app, handler } = buildApp(rateLimiter);
    const response = await supertest(app).get('/api/messages');

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('RATE_LIMIT_STORE_ERROR');
    expect(handler).not.toHaveBeenCalled();
  });
});

// Тот же порядок, что в src/index.js: app.use(limiter, storeFailureHandler).
// Отдельного инстанса не поднимаем: собираем приложение из реальных middleware
// теми же двумя вызовами, без остальных роутов и без прослушивания порта.
function buildAppWithStoreFailureHandler(limiter) {
  const app = express();
  const handler = jest.fn((req, res) => res.json({ ok: true }));

  app.use(limiter, storeFailureHandler);
  app.get('/api/messages', handler);
  app.post('/api/auth/login', handler);
  // Финальный обработчик нужен, чтобы поймать утечку ошибки мимо 503.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    return res.status(500).json({ error: { code: 'RATE_LIMIT_STORE_ERROR' } });
  });

  return { app, handler };
}

describe('store failure on the index.js mounting order', () => {
  afterEach(() => {
    mockStoreBehaviour = 'ok';
  });

  test('answers 503 with Retry-After and the generic body from the global limiter', async () => {
    mockStoreBehaviour = 'store-failure';
    const { app, handler } = buildAppWithStoreFailureHandler(rateLimiter);
    const response = await supertest(app).get('/api/messages');

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body).toEqual({
      success: false,
      error: {
        code: 'RATE_LIMIT_STORE_UNAVAILABLE',
        message: 'Rate limiting is temporarily unavailable, please try again later',
        retryAfter: 5,
      },
    });
    expect(handler).not.toHaveBeenCalled();
    // Отказ остаётся 503, а текст ошибки с секретами не уходит ни в тело, ни в лог.
    expect(response.status).not.toBe(500);
    expect(JSON.stringify(response.body)).not.toMatch(/supersecret|10\.0\.0\.5/);
    expect(JSON.stringify(logger.error.mock.calls.at(-1))).not.toMatch(/supersecret|10\.0\.0\.5/);
  });

  test('answers the same 503 on the credential limiter paths', async () => {
    mockStoreBehaviour = 'store-failure';
    const { app, handler } = buildAppWithStoreFailureHandler(authRateLimiter);
    const response = await supertest(app).post('/api/auth/login').send({ email: 'a@b.c' });

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body.error.code).toBe('RATE_LIMIT_STORE_UNAVAILABLE');
    expect(handler).not.toHaveBeenCalled();
    expect(JSON.stringify(response.body)).not.toMatch(/supersecret|10\.0\.0\.5/);
  });
});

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
      if (mockStoreBehaviour === 'throw') throw new Error('redis store unavailable');
      return { totalHits: 1, resetTime: new Date(Date.now() + 60 * 1000) };
    }

    async decrement() {
      if (mockStoreBehaviour === 'throw') throw new Error('redis store unavailable');
      return undefined;
    }

    async resetKey() {
      if (mockStoreBehaviour === 'throw') throw new Error('redis store unavailable');
      return undefined;
    }
  },
}));

jest.mock('../src/config/redis', () => ({ sendCommand: jest.fn(), eval: jest.fn() }));

const express = require('express');
const supertest = require('supertest');

const { rateLimiter, authRateLimiter } = require('../src/middleware/rateLimiter');

function buildApp(limiter) {
  const app = express();
  const handler = jest.fn((req, res) => res.json({ ok: true }));
  app.use(limiter);
  app.get('/api/chats', handler);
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
    const response = await supertest(app).get('/api/chats');

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('RATE_LIMIT_STORE_ERROR');
    expect(handler).not.toHaveBeenCalled();
  });
});

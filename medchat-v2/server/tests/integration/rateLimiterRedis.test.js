'use strict';

// Интеграционная проверка на настоящем Redis. Включается только когда задан
// REDIS_TEST_URL (например redis://127.0.0.1:6399): без него файл пропускается,
// поэтому обычный прогон и CI не требуют сервиса.
//
// Проверяется вся цепочка, а не мок: HTTP-лимитер -> RedisStore ->
// node-redis sendCommand -> настоящие ключи и TTL в Redis.

const REDIS_TEST_URL = process.env.REDIS_TEST_URL;
const describeWithRedis = REDIS_TEST_URL ? describe : describe.skip;

if (REDIS_TEST_URL) {
  process.env.REDIS_URL = REDIS_TEST_URL;
  process.env.RATE_LIMIT_STORE = 'redis';
  process.env.RATE_LIMIT_MAX_REQUESTS = '2';
  process.env.RATE_LIMIT_WINDOW_MS = '60000';
  // Гостевой бюджет меньше дефолтных 120, чтобы 429 проверялся за пару запросов.
  process.env.RATE_LIMIT_GUEST_MAX = '3';
  // Дедлайн одной команды стора: проверяется, что отказ Redis не превращается в
  // 5-секундное ожидание очереди node-redis.
  process.env.RATE_LIMIT_STORE_TIMEOUT_MS = '200';
}

describeWithRedis('rate limiter on a real Redis', () => {
  let express;
  let supertest;
  let rateLimiter;
  let guestRateLimiter;
  let authRateLimiter;
  let redis;
  let storeMode;
  let keysBefore;

  beforeAll(async () => {
    express = require('express');
    supertest = require('supertest');
    ({ rateLimiter, guestRateLimiter, authRateLimiter, RATE_LIMIT_STORE_MODE: storeMode } = require('../../src/middleware/rateLimiter'));
    redis = require('../../src/config/redis');
    await new Promise((resolve, reject) => {
      if (redis.isReady) return resolve();
      const timer = setTimeout(() => reject(new Error('Redis did not become ready in 5s')), 5000);
      redis.once('ready', () => {
        clearTimeout(timer);
        resolve();
      });
      if (redis.isOpen === false) redis.connect().catch(reject);
    });
    keysBefore = new Set(await redis.keys('*'));
  });

  afterAll(async () => {
    if (!redis) return;
    const created = (await redis.keys('*')).filter((key) => !keysBefore.has(key));
    if (created.length) await redis.del(created);
    if (redis.isOpen) await redis.quit();
  });

  test('is wired to the Redis store, not to MemoryStore', async () => {
    expect(storeMode).toBe('redis');
    expect(await redis.ping()).toBe('PONG');
    // Что стор действительно Redis, а не MemoryStore, доказывает следующий
    // тест: MemoryStore не оставляет ключей в Redis.
  });

  test('counts requests in Redis and blocks the third one over the limit', async () => {
    // Свой IP на прогон: счётчик живёт в общем Redis 15 минут, и повторный
    // запуск на 127.0.0.1 начинал бы тест с уже израсходованным окном.
    const app = express();
    app.set('trust proxy', 1);
    app.use(rateLimiter);
    app.get('/api/chats', (req, res) => res.json({ ok: true }));

    const ip = '198.18.10.1';
    const first = await supertest(app).get('/api/chats').set('X-Forwarded-For', ip);
    const second = await supertest(app).get('/api/chats').set('X-Forwarded-For', ip);
    const third = await supertest(app).get('/api/chats').set('X-Forwarded-For', ip);

    expect(first.status).toBe(200);
    expect(first.headers['ratelimit-limit']).toBe('2');
    expect(second.status).toBe(200);
    expect(second.headers['ratelimit-remaining']).toBe('0');
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMIT_EXCEEDED');

    const created = (await redis.keys('*')).filter((key) => !keysBefore.has(key));
    expect(created.length).toBeGreaterThan(0);
    const ttl = await redis.pTTL(created[0]);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60000);
  });

  test('keeps separate counters per limiter', async () => {
    // Общий префикс ключа означал бы один счётчик на IP: жёсткий брутфорс-бюджет
    // входа (10) тратился бы обычными запросами к гостевым эндпоинтам.
    const app = express();
    app.set('trust proxy', 1);
    app.use('/api/guest/transfer/consume', guestRateLimiter);
    app.use('/api/auth/login', authRateLimiter);
    app.get('/api/guest/transfer/consume', (req, res) => res.json({ ok: true }));
    app.post('/api/auth/login', (req, res) => res.json({ ok: true }));

    const ip = '198.18.10.2';
    await supertest(app).get('/api/guest/transfer/consume').set('X-Forwarded-For', ip);
    await supertest(app).get('/api/guest/transfer/consume').set('X-Forwarded-For', ip);
    const login = await supertest(app).post('/api/auth/login').set('X-Forwarded-For', ip);

    // 10 попыток входа: гостевые запросы не должны были их израсходовать.
    expect(login.status).toBe(200);
    expect(login.headers['ratelimit-remaining']).toBe('9');

    const keys = await redis.keys('*');
    expect(keys.some((key) => key.startsWith('rl:guest:'))).toBe(true);
    expect(keys.some((key) => key.startsWith('rl:auth:'))).toBe(true);
    expect(keys.includes('rl:127.0.0.1')).toBe(false);
  });

  test('blocks the guest budget with 429 and a Retry-After that matches the body', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(['/api/guest/join'], guestRateLimiter);
    app.post('/api/guest/join', (req, res) => res.json({ ok: true }));

    const ip = '198.18.10.3';
    let response = await supertest(app).post('/api/guest/join').set('X-Forwarded-For', ip);
    for (let attempt = 0; attempt < 8 && response.status !== 429; attempt += 1) {
      response = await supertest(app).post('/api/guest/join').set('X-Forwarded-For', ip);
    }

    expect(response.status).toBe(429);
    expect(response.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    const retryAfter = Number(response.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    // Тело и заголовок должны говорить одно и то же: секунды до сброса окна.
    expect(response.body.error.retryAfter).toBe(retryAfter);

    const guestKeys = (await redis.keys('rl:guest:*'));
    expect(guestKeys.length).toBeGreaterThan(0);
  });

  test('keeps a separate guest counter per IP address', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(['/api/guest/invites'], guestRateLimiter);
    app.get('/api/guest/invites/:token', (req, res) => res.json({ ok: true }));

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const blocked = await supertest(app)
        .get('/api/guest/invites/token')
        .set('X-Forwarded-For', '203.0.113.7');
      if (blocked.status === 429) break;
    }

    const otherIp = await supertest(app)
      .get('/api/guest/invites/token')
      .set('X-Forwarded-For', '203.0.113.8');

    expect(otherIp.status).toBe(200);
    expect(otherIp.headers['ratelimit-remaining']).toBe('2');
    const keys = await redis.keys('rl:guest:*');
    expect(keys.some((key) => key.includes('203.0.113.7'))).toBe(true);
    expect(keys.some((key) => key.includes('203.0.113.8'))).toBe(true);
  });

  test('fails a request fast instead of waiting out the 5 s queue when the client is not ready', async () => {
    const app = express();
    app.use(rateLimiter);
    app.get('/api/chats', (req, res) => res.json({ ok: true }));

    // Так node-redis выглядит во время обрыва: isReady=false, команды копятся
    // в очереди и отклоняются только через 5 с.
    Object.defineProperty(redis, 'isReady', { configurable: true, value: false });
    try {
      const startedAt = Date.now();
      const failed = await supertest(app).get('/api/chats');
      const elapsed = Date.now() - startedAt;

      // Fail closed: запрос не дошёл до обработчика и не ждал 5 с.
      expect(failed.status).toBe(500);
      expect(elapsed).toBeLessThan(1000);
    } finally {
      delete redis.isReady;
    }

    const recovered = await supertest(app).get('/api/chats');
    expect([200, 429]).toContain(recovered.status);
  });

  test('shares the counter with a second server process', async () => {
    // Второй процесс сервера видит тот же счётчик: это и есть смысл Redis-стора.
    let isolatedRateLimiter;
    let isolatedRedis;
    jest.isolateModules(() => {
      ({ rateLimiter: isolatedRateLimiter } = require('../../src/middleware/rateLimiter'));
      isolatedRedis = require('../../src/config/redis');
    });
    try {
      await new Promise((resolve, reject) => {
        if (isolatedRedis.isReady) return resolve();
        const timer = setTimeout(() => reject(new Error('Redis did not become ready in 5s')), 5000);
        isolatedRedis.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      const app = express();
      app.set('trust proxy', 1);
      app.use(isolatedRateLimiter);
      app.get('/api/chats', (req, res) => res.json({ ok: true }));

      // Свой IP и полный бюджет: тест не зависит от того, сколько запросов
      // сделали предыдущие тесты этого файла.
      const ip = '198.18.10.4';
      const first = await supertest(app).get('/api/chats').set('X-Forwarded-For', ip);
      const second = await supertest(app).get('/api/chats').set('X-Forwarded-For', ip);
      const third = await supertest(app).get('/api/chats').set('X-Forwarded-For', ip);

      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(third.status).toBe(429);
    } finally {
      if (isolatedRedis && isolatedRedis.isOpen) await isolatedRedis.quit();
    }
  });

  test('does not spend the authenticated budget when the guest budget is exhausted', async () => {
    // Один и тот же IP: гость и авторизованный врач могут сидеть за одним NAT.
    // Исчерпанный гостевой бюджет обязан касаться только гостевых маршрутов.
    // Два приложения на одном Redis: иначе общий лимитер (limit=2 в этом тесте)
    // израсходуется самими гостевыми запросами и замаскирует изоляцию.
    const guestApp = express();
    guestApp.set('trust proxy', 1);
    guestApp.use(['/api/guest/join'], guestRateLimiter);
    guestApp.post('/api/guest/join', (req, res) => res.json({ ok: true }));

    const authedApp = express();
    authedApp.set('trust proxy', 1);
    authedApp.use(rateLimiter);
    authedApp.get('/api/chats', (req, res) => res.json({ ok: true }));

    const ip = '198.51.100.20';
    let guest = await supertest(guestApp).post('/api/guest/join').set('X-Forwarded-For', ip);
    for (let attempt = 0; attempt < 8 && guest.status !== 429; attempt += 1) {
      guest = await supertest(guestApp).post('/api/guest/join').set('X-Forwarded-For', ip);
    }
    expect(guest.status).toBe(429);

    const authed = await supertest(authedApp).get('/api/chats').set('X-Forwarded-For', ip);
    expect(authed.status).toBe(200);
    expect(authed.headers['ratelimit-remaining']).toBe('1');

    const keys = await redis.keys('*');
    expect(keys.some((key) => key.startsWith('rl:guest:') && key.includes(ip))).toBe(true);
    expect(keys.some((key) => key.startsWith('rl:global:') && key.includes(ip))).toBe(true);
  });

  test('cannot escape the guest budget by spelling the path differently', async () => {
    // Express монтирует и роутит без учёта регистра и не различает хвостовой
    // слеш: /API/GUEST/JOIN/ — тот же обработчик, значит и тот же бюджет.
    const app = express();
    app.set('trust proxy', 1);
    app.use(['/api/guest/join'], guestRateLimiter);
    app.post('/api/guest/join', (req, res) => res.json({ ok: true }));

    const ip = '198.51.100.21';
    let response = await supertest(app).post('/api/guest/join').set('X-Forwarded-For', ip);
    for (let attempt = 0; attempt < 8 && response.status !== 429; attempt += 1) {
      response = await supertest(app).post('/api/guest/join').set('X-Forwarded-For', ip);
    }
    expect(response.status).toBe(429);

    const trailingSlash = await supertest(app)
      .post('/api/guest/join/')
      .set('X-Forwarded-For', ip);
    expect(trailingSlash.status).toBe(429);

    const upperCase = await supertest(app)
      .post('/API/GUEST/JOIN')
      .set('X-Forwarded-For', ip);
    expect(upperCase.status).toBe(429);
  });
});

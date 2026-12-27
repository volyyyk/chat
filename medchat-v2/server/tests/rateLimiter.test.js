'use strict';

// Захваченные options каждого созданного RedisStore: по ним видно, какой стор
// реально получил каждый лимитер.
const mockRedisStoreOptions = [];

// Единственная фабрика мока rate-limit-redis: к ней же возвращает doMock тест,
// который временно подменяет модуль на сломанный импорт.
function mockRedisStoreModule() {
  return {
    RedisStore: class RedisStore {
      constructor(options) {
        mockRedisStoreOptions.push(options);
      }
    },
  };
}

jest.mock('express-rate-limit', () => ({ rateLimit: jest.fn((options) => ({ options })) }));
jest.mock('rate-limit-redis', () => mockRedisStoreModule());
jest.mock('../src/config/redis', () => ({ sendCommand: jest.fn(), eval: jest.fn() }));
jest.mock('../src/utils/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));

const fs = require('fs');
const path = require('path');

const { rateLimit } = require('express-rate-limit');
const redis = require('../src/config/redis');
const logger = require('../src/utils/logger');
const {
  rateLimiter,
  authRateLimiter,
  guestRateLimiter,
  mountGuestRateLimiter,
  mountAuthRateLimiter,
  storeFailureHandler,
  AUTH_BRUTE_FORCE_PATHS,
  GUEST_ABUSE_PATHS,
  wsRateLimiter,
  RATE_LIMIT_STORE_MODE,
  resolveStoreMode,
} = require('../src/middleware/rateLimiter');

// Снимок вызовов express-rate-limit при загрузке модуля на старте файла: его
// читает describe «rate limiter security configuration». Общая история мока для
// этого не годится — loadLimiterConfig в других наборах тестов чистит её, а
// порядок запуска при --randomize произвольный.
const initialLimiterCalls = rateLimit.mock.calls.slice();

// Публичные маршруты роутера: строки router.<verb>('<path>', ...) без
// authenticate в той же строке. Так новый публичный эндпоинт виден тесту, даже
// если он появился позже самого лимитера.
function publicRoutesOf(routerFile) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', routerFile), 'utf8');
  const routes = [];
  const pattern = /router\.(get|post|put|patch|delete)\('([^']+)'/g;
  let match = pattern.exec(source);
  while (match !== null) {
    const lineStart = source.lastIndexOf('\n', match.index) + 1;
    const lineEnd = source.indexOf('\n', match.index);
    const line = source.slice(lineStart, lineEnd === -1 ? source.length : lineEnd);
    if (!line.includes('authenticate')) routes.push(match[2]);
    match = pattern.exec(source);
  }
  return routes;
}

// app.use('/api/guest/join') покрывает сам путь и всё под ним, но не соседний
// /api/guest/join-other: сравниваем по границе сегмента.
function isCovered(mountPath, prefixes) {
  return prefixes.some((prefix) => mountPath === prefix || mountPath.startsWith(prefix + '/'));
}

describe('rate limiter security configuration', () => {
  test('throttles credential routes without a path-based skip', () => {
    const authOptions = initialLimiterCalls[1][0];

    // Лимитер монтируется на абсолютные пути (/api/auth/login и т.д.), поэтому
    // Express не срезает префикс и path-based skip не нужен: бюджет попыток
    // тратят только эндпоинты с проверкой секрета.
    expect(authOptions.skip).toBeUndefined();
    expect(authOptions.passOnStoreError).toBe(false);
    expect(authRateLimiter.options).toBe(authOptions);
  });

  test('fails closed when the Redis-backed global limiter store errors', () => {
    const globalOptions = initialLimiterCalls[0][0];
    expect(globalOptions.passOnStoreError).toBe(false);
    expect(rateLimiter.options).toBe(globalOptions);
  });

  test('keeps the global skip on segment boundaries, not string prefixes', () => {
    const globalOptions = initialLimiterCalls[0][0];
    const skipped = (requestPath) => globalOptions.skip({ path: requestPath });

    // Освобождены только сами health-эндпоинты. /healthz и /readiness — другие
    // маршруты, и они обязаны тратить общий бюджет, иначе по ним можно
    // бесконечно долбить 404 мимо лимитера.
    expect(skipped('/health')).toBe(true);
    expect(skipped('/health/')).toBe(true);
    expect(skipped('/ready')).toBe(true);
    expect(skipped('/ready/')).toBe(true);
    expect(skipped('/healthz')).toBe(false);
    expect(skipped('/readiness')).toBe(false);
    expect(skipped('/health/detailed')).toBe(false);
    expect(skipped('/ready/status')).toBe(false);

    // Swagger UI и статика смонтированы префиксами: их ассеты освобождены, а
    // соседние пути с тем же началом строки — нет.
    expect(skipped('/api-docs')).toBe(true);
    expect(skipped('/api-docs/')).toBe(true);
    expect(skipped('/api-docs/swagger-ui.css')).toBe(true);
    expect(skipped('/api-docs-foo')).toBe(false);
    expect(skipped('/static')).toBe(true);
    expect(skipped('/static/app.js')).toBe(true);
    expect(skipped('/statics')).toBe(false);
    expect(skipped('/static-foo/app.js')).toBe(false);

    // Express по умолчанию не строг к регистру: /HEALTH обслуживает тот же
    // обработчик /health, поэтому он тоже не тратит бюджет.
    expect(skipped('/HEALTH')).toBe(true);

    // Сегмент '..' где угодно в пути отменяет освобождение: traversal под
    // /static и /api-docs не должен получать безлимитный 404-проход мимо
    // лимитера, даже если Express отдаёт на него 404.
    expect(skipped('/static/../api/chats')).toBe(false);
    expect(skipped('/api-docs/../api/auth/login')).toBe(false);
    expect(skipped('/static/a/../../api/chats')).toBe(false);
    expect(skipped('/static/%2e%2e/api/chats')).toBe(false);
    expect(skipped('/static/%2E%2E/api/auth/login')).toBe(false);

    // Остальное — под общим лимитом.
    expect(skipped('/')).toBe(false);
    expect(skipped('')).toBe(false);
    expect(skipped('/api/chats')).toBe(false);
    expect(globalOptions.skip({})).toBe(false);
  });

  test('denies the global skip to traversal hidden behind repeated encoding', () => {
    const globalOptions = initialLimiterCalls[0][0];
    const skipped = (requestPath) => globalOptions.skip({ path: requestPath });

    // Кодирование, снятое не на первом слое, указывает на тот же защищённый
    // маршрут: освобождение не должно зависеть от числа слоёв раскодирования.
    expect(skipped('/static/%252e%252e/api/chats')).toBe(false);
    expect(skipped('/static/%25252e%25252e/api/chats')).toBe(false);
    expect(skipped('/api-docs/%252E%252E/api/auth/login')).toBe(false);

    // Слэш тоже кодируется: после раскодирования получается тот же сегмент '..'.
    expect(skipped('/static/%2e%2e%2fapi%2fchats')).toBe(false);
    expect(skipped('/static/..%2fapi%2fchats')).toBe(false);
    expect(skipped('/static/%252e%252e%252fapi%252fchats')).toBe(false);

    // Windows-разделитель режет сегменты так же, как слэш.
    expect(skipped('/static/..\\api\\chats')).toBe(false);

    // Кодирование, снятое на четвёртом и более слое, тоже указывает на '..'.
    expect(skipped('/static/%2525252e%2525252e/api/chats')).toBe(false);

    // Число слоёв не ограничено: глубокое кодирование не открывает skip.
    let deepEncoded = '..';
    for (let layer = 0; layer < 12; layer += 1) deepEncoded = encodeURIComponent(deepEncoded);
    expect(skipped(`/static/${deepEncoded}/api/chats`)).toBe(false);

    // Битая escape-последовательность не должна ни бросать, ни освобождать
    // защищённый путь.
    expect(() => skipped('/static/%zz')).not.toThrow();
    expect(skipped('/static/%zz')).toBe(true);
    expect(skipped('/static/%zz/../api/chats')).toBe(false);

    // Обычные ассеты с процентом в имени остаются освобождёнными.
    expect(skipped('/static/100%.png')).toBe(true);
  });

  test('counts chat sync GETs against their own budget, not the global one', () => {
    const globalOptions = initialLimiterCalls[0][0];
    const syncOptions = initialLimiterCalls[3][0];

    // Опрос открытого чата (каждые 4 с с каждого устройства) не должен
    // расходовать общий бюджет и блокировать отправку сообщений.
    expect(globalOptions.skip({ path: '/api/chats/abc/messages', method: 'GET' })).toBe(true);
    expect(globalOptions.skip({ path: '/api/chats', method: 'GET' })).toBe(true);
    expect(globalOptions.skip({ path: '/api/keys', method: 'GET' })).toBe(true);
    expect(globalOptions.skip({ path: '/api/chats/abc/messages', method: 'POST' })).toBe(false);
    expect(globalOptions.skip({ path: '/api/chats/../auth/login', method: 'GET' })).toBe(false);

    expect(syncOptions.skip({ path: '/api/chats/abc/messages', method: 'GET' })).toBe(false);
    expect(syncOptions.skip({ path: '/api/chats/abc/messages', method: 'POST' })).toBe(true);
    expect(syncOptions.skip({ path: '/api/auth/login', method: 'GET' })).toBe(true);
    expect(syncOptions.limit).toBeGreaterThan(globalOptions.limit);
    expect(syncOptions.windowMs).toBe(globalOptions.windowMs);
  });

  test('gives guest endpoints their own budget, separate from the login one', () => {
    const guestOptions = initialLimiterCalls[2][0];

    expect(guestRateLimiter.options).toBe(guestOptions);
    expect(guestOptions.passOnStoreError).toBe(false);
    // Вход (10/15 мин) для приёмной слишком тесен, общий лимит на 300 попыток
    // для публичного создания чатов слишком щедрый.
    expect(guestOptions.limit).toBeGreaterThan(initialLimiterCalls[1][0].limit);
    expect(guestOptions.limit).toBeLessThan(initialLimiterCalls[0][0].limit);
  });

  test('reports retryAfter as seconds until the window resets', () => {
    const guestOptions = initialLimiterCalls[2][0];
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const resetTime = new Date(Date.now() + 90 * 1000);

    guestOptions.handler({ rateLimit: { resetTime, limit: 120, remaining: 0 } }, res);

    expect(res.status).toHaveBeenCalledWith(429);
    const payload = res.json.mock.calls[0][0].error;
    // Клиент должен уметь прочитать «подождите N секунд»: epoch-время окна
    // сюда не годится, и оно расходилось с заголовком Retry-After.
    expect(payload.retryAfter).toBeGreaterThan(85);
    expect(payload.retryAfter).toBeLessThanOrEqual(90);
  });

  test('uses no in-memory store behind the test environment', () => {
    // MemoryStore допустим только явно: здесь это тестовое окружение, и выбор
    // виден снаружи, а не прячется за проглоченной ошибкой.
    expect(RATE_LIMIT_STORE_MODE).toBe('memory');
    expect(initialLimiterCalls[0][0].store).toBeUndefined();
  });

  test('mounts the guest budget on the guest paths, then the router', () => {
    const app = { use: jest.fn() };
    const router = jest.fn();

    mountGuestRateLimiter(app, router);

    expect(app.use).toHaveBeenNthCalledWith(
      1,
      ['/api/guest/join', '/api/guest/invites', '/api/guest/transfer/consume'],
      guestRateLimiter,
      storeFailureHandler,
    );
    expect(app.use).toHaveBeenNthCalledWith(2, '/api/guest', router);
  });

  test('mounts the auth budget with the store-failure guard on credential paths', () => {
    const app = { use: jest.fn() };
    const router = jest.fn();

    mountAuthRateLimiter(app, router);

    expect(app.use).toHaveBeenNthCalledWith(
      1,
      AUTH_BRUTE_FORCE_PATHS,
      authRateLimiter,
      storeFailureHandler,
    );
    expect(app.use).toHaveBeenNthCalledWith(2, '/api/auth', router);
  });

  test('answers a store outage with one generic 503, not a 500 carrying Redis text', () => {
    const res = {
      set: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn(),
    };
    const next = jest.fn();
    // Точный текст, который приходит из rate-limit-redis v6: библиотека
    // оборачивает ошибку хранилища в NOSCRIPT и теряет поле code.
    const error = new Error(
      'NOSCRIPT uploading script failed: Error: rate limit store unavailable: Redis outage cooldown',
    );

    storeFailureHandler(error, {}, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith('Retry-After', '5');
    const payload = res.json.mock.calls[0][0];
    expect(payload.success).toBe(false);
    expect(payload.error.code).toBe('RATE_LIMIT_STORE_UNAVAILABLE');
    expect(payload.error.retryAfter).toBe(5);
    expect(JSON.stringify(payload)).not.toMatch(/Redis|NOSCRIPT/);
    expect(next).not.toHaveBeenCalled();
  });

  test('treats a bare NOSCRIPT store failure as an outage on the NOSCRIPT branch alone', () => {
    // Библиотека оборачивает сбой загрузки Lua в NOSCRIPT; в сообщении нет нашей
    // фразы "rate limit store unavailable", поэтому здесь работает только
    // вторая ветка regex.
    const res = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    const error = new Error('NOSCRIPT uploading script failed: Error: Connection is closed');

    storeFailureHandler(error, {}, res, next);

    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.set).toHaveBeenCalledWith('Retry-After', '5');
    expect(res.json.mock.calls[0][0].error.code).toBe('RATE_LIMIT_STORE_UNAVAILABLE');
    expect(next).not.toHaveBeenCalled();
  });

  // Диагностика строится только из закрытых справочников: сырой текст ошибки в
  // лог не попадает ни целиком, ни частично. Проверяем именно объект, ушедший в
  // logger, а не отдельную функцию санитайзера.
  const logCall = () => logger.error.mock.calls.at(-1);
  const diagnosticDetails = () => logCall()[1];
  const storeFailureResponse = () => ({
    set: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  });
  const storeFailure = (message, overrides = {}) => Object.assign(new Error(message), overrides);

  test('never hands the raw error message to the logger', () => {
    const res = storeFailureResponse();
    const error = storeFailure(
      'connect ECONNREFUSED 10.0.0.5:6379 (redis://default:supersecret@10.0.0.5:6379) PASSWORD=supersecret2',
      { code: 'RATE_LIMIT_STORE_UNAVAILABLE' },
    );

    storeFailureHandler(error, {}, res, jest.fn());

    expect(diagnosticDetails()).not.toHaveProperty('message');
    expect(logCall()[0]).toBe('rate limit store unavailable: request rejected (fail closed)');
    expect(diagnosticDetails()).toEqual({
      reason: 'store-unavailable',
      code: 'RATE_LIMIT_STORE_UNAVAILABLE',
      name: 'Error',
    });
    expect(JSON.stringify(logCall())).not.toMatch(/supersecret|10\.0\.0\.5|ECONNREFUSED/);
  });

  test.each([
    ['a PASSWORD= value', 'PASSWORD=supersecret', 'supersecret'],
    ['a REDIS_PASSWORD= value', 'REDIS_PASSWORD=s3cr3t-redis', 's3cr3t-redis'],
    ['an access_token= value', 'access_token=tok-abcdef', 'tok-abcdef'],
    ['an Authorization: Bearer header', 'Authorization: Bearer bearer-token-123', 'bearer-token-123'],
    [
      'a JWT bearer token',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl',
      'eyJhbGciOiJIUzI1NiJ9',
    ],
    ['a Redis URL with credentials', 'redis://user:url-secret@host:6379/0', 'url-secret'],
    ['an api_key= value', 'api_key=key-987', 'key-987'],
    ['a secret= value', 'secret=sec-654', 'sec-654'],
    ['a quoted secret with spaces', 'secret="two words here"', 'two words here'],
    // Секрет без имени поля: раньше его ловил regex по слову [hidden: stored credential],
    // теперь такая строка не логируется целиком, поэтому маскировать нечего.
    ['a secret without a field name', 'connect failed, [hidden: stored credential] is hunter2', 'hunter2'],
  ])('keeps %s out of the store failure log', (_label, payload, secret) => {
    const res = storeFailureResponse();
    const error = storeFailure(`Redis outage: ${payload}`, { code: 'RATE_LIMIT_STORE_UNAVAILABLE' });

    storeFailureHandler(error, {}, res, jest.fn());

    const call = logCall();
    expect(call[1]).not.toHaveProperty('message');
    expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(call)).not.toContain('Redis outage');
  });

  test('drops an arbitrary error code and error name instead of logging them', () => {
    const res = storeFailureResponse();
    const error = storeFailure('rate limit store unavailable: boom', {
      code: 'LEAK_SUPERSECRET',
      name: 'NameWithSupersecret',
    });

    storeFailureHandler(error, {}, res, jest.fn());

    const details = diagnosticDetails();
    expect(details).not.toHaveProperty('code');
    expect(details).not.toHaveProperty('name');
    expect(details).toEqual({ reason: 'store-unavailable' });
    expect(JSON.stringify(logCall())).not.toMatch(/supersecret/i);
  });

  test('drops a well-formed code that is not on the safe list', () => {
    const res = storeFailureResponse();
    const error = storeFailure('rate limit store unavailable: boom', { code: 'CUSTOM_CODE', name: 'Error' });

    storeFailureHandler(error, {}, res, jest.fn());

    expect(diagnosticDetails()).toEqual({ reason: 'store-unavailable', name: 'Error' });
  });

  test.each([
    ['ECONNREFUSED', 'connection-refused'],
    ['ECONNRESET', 'connection-reset'],
    ['ETIMEDOUT', 'timeout'],
    ['EHOSTUNREACH', 'host-unreachable'],
    ['ENETUNREACH', 'network-unreachable'],
    ['EPIPE', 'connection-closed'],
    ['EAI_AGAIN', 'dns-temporary-failure'],
    ['ENOTFOUND', 'dns-not-found'],
  ])('keeps the diagnosis for the known errno %s', (code, reason) => {
    const res = storeFailureResponse();
    const error = storeFailure('rate limit store unavailable: Redis connection lost while running a command', {
      code,
      name: 'Error',
    });

    storeFailureHandler(error, {}, res, jest.fn());

    expect(diagnosticDetails()).toEqual({ reason, code, name: 'Error' });
    expect(JSON.stringify(logCall())).not.toContain('Redis connection lost');
  });

  test('maps the NOSCRIPT wrapper to a safe reason without logging its text', () => {
    const res = storeFailureResponse();
    const error = storeFailure(
      'NOSCRIPT uploading script failed: Error: Connection is closed PASSWORD=supersecret',
    );

    storeFailureHandler(error, {}, res, jest.fn());

    expect(diagnosticDetails()).toEqual({ reason: 'script-not-loaded', name: 'Error' });
    expect(JSON.stringify(logCall())).not.toMatch(/supersecret|NOSCRIPT|Connection is closed/);
  });

  test('never logs a long message, even partially', () => {
    const res = storeFailureResponse();
    const error = storeFailure(`r${'r'.repeat(5000)} token=supersecret-value-that-is-long`, {
      code: 'RATE_LIMIT_STORE_UNAVAILABLE',
    });

    storeFailureHandler(error, {}, res, jest.fn());

    const call = logCall();
    expect(call[1]).not.toHaveProperty('message');
    expect(JSON.stringify(call)).not.toMatch(/supersec|rrrr/);
    expect(JSON.stringify(call).length).toBeLessThan(400);
  });

  test('caps every diagnostic field at the field limit', () => {
    // Значения приходят из закрытых списков и коротки; обрезка остаётся
    // страховкой, чтобы поле не могло вырасти до размера исходной ошибки.
    const res = storeFailureResponse();
    const error = storeFailure('x'.repeat(5000), { code: 'RATE_LIMIT_STORE_UNAVAILABLE' });

    storeFailureHandler(error, {}, res, jest.fn());

    for (const value of Object.values(diagnosticDetails())) {
      expect(String(value).length).toBeLessThanOrEqual(200);
    }
    expect(JSON.stringify(logCall())).not.toContain('xxxx');
  });

  test('leaves unrelated errors to the global error handler', () => {
    const res = { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    const error = new Error('database exploded');

    storeFailureHandler(error, {}, res, next);

    expect(next).toHaveBeenCalledWith(error);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('keeps the documented guest budget of 120 requests per 15 minutes', () => {
    // Бюджет — часть контракта: приёмная за одним NAT-адресом делает десятки
    // join/invites за смену, поэтому он выше 10 попыток входа, но ниже общих 300.
    // Изменение числа здесь означает пересмотр бизнес-логики, а не настройку.
    const guestOptions = initialLimiterCalls[2][0];
    expect(guestOptions.limit).toBe(120);
    expect(guestOptions.windowMs).toBe(15 * 60 * 1000);
  });

  test('covers every public guest route with the guest budget', () => {
    // Единственный публичный роутер без authenticate: /invites, /join,
    // /transfer/consume. Если публичный маршрут появится, а в GUEST_ABUSE_PATHS
    // его не будет, он обойдёт бюджет гостя через общий лимитер.
    const publicRoutes = publicRoutesOf('guest.js');
    expect(publicRoutes.length).toBeGreaterThan(0);

    const uncovered = publicRoutes.filter(
      (route) => !isCovered('/api/guest' + route, GUEST_ABUSE_PATHS),
    );

    expect(uncovered).toEqual([]);
  });

  test('covers every credential-checking auth route with the brute-force budget', () => {
    // /refresh и /oauth/config намеренно живут под общим лимитером: это
    // сессионное обслуживание формы и чтение публичной конфигурации, а не
    // проверка секрета. Остальные публичные маршруты проверяют пароль, код или
    // одноразовый токен и обязаны расходовать брутфорс-бюджет.
    const SESSION_UPKEEP = ['/refresh', '/oauth/config'];
    const publicRoutes = publicRoutesOf('auth.js').filter(
      (route) => !SESSION_UPKEEP.includes(route),
    );

    const uncovered = publicRoutes.filter(
      (route) => !isCovered('/api/auth' + route, AUTH_BRUTE_FORCE_PATHS),
    );

    expect(uncovered).toEqual([]);
  });

  test('uses one atomic per-user fixed-window counter across websocket connections', async () => {
    redis.eval.mockResolvedValue(1);

    const allowed = await wsRateLimiter.track({ user: { id: 'user-123' }, id: 'socket-a' });

    expect(allowed).toBe(true);
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("redis.call('INCR'"),
      {
        keys: ['ws:user:user-123'],
        arguments: ['900000'],
      }
    );
  });

  test('keeps typing on its own counter so a chatty typist can still join rooms', async () => {
    // Печать — самое частое событие (десять минут набора легко дают 1000
    // событий). На общем счётчике она исчерпывала бюджет joinChat, и клиент
    // перестал получать сообщения до конца окна. Раздельные ключи это исключают.
    redis.isReady = true;
    redis.eval.mockResolvedValue(1);

    await wsRateLimiter.track({ user: { id: 'user-456' } }, 'typing');

    expect(redis.eval).toHaveBeenLastCalledWith(
      expect.stringContaining("redis.call('INCR'"),
      {
        keys: ['ws:user:user-456:typing'],
        arguments: ['900000'],
      }
    );

    await wsRateLimiter.track({ user: { id: 'user-456' } });
    expect(redis.eval).toHaveBeenLastCalledWith(
      expect.stringContaining("redis.call('INCR'"),
      {
        keys: ['ws:user:user-456'],
        arguments: ['900000'],
      }
    );
  });

  test('rejects websocket events immediately while the Redis client is not ready', async () => {
    // node-redis копит команды и отклоняет их только через 5 с (send timeout),
    // поэтому обращение к неготовому клиенту — это 5-секундная задержка на
    // каждое событие. Проверяем, что до eval дело не доходит вовсе.
    redis.isReady = false;
    redis.eval.mockClear();
    try {
      // Свежий инстанс модуля: wsStoreUnavailable пишет не чаще раза в минуту,
      // а окно троттлинга — состояние уровня модуля, общее для всего файла.
      // Сдвигать Date.now нельзя: ниже проверяется реальная задержка вызова.
      let ws;
      jest.isolateModules(() => {
        ({ wsRateLimiter: ws } = require('../src/middleware/rateLimiter'));
      });
      const startedAt = Date.now();
      await expect(ws.track({ user: { id: 'user-123' } })).resolves.toBe(false);
      expect(Date.now() - startedAt).toBeLessThan(100);
      expect(redis.eval).not.toHaveBeenCalled();
      const call = logger.error.mock.calls.at(-1);
      expect(call[0]).toBe(
        'WebSocket rate limiter: Redis client is not ready, realtime events rejected',
      );
      expect(call[1]).toEqual({ reason: 'client-not-ready' });
    } finally {
      delete redis.isReady;
    }
  });

  test('fails closed when websocket rate-limit storage is unavailable', async () => {
    redis.eval.mockImplementationOnce(() => {
      throw new Error('redis unavailable');
    });

    await expect(wsRateLimiter.track({ user: { id: 'user-123' } })).resolves.toBe(false);
  });

  test('never logs the WebSocket store error text', async () => {
    // Троттлинг пишет не чаще раза в минуту: сдвигаем часы, чтобы строка точно
    // была записана, и проверяем сам объект, ушедший в logger.
    redis.eval.mockImplementationOnce(() => {
      throw Object.assign(new Error('socket died: PASSWORD=supersecret'), { code: 'LEAK_SUPERSECRET' });
    });
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 1000);
    try {
      await expect(wsRateLimiter.track({ user: { id: 'user-leak' } })).resolves.toBe(false);
    } finally {
      nowSpy.mockRestore();
    }

    const call = logger.error.mock.calls.at(-1);
    expect(call[0]).toBe('WebSocket rate limiter: Redis unavailable, realtime events rejected');
    expect(call[1]).toEqual({ reason: 'unknown', name: 'Error' });
    expect(JSON.stringify(call)).not.toMatch(/supersecret|socket died|LEAK_SUPERSECRET/);
  });
});

describe('rate limit store selection', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  function loadLimiterConfig(env) {
    let exports_;
    jest.isolateModules(() => {
      rateLimit.mockClear();
      Object.assign(process.env, env);
      exports_ = require('../src/middleware/rateLimiter');
    });
    return {
      module: exports_,
      globalOptions: rateLimit.mock.calls[0][0],
      authOptions: rateLimit.mock.calls[1][0],
      guestOptions: rateLimit.mock.calls[2][0],
      syncOptions: rateLimit.mock.calls[3][0],
    };
  }

  test('builds the Redis store for every limiter when it is selected', () => {
    mockRedisStoreOptions.length = 0;
    const loaded = loadLimiterConfig({ NODE_ENV: 'development', RATE_LIMIT_STORE: 'redis' });

    expect(loaded.module.RATE_LIMIT_STORE_MODE).toBe('redis');
    expect(mockRedisStoreOptions).toHaveLength(4);
    expect(loaded.globalOptions.store).toBeDefined();
    expect(loaded.authOptions.store).toBeDefined();
    expect(loaded.guestOptions.store).toBeDefined();
    expect(loaded.syncOptions.store).toBeDefined();
  });

  test('gives every limiter its own Redis key prefix', () => {
    mockRedisStoreOptions.length = 0;
    loadLimiterConfig({ NODE_ENV: 'development', RATE_LIMIT_STORE: 'redis' });

    const prefixes = mockRedisStoreOptions.map((options) => options.prefix);

    // Общий префикс означал бы один счётчик на IP для всех лимитеров:
    // вход (10 попыток) отваливался бы от обычного трафика по API, а опрос
    // чата — от общего бюджета.
    expect(prefixes).toEqual(['rl:global:', 'rl:auth:', 'rl:guest:', 'rl:sync:']);
    expect(new Set(prefixes).size).toBe(4);
  });

  test('packs a whole command for node-redis sendCommand', async () => {
    mockRedisStoreOptions.length = 0;
    loadLimiterConfig({ NODE_ENV: 'development', RATE_LIMIT_STORE: 'redis' });
    redis.sendCommand.mockResolvedValue(1);

    // rate-limit-redis v6 зовёт sendCommand(...command), node-redis ждёт массив.
    await mockRedisStoreOptions[0].sendCommand('EVALSHA', 'sha', '1', 'key', '900000');

    expect(redis.sendCommand).toHaveBeenCalledWith(['EVALSHA', 'sha', '1', 'key', '900000']);
  });

  test('rejects a command at once when the Redis client is not ready', async () => {
    // node-redis копит команды при обрыве и отклоняет их только через 5 с: без
    // этой проверки каждый запрос во время аварии Redis висел бы 5 с.
    mockRedisStoreOptions.length = 0;
    loadLimiterConfig({ NODE_ENV: 'development', RATE_LIMIT_STORE: 'redis' });
    redis.sendCommand.mockClear();
    redis.isReady = false;
    try {
      const startedAt = Date.now();
      // У мока нет once(): ждать готовности не на чем, отказ приходит сразу.
      await expect(mockRedisStoreOptions[0].sendCommand('EVALSHA', 'sha', '1', 'key')).rejects
        .toThrow(/rate limit store unavailable/);
      expect(Date.now() - startedAt).toBeLessThan(50);
      expect(redis.sendCommand).not.toHaveBeenCalled();
    } finally {
      delete redis.isReady;
    }
  });

  test('waits for a connecting client and counts the command once it is ready', async () => {
    // Старт процесса: клиент ещё подключается, а стор грузит Lua-скрипт. Отказ
    // здесь дал бы ошибку на каждом старте, хотя Redis поднимается мгновением
    // позже.
    mockRedisStoreOptions.length = 0;
    loadLimiterConfig({ NODE_ENV: 'development', RATE_LIMIT_STORE: 'redis' });
    redis.sendCommand.mockResolvedValue(1);
    redis.isReady = false;
    const listeners = {};
    redis.once = jest.fn((event, handler) => {
      listeners[event] = handler;
    });
    redis.removeListener = jest.fn();
    try {
      const pending = mockRedisStoreOptions[0].sendCommand('EVALSHA', 'sha', '1', 'key');
      listeners.ready();
      await expect(pending).resolves.toBe(1);
      expect(redis.sendCommand).toHaveBeenCalledWith(['EVALSHA', 'sha', '1', 'key']);
    } finally {
      delete redis.isReady;
      delete redis.once;
      delete redis.removeListener;
    }
  });

  test('cuts a stalled Redis command off at the configured deadline', async () => {
    // Клиент ещё считает себя готовым, а соединение уже «чёрная дыра»: без
    // дедлайна такой запрос ждал бы вечно.
    mockRedisStoreOptions.length = 0;
    loadLimiterConfig({
      NODE_ENV: 'development',
      RATE_LIMIT_STORE: 'redis',
      RATE_LIMIT_STORE_TIMEOUT_MS: '40',
    });
    redis.sendCommand.mockReturnValue(new Promise(() => {}));
    try {
      const pending = mockRedisStoreOptions[0].sendCommand('EVALSHA', 'sha', '1', 'key');
      const startedAt = Date.now();
      await expect(pending).rejects.toThrow(/no reply within 40 ms/);
      expect(Date.now() - startedAt).toBeLessThan(1000);

      // Машинный токен причины доходит до лога, а текст ошибки — нет.
      const error = await pending.catch((cause) => cause);
      storeFailureHandler(
        error,
        {},
        { set: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() },
        jest.fn(),
      );
      expect(logger.error.mock.calls.at(-1)[1]).toEqual({
        reason: 'command-timeout',
        code: 'RATE_LIMIT_STORE_UNAVAILABLE',
        name: 'Error',
      });
      expect(JSON.stringify(logger.error.mock.calls.at(-1))).not.toMatch(/no reply within/);
    } finally {
      redis.sendCommand.mockReset();
    }
  });

  test('uses Redis by default outside the test environment', () => {
    mockRedisStoreOptions.length = 0;
    const loaded = loadLimiterConfig({ NODE_ENV: 'development', RATE_LIMIT_STORE: '' });

    expect(loaded.module.RATE_LIMIT_STORE_MODE).toBe('redis');
    expect(mockRedisStoreOptions.length).toBe(4);
  });

  test('refuses the in-memory store in production', () => {
    expect(() => loadLimiterConfig({ NODE_ENV: 'production', RATE_LIMIT_STORE: 'memory' }))
      .toThrow(/refused in production/);
  });

  test('rejects an unknown store mode instead of guessing', () => {
    expect(() => loadLimiterConfig({ NODE_ENV: 'development', RATE_LIMIT_STORE: 'mem' }))
      .toThrow(/RATE_LIMIT_STORE must be one of/);
  });

  test('fails startup instead of silently using MemoryStore when the Redis store cannot be built', () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalStoreMode = process.env.RATE_LIMIT_STORE;
    process.env.NODE_ENV = 'production';
    process.env.RATE_LIMIT_STORE = 'redis';
    try {
      jest.isolateModules(() => {
        // Модуль без конструктора: именно так выглядит сломанный импорт v6.
        jest.doMock('rate-limit-redis', () => ({ default: function RedisStore() {} }));
        expect(() => require('../src/middleware/rateLimiter'))
          .toThrow(/did not expose the RedisStore constructor/);
      });
    } finally {
      // doMock кладёт фабрику в общий для файла реестр моков, а isolateModules
      // его не откатывает: без восстановления следующие изолированные загрузки
      // получают модуль без RedisStore и падают с TypeError (--randomize).
      jest.doMock('rate-limit-redis', () => mockRedisStoreModule());
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = originalNodeEnv;
      if (originalStoreMode === undefined) delete process.env.RATE_LIMIT_STORE;
      else process.env.RATE_LIMIT_STORE = originalStoreMode;
    }
  });

  test('keeps resolveStoreMode pure and explicit', () => {
    expect(resolveStoreMode({ NODE_ENV: 'test' })).toBe('memory');
    expect(resolveStoreMode({ NODE_ENV: 'development' })).toBe('redis');
    expect(resolveStoreMode({ NODE_ENV: 'production', RATE_LIMIT_STORE: 'redis' })).toBe('redis');
    expect(() => resolveStoreMode({ APP_ENV: 'staging', RATE_LIMIT_STORE: 'memory' }))
      .toThrow(/refused in production/);
  });
});

describe('rate limit configuration from env', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  function loadLimiterConfig(env) {
    let authOptions;
    let globalOptions;
    jest.isolateModules(() => {
      rateLimit.mockClear();
      Object.assign(process.env, env);
      require('../src/middleware/rateLimiter');
      globalOptions = rateLimit.mock.calls[0][0];
      authOptions = rateLimit.mock.calls[1][0];
    });
    return { authOptions, globalOptions };
  }

  test('keeps positive configured limits', () => {
    const { authOptions, globalOptions } = loadLimiterConfig({
      RATE_LIMIT_AUTH_MAX: '25',
      RATE_LIMIT_MAX_REQUESTS: '1000',
      RATE_LIMIT_WINDOW_MS: '60000',
    });

    expect(authOptions.limit).toBe(25);
    expect(globalOptions.limit).toBe(1000);
    expect(globalOptions.windowMs).toBe(60000);
  });

  test.each(['0', '-5', 'abc', '', ' '])(
    'falls back to the default credential limit for RATE_LIMIT_AUTH_MAX=%p',
    (value) => {
      const { authOptions } = loadLimiterConfig({ RATE_LIMIT_AUTH_MAX: value });

      // limit=0 в express-rate-limit v8 бросает ERR_ERL_MAX_ZERO на каждом
      // запросе, отрицательный limit блокирует вход навсегда.
      expect(authOptions.limit).toBe(10);
    },
  );

  test.each(['0', '-1', 'soon'])(
    'falls back to the default window for RATE_LIMIT_WINDOW_MS=%p',
    (value) => {
      const { globalOptions } = loadLimiterConfig({ RATE_LIMIT_WINDOW_MS: value });

      expect(globalOptions.windowMs).toBe(15 * 60 * 1000);
    },
  );
});

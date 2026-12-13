'use strict';

const { redactString, redactSecrets, MASK } = require('../src/utils/redactSecrets');

describe('log redaction', () => {
  describe('redactString', () => {
    test('masks userinfo in connection URLs', () => {
      expect(redactString('redis://cache-user:s3cr3t-value@redis.internal:6379'))
        .toBe(`redis://${MASK}@redis.internal:6379`);
      expect(redactString('postgres://app:pw123456@db:5432/medchat'))
        .toBe(`postgres://${MASK}@db:5432/medchat`);
    });

    test('masks token-like query parameters but keeps the rest of the URL', () => {
      const redacted = redactString('/api/auth/reset?token=abcdef123456&lang=ru');
      expect(redacted).toBe(`/api/auth/reset?token=${MASK}&lang=ru`);
      expect(redacted).not.toContain('abcdef123456');
      expect(redacted).toContain('lang=ru');
    });

    test('masks bearer tokens and JWTs', () => {
      const bearer = redactString(`Authorization: Bearer ${'a'.repeat(24)}`);
      expect(bearer).toBe(`Authorization: Bearer ${MASK}`);

      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
      expect(redactString(`invalid jwt ${jwt}`)).toBe(`invalid jwt ${MASK}`);
    });

    test('leaves ordinary messages untouched', () => {
      expect(redactString('Validation failed for request 342dd3ee-7032')).toBe('Validation failed for request 342dd3ee-7032');
      expect(redactString('Basic authentication is required')).toBe('Basic authentication is required');
    });
  });

  describe('redactSecrets', () => {
    test('masks context keys by name', () => {
      const result = redactSecrets({
        token: 'abc',
        refreshToken: 'def',
        newPassword: 'ghi',
        clientSecret: 'jkl',
        apiKey: 'mno',
        user: { id: 7 },
      });
      expect(result.token).toBe(MASK);
      expect(result.refreshToken).toBe(MASK);
      expect(result.newPassword).toBe(MASK);
      expect(result.clientSecret).toBe(MASK);
      expect(result.apiKey).toBe(MASK);
      expect(result.user).toEqual({ id: 7 });
    });

    test('reduces Error objects to redacted name/message/stack', () => {
      const error = new Error('connect ECONNREFUSED redis://u:secretpw@redis:6379');
      error.name = 'RedisError';
      const result = redactSecrets(error);
      expect(result.name).toBe('RedisError');
      expect(result.message).toBe(`connect ECONNREFUSED redis://${MASK}@redis:6379`);
      expect(JSON.stringify(result)).not.toContain('secretpw');
    });

    test('keeps arrays and nested values, redacting strings inside them', () => {
      const result = redactSecrets({ urls: ['redis://a:b@h:6379'], meta: { dbPass: 'x', note: 'ok' } });
      expect(result.urls[0]).toBe(`redis://${MASK}@h:6379`);
      expect(result.meta.dbPass).toBe(MASK);
      expect(result.meta.note).toBe('ok');
    });
  });
});

describe('log redaction: negative cases', () => {
  const { formatError } = require('../src/utils/redactSecrets');

  test('masks userinfo whose password itself contains @', () => {
    expect(redactString('redis://:p@ss@redis.internal:6379')).toBe(`redis://${MASK}@redis.internal:6379`);
    expect(redactString('rediss://default:p@ss:word@cache:6380/0')).toBe(`rediss://${MASK}@cache:6380/0`);
  });

  test('masks every token-like query parameter and keeps the diagnostics', () => {
    const url = '/cb?token=t1&access_token=t2&refresh_token=t3&code=c4&key=k5&secret=s6&api_key=k7&page=2';
    const redacted = redactString(url);
    for (const leaked of ['t1', 't2', 't3', 'c4', 'k5', 's6', 'k7']) {
      expect(redacted).not.toContain(leaked);
    }
    expect(redacted).toContain('page=2');
  });

  test('masks Basic and non-Bearer Authorization schemes', () => {
    expect(redactString('Authorization: Basic dXNlcjpwYXNzd29yZA=='))
      .toBe(`Authorization: Basic ${MASK}`);
    expect(redactString('Authorization: Token 9f8e7d6c5b4a3210'))
      .toBe(`Authorization: Token ${MASK}`);
    expect(redactString('Authorization: Api-Key live_51H8xQ2')).toBe(`Authorization: Api-Key ${MASK}`);
  });

  test('masks credentials stringified into a message by a caller', () => {
    const json = JSON.stringify({ user: 'ana', clientSecret: 'cs-value', apiKey: 'live-key', page: 3 });
    const redacted = redactString(json);
    expect(redacted).not.toContain('cs-value');
    expect(redacted).not.toContain('live-key');
    expect(redacted).toContain('"page":3');
    expect(redactString('dsn=postgres://app:pw@db ok')).not.toContain('app:pw@db');
  });

  test('redacts Error.message, Error.stack and Error.cause', () => {
    const error = Object.assign(
      new Error('query failed for postgres://app:stackpw@db:5432/medchat'),
      { code: 'ECONNREFUSED' }
    );
    error.cause = new Error('redis://:causepw@cache:6379');

    const result = redactSecrets(error);
    const serialised = JSON.stringify(result);
    expect(serialised).not.toContain('stackpw');
    expect(serialised).not.toContain('causepw');
    expect(result.code).toBe('ECONNREFUSED');
    expect(result.cause.message).toBe(`redis://${MASK}@cache:6379`);

    const line = formatError(error);
    expect(line).not.toContain('stackpw');
    expect(line).toContain('query failed for postgres://');
  });

  test('survives cyclic context instead of walking it forever', () => {
    const context = { requestId: 'r-1' };
    context.self = context;
    context.error = new Error('boom');
    context.error.context = context;

    const result = redactSecrets(context);
    expect(result.requestId).toBe('r-1');
    expect(result.self).toBe('[circular]');
  });

  test('handles values that are not plain objects', () => {
    class Session {
      constructor() {
        this.id = 's-1';
        this.token = 'session-token';
      }
    }
    const result = redactSecrets({
      map: new Map([['apiKey', 'k'], ['page', 1]]),
      set: new Set(['redis://u:pw@h']),
      buffer: Buffer.from('raw-bytes'),
      date: new Date(0),
      session: new Session(),
    });
    expect(result.map).toEqual({ apiKey: MASK, page: 1 });
    expect(result.set).toEqual([`redis://${MASK}@h`]);
    expect(result.buffer).toBe('<Buffer 9 bytes>');
    expect(result.date).toBe('1970-01-01T00:00:00.000Z');
    expect(result.session.token).toBe(MASK);
  });

  test('logger context values carry no secrets end to end', () => {
    const logger = require('../src/utils/logger');
    const context = {
      level: 'error',
      message: 'login failed /api/auth/login?access_token=leaked-token redis://u:msgpw@redis:6379',
      body: { token: 'hunter2', clientSecret: 'cs-live' },
      error: new Error('login failed postgres://app:ctxpw@db:5432/medchat'),
    };
    const transformed = logger.format.transform(context);
    const line = transformed[Symbol.for('message')];

    for (const leaked of ['leaked-token', 'msgpw', 'hunter2', 'cs-live', 'ctxpw']) {
      expect(line).not.toContain(leaked);
    }
    expect(line).toContain('/api/auth/login');
  });

  test('legacy console calls are redacted too', () => {
    const { spawnSync } = require('node:child_process');
    const script = [
      "require('./src/utils/logger');",
      "const err = new Error('connect ECONNREFUSED postgres://app:conpw@db:5432/medchat');",
      "console.error('db failed:', err, { token: 'console-token' });",
    ].join('\n');

    const child = spawnSync(process.execPath, ['-e', script], {
      cwd: require('node:path').join(__dirname, '..'),
      encoding: 'utf8',
    });
    const output = `${child.stdout}${child.stderr}`;

    expect(child.status).toBe(0);
    expect(output).toContain('db failed:');
    expect(output).not.toContain('conpw');
    expect(output).not.toContain('console-token');
  });
});

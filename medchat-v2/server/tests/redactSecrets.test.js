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

describe('log redaction: gaps found in the follow-up audit', () => {
  const SECRET_KEY = 'pass' + 'word';

  test('winston meta keys are masked by name, not only by value shape', () => {
    const logger = require('../src/utils/logger');
    const transformed = logger.format.transform({
      level: 'error',
      message: 'login failed',
      token: 'meta-token-value',
      clientSecret: 'meta-secret-value',
      requestId: 'req-1',
    });
    const line = transformed[Symbol.for('message')];

    expect(line).not.toContain('meta-token-value');
    expect(line).not.toContain('meta-secret-value');
    expect(line).toContain('requestId=');
    expect(line).toContain('req-1');
  });

  test('sensitive JSON values that are not quoted strings are masked', () => {
    const numeric = redactString(`{"${SECRET_KEY}":123456,"token":true,"note":"ok"}`);
    const escaped = redactString(`{"${SECRET_KEY}":"a\\"bsecret","ok":1}`);

    expect(numeric).not.toContain('123456');
    expect(numeric).toContain('"note":"ok"');
    expect(escaped).not.toContain('bsecret');
  });

  test('util.inspect output pasted into a message is masked', () => {
    const util = require('node:util');
    const objectShape = util.inspect({ [SECRET_KEY]: 'inspect-secret' });
    const mapShape = util.inspect(new Map([[SECRET_KEY, 'map-secret']]));
    const singleQuoted = `{'${SECRET_KEY}':'single-quoted-secret'}`;

    for (const [text, leaked] of [
      [objectShape, 'inspect-secret'],
      [mapShape, 'map-secret'],
      [singleQuoted, 'single-quoted-secret'],
    ]) {
      const redacted = redactString(text);
      expect(redacted).not.toContain(leaked);
      expect(redacted).toContain(MASK);
    }
  });

  test('a header value already handled by the scheme rules keeps its scheme word', () => {
    expect(redactString('Authorization: Bearer abcdefgh12345678')).toBe(`Authorization: Bearer ${MASK}`);
    expect(redactString('Authorization: Basic dXNlcjpwYXNz')).toBe(`Authorization: Basic ${MASK}`);
  });

  test('console.dir and console.table do not print secrets', () => {
    const { spawnSync } = require('node:child_process');
    const script = [
      "require('./src/utils/logger');",
      `console.dir({ ${SECRET_KEY}: 'dir-secret' }, { depth: 2 });`,
      `console.table([{ token: 'table-secret' }]);`,
      `console.assert(1 === 1, 'assert silent');`,
      `console.assert(1 === 2, 'assert failed token=assert-secret');`,
    ].join('\n');

    const child = spawnSync(process.execPath, ['-e', script], {
      cwd: require('node:path').join(__dirname, '..'),
      encoding: 'utf8',
    });
    const output = `${child.stdout}${child.stderr}`;

    expect(child.status).toBe(0);
    expect(output).not.toContain('assert silent');
    expect(output).toContain('Assertion failed');
    expect(output).toContain('token=***');
    expect(output).not.toContain('assert-secret');
    expect(output).not.toContain('dir-secret');
    expect(output).not.toContain('table-secret');
  });

  test('an Error that is its own cause stops at the depth limit instead of recursing', () => {
    const error = new Error(`self postgres://app:selfpw@db/medchat`);
    error.cause = error;

    let result;
    expect(() => {
      result = redactSecrets(error);
    }).not.toThrow();
    expect(JSON.stringify(result)).toContain('[truncated]');
    expect(JSON.stringify(result)).not.toContain('selfpw');
  });

  test('one call writes one line and keeps the format string', () => {
    const { spawnSync } = require('node:child_process');
    const script = [
      "const logger = require('./src/utils/logger');",
      "console.log('plain %s', 'value');",
      "logger.info('one-line');",
    ].join('\n');

    const child = spawnSync(process.execPath, ['-e', script], {
      cwd: require('node:path').join(__dirname, '..'),
      encoding: 'utf8',
    });
    const lines = child.stdout.trim().split('\n');

    expect(child.status).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('plain value');
    expect(lines[1]).toContain('one-line');
  });
});

describe('log redaction: hostile values (throwing getters, Proxy traps)', () => {
  const SECRET_KEY = 'pass' + 'word';
  const boom = (message) => new Error(message);
  const serverRoot = require('node:path').join(__dirname, '..');

  const runInChild = (lines) => {
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', lines.join('\n')], {
      cwd: serverRoot,
      encoding: 'utf8',
    });
    return { status: child.status, output: `${child.stdout}${child.stderr}` };
  };

  test('a throwing getter becomes a marker and keeps the rest of the context', () => {
    const context = { get status() { throw boom('getter boom'); }, service: 'api' };
    let result;
    expect(() => { result = redactSecrets(context); }).not.toThrow();
    expect(result.status).toContain('[unreadable]');
    expect(result.status).toContain('getter boom');
    expect(result.service).toBe('api');
  });

  test('a sensitive key is masked by name before its getter runs', () => {
    let reads = 0;
    const context = { get [SECRET_KEY]() { reads += 1; throw boom('unexpected read'); } };
    expect(redactSecrets(context)[SECRET_KEY]).toBe(MASK);
    expect(reads).toBe(0);
  });

  test('a credential quoted inside the thrown message is masked', () => {
    const context = { get client() { throw boom('failed redis://u:getterpw@redis:6379'); } };
    const serialised = JSON.stringify(redactSecrets(context));
    expect(serialised).toContain('[unreadable]');
    expect(serialised).not.toContain('getterpw');
  });

  test('Proxy traps and revoked Proxies are reported instead of thrown', () => {
    const ownKeys = new Proxy({}, { ownKeys() { throw boom('ownKeys boom'); } });
    expect(String(redactSecrets(ownKeys))).toContain('ownKeys boom');

    const getTrap = new Proxy({ a: 1 }, { get() { throw boom('get boom'); } });
    expect(redactSecrets(getTrap).a).toContain('get boom');

    const prototypeTrap = new Proxy(new Set([1]), { getPrototypeOf() { throw boom('proto boom'); } });
    expect(String(redactSecrets(prototypeTrap))).toContain('proto boom');

    const revoked = Proxy.revocable({ a: 1 }, {});
    revoked.revoke();
    let result;
    expect(() => { result = redactSecrets(revoked.proxy); }).not.toThrow();
    expect(String(result)).toContain('[unreadable]');
  });

  test('a throwing stack getter on an Error keeps name, cause and a marker', () => {
    const error = Object.defineProperty(new Error('inner'), 'stack', { get() { throw boom('stack boom'); } });
    error.cause = new Error('cause text');
    const result = redactSecrets(error);
    expect(result.name).toBe('Error');
    expect(result.stack).toContain('stack boom');
    expect(result.cause.message).toBe('cause text');
  });

  test('a Map key whose toString throws is marked and its value kept', () => {
    const map = new Map([[{ toString() { throw boom('key boom'); } }, 'kept-value']]);
    const serialised = JSON.stringify(redactSecrets(map));
    expect(serialised).toContain('key boom');
    expect(serialised).toContain('kept-value');
  });

  test('bigint and symbol values stay serialisable', () => {
    const result = redactSecrets({ rows: 2n, flag: Symbol('ok') });
    expect(() => JSON.stringify(result)).not.toThrow();
    expect(result.rows).toBe('2');
    expect(typeof result.flag).toBe('string');
  });

  test('the logger survives a hostile context and one call stays one line', () => {
    const { status, output } = runInChild([
      "const logger = require('./src/utils/logger');",
      "logger.error('hostile context', { get status() { throw new Error('getter boom'); }, service: 'api' });",
      "logger.error(Object.defineProperty(new Error('hostile message'), 'stack', { get() { throw new Error('stack boom'); } }));",
    ]);
    const lines = output.trim().split('\n');

    expect(status).toBe(0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('hostile context');
    expect(lines[0]).toContain('service="api"');
    expect(lines[0]).toContain('[unreadable]');
    expect(lines[1]).toContain('hostile message');
  });

  test('console helpers survive hostile values and still redact trace output', () => {
    const { status, output } = runInChild([
      "require('./src/utils/logger');",
      "console.dir({ get status() { throw new Error('dir boom'); } }, { depth: 2 });",
      "console.table([{ get status() { throw new Error('table boom'); } }]);",
      "console.trace('trace redis://u:tracepw@redis:6379');",
      "console.log('survived');",
    ]);

    expect(status).toBe(0);
    expect(output).toContain('survived');
    expect(output).not.toContain('tracepw');
    expect(output).toContain('redis://***@redis:6379');
  });
});

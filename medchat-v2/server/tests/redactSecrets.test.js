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

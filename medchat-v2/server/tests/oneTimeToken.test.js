'use strict';

process.env.JWT_SECRET = 'one-time-token-test-secret';

const { hashOneTimeToken, safeHexEqual } = require('../src/utils/oneTimeToken');

describe('one-time token storage', () => {
  test('uses a keyed digest rather than persisting the raw code', () => {
    const digest = hashOneTimeToken('123456', 'phone-verification', 'user-1');

    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toContain('123456');
  });

  test('binds the digest to its purpose and user', () => {
    const digest = hashOneTimeToken('123456', 'phone-verification', 'user-1');

    expect(hashOneTimeToken('123456', 'phone-verification', 'user-2')).not.toBe(digest);
    expect(hashOneTimeToken('123456', 'password-reset')).not.toBe(digest);
  });

  test('compares valid digests safely and rejects malformed values', () => {
    const digest = hashOneTimeToken('secret', 'test');

    expect(safeHexEqual(digest, digest)).toBe(true);
    expect(safeHexEqual(digest, 'not-a-digest')).toBe(false);
    expect(safeHexEqual(null, digest)).toBe(false);
  });
});

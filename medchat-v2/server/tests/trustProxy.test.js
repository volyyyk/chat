'use strict';

const { parseTrustProxy } = require('../src/utils/trustProxy');

describe('TRUST_PROXY environment parsing', () => {
  test('parses numeric hop counts as numbers for Express', () => {
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('0')).toBe(0);
  });

  test('supports the boolean compatibility value', () => {
    expect(parseTrustProxy('true')).toBe(1);
    expect(parseTrustProxy('false')).toBe(false);
  });

  test('preserves named subnets and comma-separated CIDRs', () => {
    expect(parseTrustProxy('loopback')).toBe('loopback');
    expect(parseTrustProxy('10.0.0.0/8, 192.168.0.0/16')).toBe('10.0.0.0/8, 192.168.0.0/16');
  });

  test('leaves an unset value at Express default', () => {
    expect(parseTrustProxy(undefined)).toBeUndefined();
    expect(parseTrustProxy('')).toBeUndefined();
  });
});

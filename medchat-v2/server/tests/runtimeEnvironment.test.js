'use strict';

const {
  getAppEnvironment,
  isProductionLike,
  isTestBalanceEnabled,
} = require('../src/utils/runtimeEnvironment');

describe('runtime environment policy', () => {
  test('defaults to development when no environment is specified', () => {
    expect(getAppEnvironment({})).toBe('development');
    expect(isProductionLike({})).toBe(false);
    expect(isTestBalanceEnabled({})).toBe(true);
  });

  test('treats production and staging as production-like', () => {
    expect(isProductionLike({ APP_ENV: 'production', NODE_ENV: 'development' })).toBe(true);
    expect(isProductionLike({ APP_ENV: 'staging', NODE_ENV: 'production' })).toBe(true);
    expect(isProductionLike({ NODE_ENV: 'production' })).toBe(true);
    expect(isProductionLike({ NODE_ENV: 'production', APP_ENV: 'development' })).toBe(true);
  });

  test('allows test balance only in development, tests or explicitly opted-in staging', () => {
    expect(isTestBalanceEnabled({ NODE_ENV: 'development' })).toBe(true);
    expect(isTestBalanceEnabled({ NODE_ENV: 'test' })).toBe(true);
    expect(isTestBalanceEnabled({ APP_ENV: 'staging', TEST_BALANCE_ENABLED: 'true' })).toBe(true);
    expect(isTestBalanceEnabled({ APP_ENV: 'staging', TEST_BALANCE_ENABLED: 'false' })).toBe(false);
    expect(isTestBalanceEnabled({ APP_ENV: 'production', TEST_BALANCE_ENABLED: 'true' })).toBe(false);
    expect(isTestBalanceEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(isTestBalanceEnabled({ NODE_ENV: 'production', APP_ENV: 'development', TEST_BALANCE_ENABLED: 'true' })).toBe(false);
  });
});

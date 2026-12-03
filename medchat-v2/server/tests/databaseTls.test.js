'use strict';

jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('sequelize', () => ({
  Sequelize: jest.fn().mockImplementation(() => ({
    authenticate: jest.fn().mockResolvedValue(),
  })),
}));

describe('production PostgreSQL TLS configuration', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function loadProductionConfig(overrides = {}) {
    jest.resetModules();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      DB_HOST: 'db.example.test',
      DB_USER: 'medchat',
      DB_PASSWORD: 'synthetic-test-password',
      ...overrides,
    };
    const { Sequelize } = require('sequelize');
    require('../src/config/database');
    return Sequelize.mock.calls[0][3];
  }

  test('staging uses the production TLS and connection-pool policy', () => {
    const config = loadProductionConfig({ NODE_ENV: 'staging' });
    expect(config.dialectOptions.ssl).toEqual({ require: true, rejectUnauthorized: true });
    expect(config.pool).toMatchObject({ max: 10, min: 0 });
  });

  test('requires TLS and verifies the certificate by default', () => {
    const config = loadProductionConfig();
    expect(config.dialectOptions.ssl).toEqual({ require: true, rejectUnauthorized: true });
    expect(config.pool).toMatchObject({ max: 10, min: 0 });
  });

  test('keeps certificate verification enabled even if an unsafe opt-out is supplied', () => {
    const config = loadProductionConfig({ DB_SSL_REJECT_UNAUTHORIZED: 'false' });
    expect(config.dialectOptions.ssl).toEqual({ require: true, rejectUnauthorized: true });
  });

  test('accepts an explicit private CA bundle without disabling verification', () => {
    const ca = '-----BEGIN CERTIFICATE-----\\nTEST-CA\\n-----END CERTIFICATE-----';
    const config = loadProductionConfig({ DB_SSL_CA: ca });
    expect(config.dialectOptions.ssl).toEqual({
      require: true,
      rejectUnauthorized: true,
      ca: '-----BEGIN CERTIFICATE-----\nTEST-CA\n-----END CERTIFICATE-----',
    });
  });


  test('allows an explicit bounded pool budget for managed databases', () => {
    const config = loadProductionConfig({ DB_POOL_MAX: '4', DB_POOL_MIN: '1' });
    expect(config.pool).toMatchObject({ max: 4, min: 1 });
  });

  test('clamps the minimum pool size to the configured maximum', () => {
    const config = loadProductionConfig({ DB_POOL_MAX: '3', DB_POOL_MIN: '8' });
    expect(config.pool).toMatchObject({ max: 3, min: 3 });
  });

  test('allows TLS to be disabled only with explicit DB_SSL=false', () => {
    const config = loadProductionConfig({ DB_SSL: 'false' });
    expect(config.dialectOptions.ssl).toBe(false);
  });
});

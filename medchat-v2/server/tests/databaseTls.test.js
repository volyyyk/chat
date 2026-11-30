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
    return Sequelize.mock.calls[0][3].dialectOptions.ssl;
  }

  test('requires TLS and verifies the certificate by default', () => {
    const ssl = loadProductionConfig();
    expect(ssl).toEqual({ require: true, rejectUnauthorized: true });
  });

  test('allows certificate verification to be disabled only by explicit opt-out', () => {
    const ssl = loadProductionConfig({ DB_SSL_REJECT_UNAUTHORIZED: 'false' });
    expect(ssl).toEqual({ require: true, rejectUnauthorized: false });
  });

  test('accepts an explicit private CA bundle without disabling verification', () => {
    const ca = '-----BEGIN CERTIFICATE-----\\nTEST-CA\\n-----END CERTIFICATE-----';
    const ssl = loadProductionConfig({ DB_SSL_CA: ca });
    expect(ssl).toEqual({
      require: true,
      rejectUnauthorized: true,
      ca: '-----BEGIN CERTIFICATE-----\nTEST-CA\n-----END CERTIFICATE-----',
    });
  });

  test('allows TLS to be disabled only with explicit DB_SSL=false', () => {
    const ssl = loadProductionConfig({ DB_SSL: 'false' });
    expect(ssl).toBe(false);
  });
});

'use strict';

jest.mock('dotenv', () => ({ config: jest.fn() }));
jest.mock('sequelize', () => ({
  Sequelize: jest.fn().mockImplementation(() => ({
    authenticate: jest.fn().mockResolvedValue(),
  })),
}));

const { Sequelize } = require('sequelize');

describe('production PostgreSQL TLS configuration', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
    jest.clearAllMocks();
  });

  function loadProductionConfig() {
    jest.resetModules();
    process.env.NODE_ENV = 'production';
    process.env.DB_HOST = 'db.example.test';
    process.env.DB_USER = 'medchat';
    process.env.DB_PASSWORD = 'synthetic-test-password';
    delete process.env.DB_SSL;
    delete process.env.DB_SSL_REJECT_UNAUTHORIZED;
    require('../src/config/database');
    return Sequelize.mock.calls[0][2].dialectOptions.ssl;
  }

  test('requires TLS and verifies the certificate by default', () => {
    const ssl = loadProductionConfig();
    expect(ssl).toEqual({ require: true, rejectUnauthorized: true });
  });

  test('allows certificate verification to be disabled only by explicit opt-out', () => {
    loadProductionConfig();
    process.env.DB_SSL_REJECT_UNAUTHORIZED = 'false';
    jest.resetModules();
    require('../src/config/database');
    const ssl = Sequelize.mock.calls.at(-1)[2].dialectOptions.ssl;
    expect(ssl).toEqual({ require: true, rejectUnauthorized: false });
  });

  test('allows TLS to be disabled only with explicit DB_SSL=false', () => {
    process.env.NODE_ENV = 'production';
    process.env.DB_SSL = 'false';
    jest.resetModules();
    require('../src/config/database');
    const ssl = Sequelize.mock.calls.at(-1)[2].dialectOptions.ssl;
    expect(ssl).toBe(false);
  });
});

'use strict';

jest.mock('../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

describe('production startup guard', () => {
  const originalEnv = { ...process.env };
  let exitSpy;

  const validProductionEnv = {
    NODE_ENV: 'production',
    APP_ENV: 'production',
    JWT_SECRET: 'a'.repeat(64),
    ENCRYPTION_SECRET: 'b'.repeat(64),
    SESSION_SECRET: 'c'.repeat(64),
    DB_PASSWORD: 'database-password-long-enough',
    REDIS_PASSWORD: 'redis-password-long-enough-for-production',
    REDIS_URL: '',
    MINIO_ACCESS_KEY: 'medchat-prod',
    MINIO_SECRET_KEY: 'minio-secret-long-enough',
    FRONTEND_URL: 'https://app.example.test',
    PUBLIC_API_URL: 'https://medchat.example.test',
    PUBLIC_STORAGE_URL: 'https://storage.example.test',
    CORS_ORIGINS: 'https://medchat.example.test',
    E2E_REQUIRED: 'true',
    AUTH_COOKIE_SECURE: 'true',
    TRUST_PROXY: '2',
    TERMS_OF_SERVICE_URL: 'https://medchat.example.test/terms',
    PRIVACY_POLICY_URL: 'https://medchat.example.test/privacy',
    TEST_BALANCE_ENABLED: 'false',
  };

  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    process.env = { ...originalEnv, ...validProductionEnv };
    exitSpy = jest.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
    jest.resetModules();
  });

  test('accepts a complete production configuration', () => {
    expect(() => require('../src/config/productionGuard')).not.toThrow();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('rejects missing or weak Redis credentials', () => {
    process.env.REDIS_PASSWORD = '';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('REDIS_PASSWORD'));
  });

  test('requires TLS and a strong password for managed Redis URLs', () => {
    process.env.REDIS_URL = 'redis://user:strong-password-long-enough@redis.example.test:6379';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('REDIS_URL must use rediss://'));

    jest.resetModules();
    exitSpy.mockClear();
    process.env.REDIS_URL = 'rediss://user:strong-password-long-enough@redis.example.test:6380';
    expect(() => require('../src/config/productionGuard')).not.toThrow();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('fails closed when E2E_REQUIRED is not explicitly enabled', () => {
    process.env.E2E_REQUIRED = 'false';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('E2E_REQUIRED=true'));
  });

  test('rejects placeholder encryption and storage credentials', () => {
    process.env.ENCRYPTION_SECRET = 'CHANGE_ME_openssl_rand_hex_32';
    process.env.MINIO_SECRET_KEY = 'CHANGE_ME_minio_secret_key';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('ENCRYPTION_SECRET'));
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('MINIO_SECRET_KEY'));
  });

  test('requires canonical HTTPS origins without paths, queries or fragments', () => {
    process.env.PUBLIC_API_URL = 'https://medchat.example.test/api';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(
      expect.stringContaining('PUBLIC_API_URL must be a valid HTTPS URL')
    );

    jest.resetModules();
    exitSpy.mockClear();
    process.env.PUBLIC_API_URL = 'https://medchat.example.test';
    process.env.CORS_ORIGINS = 'https://medchat.example.test/path';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(
      expect.stringContaining('CORS_ORIGINS must contain exact HTTPS origins')
    );

    jest.resetModules();
    exitSpy.mockClear();
    process.env.CORS_ORIGINS = 'https://medchat.example.test/';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(
      expect.stringContaining('CORS_ORIGINS must contain exact HTTPS origins')
    );
  });

  test('rejects wildcard CORS, insecure cookies and HTTP legal URLs', () => {
    process.env.CORS_ORIGINS = '*';
    process.env.AUTH_COOKIE_SECURE = 'false';
    process.env.TERMS_OF_SERVICE_URL = 'http://localhost/terms';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('CORS_ORIGINS'));
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('AUTH_COOKIE_SECURE'));
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('TERMS_OF_SERVICE_URL'));
  });

  test('accepts one or two explicitly trusted proxy hops and rejects unsafe values', () => {
    process.env.TRUST_PROXY = '1';
    expect(() => require('../src/config/productionGuard')).not.toThrow();

    jest.resetModules();
    process.env.TRUST_PROXY = '3';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(
      expect.stringContaining('TRUST_PROXY must be 1')
    );
  });

  test('rejects disabled certificate verification for managed PostgreSQL', () => {
    process.env.DB_SSL_REJECT_UNAUTHORIZED = 'false';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(
      expect.stringContaining('DB_SSL_REJECT_UNAUTHORIZED=false')
    );
  });

  test('does not enforce production-only variables in development', () => {
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'development';
    delete process.env.JWT_SECRET;
    delete process.env.PUBLIC_API_URL;
    delete process.env.FRONTEND_URL;
    delete process.env.PUBLIC_STORAGE_URL;
    expect(() => require('../src/config/productionGuard')).not.toThrow();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  test('rejects test balance in production but allows it in isolated staging', () => {
    process.env.TEST_BALANCE_ENABLED = 'true';
    expect(() => require('../src/config/productionGuard')).toThrow('process.exit(1)');
    expect(require('../src/utils/logger').error).toHaveBeenCalledWith(expect.stringContaining('APP_ENV=staging'));
  });

  test('warns when test balance is explicitly enabled in staging', () => {
    process.env.APP_ENV = 'staging';
    process.env.TEST_BALANCE_ENABLED = 'true';
    require('../src/config/productionGuard');
    expect(require('../src/utils/logger').warn).toHaveBeenCalledWith(expect.stringContaining('TEST_BALANCE_ENABLED=true'));
  });
});

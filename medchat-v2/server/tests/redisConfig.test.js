'use strict';

describe('Redis connection configuration', () => {
  const originalEnv = { ...process.env };
  let client;
  let redisLibrary;

  beforeEach(() => {
    jest.resetModules();
    client = {
      on: jest.fn(),
      connect: jest.fn().mockResolvedValue(),
    };
    jest.doMock('dotenv', () => ({ config: jest.fn() }));
    jest.doMock('redis', () => ({
      createClient: jest.fn(() => client),
    }));
    redisLibrary = require('redis');
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
    jest.dontMock('redis');
    jest.dontMock('dotenv');
  });

  function load(overrides = {}) {
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      REDIS_HOST: 'redis',
      REDIS_PORT: '6379',
      REDIS_PASSWORD: '',
      REDIS_URL: '',
      REDIS_TLS: 'false',
      ...overrides,
    };
    return require('../src/config/redis');
  }

  test('uses plaintext only for a private redis:// endpoint', () => {
    expect(load()).toBe(client);
    expect(redisLibrary.createClient).toHaveBeenCalledWith({
      url: 'redis://redis:6379',
    });
  });

  test('uses TLS with certificate verification for a rediss:// URL', () => {
    load({ REDIS_URL: 'rediss://user:secret-long-enough@redis.example.test:6380', REDIS_PASSWORD: 'CHANGE_ME_should_not_override_url_auth' });
    expect(redisLibrary.createClient).toHaveBeenCalledWith({
      url: 'rediss://user:secret-long-enough@redis.example.test:6380',
      socket: { tls: true, rejectUnauthorized: true },
    });
  });

  test('supports explicitly enabled TLS for a host/port endpoint', () => {
    load({ REDIS_TLS: 'true', REDIS_PASSWORD: 'synthetic-password' });
    expect(redisLibrary.createClient).toHaveBeenCalledWith({
      url: 'rediss://redis:6379',
      password: 'synthetic-password',
      socket: { tls: true, rejectUnauthorized: true },
    });
  });

  test('does not install competing process signal handlers', () => {
    const before = {
      sigint: process.listenerCount('SIGINT'),
      sigterm: process.listenerCount('SIGTERM'),
    };
    load();
    expect(process.listenerCount('SIGINT')).toBe(before.sigint);
    expect(process.listenerCount('SIGTERM')).toBe(before.sigterm);
  });
});

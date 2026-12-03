'use strict';

const { checkReadiness } = require('../src/services/readinessService');

function dependencies(overrides = {}) {
  return {
    sequelize: { authenticate: jest.fn().mockResolvedValue() },
    redisClient: { ping: jest.fn().mockResolvedValue('PONG') },
    minioClient: { bucketExists: jest.fn().mockResolvedValue(true) },
    bucketName: 'medchat-test',
    ...overrides,
  };
}

describe('dependency-aware readiness', () => {
  test('reports ready only when PostgreSQL, Redis and object storage are available', async () => {
    const deps = dependencies();
    await expect(checkReadiness(deps)).resolves.toEqual({
      ready: true,
      checks: { database: 'ok', redis: 'ok', storage: 'ok' },
    });
    expect(deps.sequelize.authenticate).toHaveBeenCalledTimes(1);
    expect(deps.redisClient.ping).toHaveBeenCalledTimes(1);
    expect(deps.minioClient.bucketExists).toHaveBeenCalledWith('medchat-test');
  });

  test('returns unavailable when a mandatory dependency rejects', async () => {
    const deps = dependencies({
      redisClient: { ping: jest.fn().mockRejectedValue(new Error('connection refused')) },
    });
    await expect(checkReadiness(deps)).resolves.toEqual({
      ready: false,
      checks: { database: 'ok', redis: 'unavailable', storage: 'ok' },
    });
  });

  test('does not report ready when the configured bucket is missing', async () => {
    const deps = dependencies({
      minioClient: { bucketExists: jest.fn().mockResolvedValue(false) },
    });
    await expect(checkReadiness(deps)).resolves.toMatchObject({
      ready: false,
      checks: { storage: 'unavailable' },
    });
  });

  test('bounds a stalled dependency probe', async () => {
    const deps = dependencies({
      sequelize: { authenticate: () => new Promise(() => {}) },
    });
    await expect(checkReadiness({ ...deps, timeoutMs: 10 })).resolves.toMatchObject({
      ready: false,
      checks: { database: 'unavailable', redis: 'ok', storage: 'ok' },
    });
  });
});

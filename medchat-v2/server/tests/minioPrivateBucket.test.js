'use strict';

process.env.NODE_ENV = 'test';

const removeBucketPolicy = jest.fn().mockResolvedValue(undefined);
const bucketExists = jest.fn().mockResolvedValue(true);

jest.mock('minio', () => ({
  Client: jest.fn(() => ({ bucketExists, removeBucketPolicy })),
}));

describe('MinIO private bucket configuration', () => {
  test('removes legacy bucket policy on startup and exposes no public object URL helper', async () => {
    const config = require('../src/config/minio');
    await new Promise((resolve) => setImmediate(resolve));

    expect(bucketExists).toHaveBeenCalledWith(expect.any(String));
    expect(removeBucketPolicy).toHaveBeenCalledWith(expect.any(String));
    expect(config.getFileUrl).toBeUndefined();
  });
});

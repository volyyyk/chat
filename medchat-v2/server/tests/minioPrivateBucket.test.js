'use strict';

process.env.NODE_ENV = 'test';

const mockMakeBucket = jest.fn().mockResolvedValue(undefined);
const mockBucketExists = jest.fn().mockResolvedValue(false);

jest.mock('minio', () => ({
  Client: jest.fn(() => ({ bucketExists: mockBucketExists, makeBucket: mockMakeBucket })),
}));

describe('MinIO private bucket configuration', () => {
  test('creates the bucket when missing and exposes no public object URL helper', async () => {
    const config = require('../src/config/minio');
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockBucketExists).toHaveBeenCalledWith(expect.any(String));
    expect(mockMakeBucket).toHaveBeenCalledWith(expect.any(String));
    expect(config.getFileUrl).toBeUndefined();
    expect(config.minioClient).toBeDefined();
  });
});

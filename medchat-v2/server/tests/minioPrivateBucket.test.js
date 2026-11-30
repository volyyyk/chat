'use strict';

process.env.NODE_ENV = 'test';

const mockRemoveBucketPolicy = jest.fn().mockResolvedValue(undefined);
const mockBucketExists = jest.fn().mockResolvedValue(true);

jest.mock('minio', () => ({
  Client: jest.fn(() => ({ mockBucketExists, mockRemoveBucketPolicy })),
}));

describe('MinIO private bucket configuration', () => {
  test('removes legacy bucket policy on startup and exposes no public object URL helper', async () => {
    const config = require('../src/config/minio');
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockBucketExists).toHaveBeenCalledWith(expect.any(String));
    expect(mockRemoveBucketPolicy).toHaveBeenCalledWith(expect.any(String));
    expect(config.getFileUrl).toBeUndefined();
  });
});

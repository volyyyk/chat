'use strict';

const mockSend = jest.fn();

jest.mock('@aws-sdk/client-s3', () => {
  class Command {
    constructor(input) { this.input = input; }
  }
  return {
    S3Client: jest.fn(() => ({ send: mockSend })),
    HeadBucketCommand: class HeadBucketCommand extends Command {},
    CreateBucketCommand: class CreateBucketCommand extends Command {},
    PutObjectCommand: class PutObjectCommand extends Command {},
    GetObjectCommand: class GetObjectCommand extends Command {},
    DeleteObjectCommand: class DeleteObjectCommand extends Command {},
    HeadObjectCommand: class HeadObjectCommand extends Command {},
  };
});

describe('private S3-compatible bucket initialization', () => {
  beforeEach(() => {
    jest.resetModules();
    mockSend.mockReset();
  });

  test('creates a private bucket when it does not exist', async () => {
    mockSend
      .mockRejectedValueOnce(Object.assign(new Error('missing'), {
        name: 'NotFound',
        $metadata: { httpStatusCode: 404 },
      }))
      .mockResolvedValueOnce({});

    let config;
    jest.isolateModules(() => {
      config = require('../src/config/minio');
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSend).not.toHaveBeenCalled();

    await config.startBucketInitialization();

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
    expect(mockSend.mock.calls[1][0].constructor.name).toBe('CreateBucketCommand');
    expect(config.getFileUrl).toBeUndefined();
    expect(config.minioClient).toBeDefined();
  });

  test('honors an explicit in-network HTTP endpoint in production', async () => {
    const original = {
      NODE_ENV: process.env.NODE_ENV,
      MINIO_ENDPOINT: process.env.MINIO_ENDPOINT,
      MINIO_ACCESS_KEY: process.env.MINIO_ACCESS_KEY,
      MINIO_SECRET_KEY: process.env.MINIO_SECRET_KEY,
    };
    process.env.NODE_ENV = 'production';
    process.env.MINIO_ENDPOINT = 'http://minio:9000';
    process.env.MINIO_ACCESS_KEY = 'ci-access';
    process.env.MINIO_SECRET_KEY = 'ci-secret';
    mockSend.mockResolvedValue({});

    try {
      let sdk;
      jest.isolateModules(() => {
        sdk = require('@aws-sdk/client-s3');
        require('../src/config/minio');
      });
      expect(sdk.S3Client.mock.calls.at(-1)[0]).toMatchObject({
        endpoint: 'http://minio:9000',
        credentials: { accessKeyId: 'ci-access', secretAccessKey: 'ci-secret' },
      });
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('fails fast in production when MinIO credentials are missing', () => {
    const original = {
      NODE_ENV: process.env.NODE_ENV,
      MINIO_ENDPOINT: process.env.MINIO_ENDPOINT,
      MINIO_ACCESS_KEY: process.env.MINIO_ACCESS_KEY,
      MINIO_SECRET_KEY: process.env.MINIO_SECRET_KEY,
    };
    process.env.NODE_ENV = 'production';
    process.env.MINIO_ENDPOINT = 'http://minio:9000';
    delete process.env.MINIO_ACCESS_KEY;
    delete process.env.MINIO_SECRET_KEY;

    try {
      jest.isolateModules(() => {
        expect(() => require('../src/config/minio')).toThrow(
          'MINIO_ACCESS_KEY and MINIO_SECRET_KEY are required in production',
        );
      });
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('staging requires an explicit endpoint and non-default credentials', () => {
    const original = {
      NODE_ENV: process.env.NODE_ENV,
      APP_ENV: process.env.APP_ENV,
      MINIO_ENDPOINT: process.env.MINIO_ENDPOINT,
      MINIO_ACCESS_KEY: process.env.MINIO_ACCESS_KEY,
      MINIO_SECRET_KEY: process.env.MINIO_SECRET_KEY,
    };
    process.env.NODE_ENV = 'staging';
    process.env.APP_ENV = 'staging';
    process.env.MINIO_ENDPOINT = 'http://minio:9000';
    delete process.env.MINIO_ACCESS_KEY;
    delete process.env.MINIO_SECRET_KEY;

    try {
      jest.isolateModules(() => {
        expect(() => require('../src/config/minio')).toThrow(
          'MINIO_ACCESS_KEY and MINIO_SECRET_KEY are required in production',
        );
      });
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('does not create a bucket that already exists', async () => {
    mockSend.mockResolvedValueOnce({});
    jest.isolateModules(() => {
      require('../src/config/minio');
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSend).not.toHaveBeenCalled();

    const { startBucketInitialization } = require('../src/config/minio');
    await startBucketInitialization();

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
  });
});

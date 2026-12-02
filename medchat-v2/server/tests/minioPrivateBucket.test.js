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

const sdk = require('@aws-sdk/client-s3');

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

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[0][0].constructor.name).toBe('HeadBucketCommand');
    expect(mockSend.mock.calls[1][0].constructor.name).toBe('CreateBucketCommand');
    expect(config.getFileUrl).toBeUndefined();
    expect(config.minioClient).toBeDefined();
  });

  test('does not create a bucket that already exists', async () => {
    mockSend.mockResolvedValueOnce({});
    jest.isolateModules(() => {
      require('../src/config/minio');
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(sdk.HeadBucketCommand);
  });
});

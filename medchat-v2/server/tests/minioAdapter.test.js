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
const { minioClient } = require('../src/config/minio');

describe('S3-compatible private storage adapter', () => {
  beforeEach(() => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({});
  });

  test('putObject maps AWS-style params and resolves the ETag callback', (done) => {
    mockSend.mockResolvedValueOnce({ ETag: '"etag-1"' });
    minioClient.putObject(
      { Bucket: 'private-bucket', Key: 'object.bin', Body: Buffer.from('data'), ContentLength: 4, ContentType: 'application/octet-stream' },
      (error, etag) => {
        expect(error).toBeNull();
        expect(etag).toBe('"etag-1"');
        const command = mockSend.mock.calls[0][0];
        expect(command).toBeInstanceOf(sdk.PutObjectCommand);
        expect(command.input).toMatchObject({
          Bucket: 'private-bucket',
          Key: 'object.bin',
          ContentLength: 4,
          ContentType: 'application/octet-stream',
        });
        done();
      },
    );
  });

  test('getObject returns the response stream through the callback', (done) => {
    const body = { pipe: jest.fn() };
    mockSend.mockResolvedValueOnce({ Body: body });
    minioClient.getObject({ Bucket: 'private-bucket', Key: 'object.bin' }, (error, stream) => {
      expect(error).toBeNull();
      expect(stream).toBe(body);
      expect(mockSend.mock.calls[0][0]).toBeInstanceOf(sdk.GetObjectCommand);
      done();
    });
  });

  test('removeObject supports params and legacy positional calls', async () => {
    await minioClient.removeObject({ Bucket: 'private-bucket', Key: 'one.bin' });
    await minioClient.removeObject('private-bucket', 'two.bin');
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(sdk.DeleteObjectCommand);
    expect(mockSend.mock.calls[0][0].input).toEqual({ Bucket: 'private-bucket', Key: 'one.bin' });
    expect(mockSend.mock.calls[1][0].input).toEqual({ Bucket: 'private-bucket', Key: 'two.bin' });
  });

  test('statObject exposes the content length using the legacy size field', async () => {
    mockSend.mockResolvedValueOnce({ ContentLength: 42, ContentType: 'application/octet-stream' });
    await expect(minioClient.statObject('private-bucket', 'object.bin')).resolves.toMatchObject({
      ContentLength: 42,
      size: 42,
    });
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(sdk.HeadObjectCommand);
  });

  test('bucketExists returns false only for a missing bucket', async () => {
    mockSend.mockRejectedValueOnce(Object.assign(new Error('missing'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 },
    }));
    await expect(minioClient.bucketExists('missing-bucket')).resolves.toBe(false);
    mockSend.mockRejectedValueOnce(new Error('network unavailable'));
    await expect(minioClient.bucketExists('private-bucket')).rejects.toThrow('network unavailable');
  });

  test('makeBucket issues CreateBucketCommand', async () => {
    await minioClient.makeBucket('private-bucket');
    expect(mockSend.mock.calls[0][0]).toBeInstanceOf(sdk.CreateBucketCommand);
    expect(mockSend.mock.calls[0][0].input).toEqual({ Bucket: 'private-bucket' });
  });
});

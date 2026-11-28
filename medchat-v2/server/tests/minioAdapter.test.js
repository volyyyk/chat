// Regression: controllers call putObject/getObject/removeObject AWS-SDK style
// ({ Bucket, Key, ... }, cb); minio 7.x expects positional args. Uploads failed
// with "Invalid bucket name: [object Object]".
const mockRaw = {
  putObject: jest.fn(() => Promise.resolve({ etag: 'e1' })),
  getObject: jest.fn(() => Promise.resolve('stream')),
  removeObject: jest.fn(() => Promise.resolve()),
  bucketExists: jest.fn(() => Promise.resolve(true)),
  setBucketPolicy: jest.fn(() => Promise.resolve()),
  makeBucket: jest.fn(() => Promise.resolve()),
};
jest.mock('minio', () => ({ Client: jest.fn(() => mockRaw) }));

const { minioClient } = require('../src/config/minio');

describe('minio adapter', () => {
  beforeEach(() => jest.clearAllMocks());

  test('putObject with params object maps to positional args and calls back', (done) => {
    minioClient.putObject(
      { Bucket: 'b', Key: 'k', Body: 'body', ContentLength: 4, ContentType: 'text/plain' },
      (err, res) => {
        expect(err).toBeNull();
        expect(res).toEqual({ etag: 'e1' });
        expect(mockRaw.putObject).toHaveBeenCalledWith('b', 'k', 'body', 4, { 'Content-Type': 'text/plain' });
        done();
      }
    );
  });

  test('getObject and removeObject accept params object', async () => {
    const stream = await new Promise((resolve, reject) =>
      minioClient.getObject({ Bucket: 'b', Key: 'k' }, (e, s) => (e ? reject(e) : resolve(s))));
    expect(stream).toBe('stream');
    expect(mockRaw.getObject).toHaveBeenCalledWith('b', 'k');
    await new Promise((resolve, reject) =>
      minioClient.removeObject({ Bucket: 'b', Key: 'k' }, (e) => (e ? reject(e) : resolve())));
    expect(mockRaw.removeObject).toHaveBeenCalledWith('b', 'k');
  });

  test('positional calls still pass through unchanged', async () => {
    await minioClient.removeObject('b', 'k');
    expect(mockRaw.removeObject).toHaveBeenCalledWith('b', 'k');
  });

  test('errors reach the callback', (done) => {
    mockRaw.getObject.mockImplementationOnce(() => Promise.reject(new Error('boom')));
    minioClient.getObject({ Bucket: 'b', Key: 'k' }, (err) => {
      expect(err.message).toBe('boom');
      done();
    });
  });
});

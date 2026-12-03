'use strict';

process.env.NODE_ENV = 'test';

const { Readable } = require('node:stream');

jest.mock('../src/models', () => ({
  User: { findByPk: jest.fn() },
}));

jest.mock('../src/config/minio', () => ({
  minioClient: {
    statObject: jest.fn(),
    getObject: jest.fn(),
    putObject: jest.fn(),
    removeObject: jest.fn(),
  },
  bucketName: 'medchat-files',
}));

const express = require('express');
const request = require('supertest');
const models = require('../src/models');
const { minioClient } = require('../src/config/minio');
const UserController = require('../src/controllers/userController');
const { notFound, errorHandler } = require('../src/middleware/errorHandler');

const binaryParser = (response, callback) => {
  const chunks = [];
  response.on('data', (chunk) => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
};

const app = express();
app.get('/api/users/:id/avatar', UserController.getAvatar);
app.use(notFound);
app.use(errorHandler);

describe('private MinIO avatar proxy', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.User.findByPk.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      avatar: 'https://api.example.test/api/users/00000000-0000-4000-8000-000000000001/avatar',
    });
    minioClient.statObject.mockResolvedValue({
      ContentType: 'image/png',
      ContentLength: 5,
    });
    minioClient.getObject.mockImplementation((params, callback) => {
      callback(null, Readable.from([Buffer.from('image')]));
    });
  });

  it('streams the stable per-user object without exposing the MinIO endpoint', async () => {
    const response = await request(app)
      .get('/api/users/00000000-0000-4000-8000-000000000001/avatar')
      .buffer(true)
      .parse(binaryParser);

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('image/png');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['cache-control']).toContain('public');
    expect(response.body).toEqual(Buffer.from('image'));
    expect(minioClient.statObject).toHaveBeenCalledWith(
      'medchat-files',
      'avatars/00000000-0000-4000-8000-000000000001',
    );
    expect(minioClient.getObject).toHaveBeenCalledWith(
      {
        Bucket: 'medchat-files',
        Key: 'avatars/00000000-0000-4000-8000-000000000001',
      },
      expect.any(Function),
    );
  });

  it('supports legacy direct-MinIO avatar URLs while old records are migrated', async () => {
    models.User.findByPk.mockResolvedValue({
      id: '00000000-0000-4000-8000-000000000001',
      avatar: 'http://minio:9000/medchat-files/avatars/legacy-user.png',
    });

    const response = await request(app)
      .get('/api/users/00000000-0000-4000-8000-000000000001/avatar');

    expect(response.status).toBe(200);
    expect(minioClient.statObject).toHaveBeenCalledWith(
      'medchat-files',
      'avatars/legacy-user.png',
    );
  });

  it('rejects malformed user IDs before querying PostgreSQL', async () => {
    const response = await request(app).get('/api/users/not-a-uuid/avatar');

    expect(response.status).toBe(404);
    expect(models.User.findByPk).not.toHaveBeenCalled();
  });

  it('returns 404 when the user has no avatar', async () => {
    models.User.findByPk.mockResolvedValue({ id: '00000000-0000-4000-8000-000000000001', avatar: null });

    const response = await request(app)
      .get('/api/users/00000000-0000-4000-8000-000000000001/avatar');

    expect(response.status).toBe(404);
    expect(minioClient.statObject).not.toHaveBeenCalled();
  });

  it('refuses non-image objects even if present in the avatar prefix', async () => {
    minioClient.statObject.mockResolvedValue({
      ContentType: 'application/pdf',
      ContentLength: 5,
    });

    const response = await request(app)
      .get('/api/users/00000000-0000-4000-8000-000000000001/avatar');

    expect(response.status).toBe(415);
    expect(minioClient.getObject).not.toHaveBeenCalled();
  });
});

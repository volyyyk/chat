/**
 * check-username / check-email: тело запроса попадает в where Sequelize,
 * поэтому нестроковые значения должны отсекаться до запроса (иначе объект
 * превращается в набор операторов $ne/$like и падает в 500).
 */
process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => ({
  User: { findOne: jest.fn() },
}));

// This controller test exercises request validation only; do not load the
// production MinIO SDK (which is ESM-aware on Node 26) or initialize storage.
jest.mock('minio', () => ({
  Client: jest.fn(() => ({
    bucketExists: jest.fn().mockResolvedValue(true),
    makeBucket: jest.fn().mockResolvedValue(undefined),
  })),
}));

jest.mock('../src/middleware/errorHandler', () => {
  const actual = jest.requireActual('../src/middleware/errorHandler');
  return { ...actual, errorHandler: actual.errorHandler };
});

const express = require('express');
const request = require('supertest');
const models = require('../src/models');
const UserController = require('../src/controllers/userController');
const { notFound, errorHandler } = require('../src/middleware/errorHandler');

const app = express();
app.use(express.json());
app.post('/check-username', UserController.checkUsername);
app.post('/check-email', UserController.checkEmail);
app.use(notFound);
app.use(errorHandler);

describe('user lookup validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'test';
  });

  it('rejects an object payload instead of querying with it', async () => {
    const res = await request(app).post('/check-username').send({ username: { $ne: null } });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(models.User.findOne).not.toHaveBeenCalled();
  });

  it('rejects a missing username', async () => {
    const res = await request(app).post('/check-username').send({});

    expect(res.status).toBe(400);
    expect(models.User.findOne).not.toHaveBeenCalled();
  });

  it('trims and queries a string username', async () => {
    models.User.findOne.mockResolvedValue(null);
    const res = await request(app).post('/check-username').send({ username: '  doctor1  ' });

    expect(res.status).toBe(200);
    expect(res.body.data.available).toBe(true);
    expect(models.User.findOne).toHaveBeenCalledWith({ where: { username: 'doctor1' } });
  });

  it('rejects an object payload for email', async () => {
    const res = await request(app).post('/check-email').send({ email: { $like: '%' } });

    expect(res.status).toBe(400);
    expect(models.User.findOne).not.toHaveBeenCalled();
  });
});

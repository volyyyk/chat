/**
 * Encrypted key backup: device transfer must never leak key material and must
 * never cross user boundaries. The blob is opaque to the server, so the only
 * things worth testing here are ownership, size limits and KDF parameters.
 */
process.env.NODE_ENV = 'test';

const fakeRow = (overrides = {}) => ({
  id: 'backup-1',
  userId: 'user-a',
  keyId: 'device-aaaaaaaa',
  version: 1,
  kdf: 'PBKDF2-SHA256',
  kdfIterations: 600000,
  salt: Buffer.alloc(16, 1).toString('base64'),
  nonce: Buffer.alloc(12, 2).toString('base64'),
  ciphertext: Buffer.alloc(64, 3).toString('base64'),
  updatedAt: new Date('2026-11-30T00:00:00Z'),
  update: jest.fn().mockResolvedValue(undefined),
  ...overrides,
});

jest.mock('../../src/models', () => ({
  sequelize: {
    transaction: jest.fn(),
  },
  KeyBackup: {
    findOne: jest.fn(),
    findAll: jest.fn(),
    create: jest.fn(),
    destroy: jest.fn(),
  },
}));

jest.mock('../../src/middleware/errorHandler', () => ({
  AppError: class AppError extends Error {
    constructor(message, status, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
}));

const express = require('express');
const request = require('supertest');
const models = require('../../src/models');
const KeyBackupController = require('../../src/controllers/keyBackupController');
const { validate } = require('../../src/middleware/validation');
const { keyBackupSchema, keyBackupParamsSchema } = require('../../src/validators/key');

const deviceKeyId = 'device-aaaaaaaa';

const validBody = () => ({
  version: 1,
  kdf: 'PBKDF2-SHA256',
  iterations: 600000,
  salt: Buffer.alloc(16, 1).toString('base64'),
  nonce: Buffer.alloc(12, 2).toString('base64'),
  ciphertext: Buffer.alloc(64, 3).toString('base64'),
});

let currentUser;
const app = express();

app.use(express.json());
app.use((req, res, next) => {
  req.user = currentUser;
  next();
});
app.put('/api/keys/backup/:keyId',
  validate(keyBackupParamsSchema, 'params'),
  validate(keyBackupSchema),
  (req, res, next) => KeyBackupController.putBackup(req, res, next));
app.get('/api/keys/backup', (req, res, next) =>
  KeyBackupController.listBackups(req, res, next));
app.get('/api/keys/backup/:keyId',
  validate(keyBackupParamsSchema, 'params'),
  (req, res, next) => KeyBackupController.getBackup(req, res, next));
app.delete('/api/keys/backup/:keyId',
  validate(keyBackupParamsSchema, 'params'),
  (req, res, next) => KeyBackupController.deleteBackup(req, res, next));
app.use((error, req, res, next) => {
  res.status(error.status || 500).json({ message: error.message, code: error.code });
});

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = { id: 'user-a', role: 'doctor' };
  models.sequelize.transaction.mockImplementation(async (fn) => fn({ LOCK: { UPDATE: 'UPDATE' } }));
});

describe('PUT /api/keys/backup/:keyId', () => {
  test('creates a backup scoped to the caller and returns no ciphertext', async () => {
    models.KeyBackup.findOne.mockResolvedValue(null);
    models.KeyBackup.create.mockResolvedValue(fakeRow());

    const res = await request(app)
      .put(`/api/keys/backup/${deviceKeyId}`)
      .send(validBody());

    expect(res.status).toBe(201);
    expect(models.KeyBackup.create).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-a', keyId: deviceKeyId }),
      expect.anything()
    );
    expect(res.body.data).not.toHaveProperty('ciphertext');
    expect(res.body.data).not.toHaveProperty('salt');
  });

  test('replaces an existing backup for the same user and key', async () => {
    const existing = fakeRow();
    models.KeyBackup.findOne.mockResolvedValue(existing);

    const res = await request(app)
      .put(`/api/keys/backup/${deviceKeyId}`)
      .send(validBody());

    expect(res.status).toBe(200);
    expect(existing.update).toHaveBeenCalled();
    expect(models.KeyBackup.create).not.toHaveBeenCalled();
  });

  test('rejects ciphertext above the size limit', async () => {
    const body = validBody();
    body.ciphertext = Buffer.alloc(64 * 1024 + 1, 3).toString('base64');

    const res = await request(app).put(`/api/keys/backup/${deviceKeyId}`).send(body);

    expect(res.status).toBe(400);
    expect(models.KeyBackup.create).not.toHaveBeenCalled();
  });

  test('rejects a too-short nonce (GCM requires 12 bytes)', async () => {
    const body = validBody();
    body.nonce = Buffer.alloc(8, 2).toString('base64');

    const res = await request(app).put(`/api/keys/backup/${deviceKeyId}`).send(body);

    expect(res.status).toBe(400);
    expect(models.KeyBackup.create).not.toHaveBeenCalled();
  });
});

describe('GET /api/keys/backup', () => {
  test('lists only metadata for the caller', async () => {
    models.KeyBackup.findAll.mockResolvedValue([fakeRow()]);

    const res = await request(app).get('/api/keys/backup');

    expect(res.status).toBe(200);
    expect(models.KeyBackup.findAll).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-a' } })
    );
    expect(res.body.data[0]).not.toHaveProperty('ciphertext');
    expect(res.body.data[0].keyId).toBe(deviceKeyId);
  });
});

describe('GET /api/keys/backup/:keyId', () => {
  test('returns the encrypted blob to its owner', async () => {
    models.KeyBackup.findOne.mockResolvedValue(fakeRow());

    const res = await request(app).get(`/api/keys/backup/${deviceKeyId}`);

    expect(res.status).toBe(200);
    expect(models.KeyBackup.findOne).toHaveBeenCalledWith({
      where: { userId: 'user-a', keyId: deviceKeyId },
    });
    expect(res.body.data.ciphertext).toBe(fakeRow().ciphertext);
  });

  test("answers 404 for another user's key, like a missing one", async () => {
    models.KeyBackup.findOne.mockResolvedValue(null);

    const res = await request(app).get(`/api/keys/backup/${deviceKeyId}`);

    expect(res.status).toBe(404);
    expect(models.KeyBackup.findOne).toHaveBeenCalledWith({
      where: { userId: 'user-a', keyId: deviceKeyId },
    });
  });
});

describe('DELETE /api/keys/backup/:keyId', () => {
  test('deletes only the caller backup and reports 404 otherwise', async () => {
    models.KeyBackup.destroy.mockResolvedValueOnce(1);
    const ok = await request(app).delete(`/api/keys/backup/${deviceKeyId}`);
    expect(ok.status).toBe(200);
    expect(models.KeyBackup.destroy).toHaveBeenCalledWith({
      where: { userId: 'user-a', keyId: deviceKeyId },
      force: true,
    });

    models.KeyBackup.destroy.mockResolvedValueOnce(0);
    const missing = await request(app).delete('/api/keys/backup/device-bbbbbbbb');
    expect(missing.status).toBe(404);
  });
});

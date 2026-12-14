/**
 * Security tests: изоляция файлов между пользователями (гостями) и
 * одноразовость токенов переноса данных. Никакой гость не должен получить
 * доступ к файлам и данным предшественника или другого гостя.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'file-test-secret';

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

jest.mock('../../src/config/minio', () => ({
  minioClient: { putObject: jest.fn(), getObject: jest.fn(), removeObject: jest.fn() },
  bucketName: 'test-bucket',
  FILE_TYPES: {},
}));

jest.mock('../../src/models', () => ({
  Chat: { findByPk: jest.fn(), findAll: jest.fn() },
  ChatParticipant: { findOne: jest.fn(), findAll: jest.fn() },
  File: { findByPk: jest.fn(), findAndCountAll: jest.fn(), create: jest.fn(), update: jest.fn(), destroy: jest.fn() },
  User: { findByPk: jest.fn(), findOne: jest.fn() },
  Patient: { findOne: jest.fn(), findByPk: jest.fn() },
  Doctor: { findByPk: jest.fn(), findAll: jest.fn() },
  DataTransfer: { create: jest.fn(), findOne: jest.fn(), update: jest.fn() },
  RefreshToken: { create: jest.fn(), findOne: jest.fn(), destroy: jest.fn() },
  Session: { create: jest.fn(), destroy: jest.fn() },
  Sequelize: { Op: { or: 'or', and: 'and', in: 'in', iLike: 'iLike', gt: 'gt', lt: 'lt' } },
  sequelize: { transaction: jest.fn((callback) => callback({ LOCK: { UPDATE: 'UPDATE' } })) },
}));

const request = require('supertest');
const express = require('express');
const models = require('../../src/models');
const FileController = require('../../src/controllers/fileController');
const { minioClient } = require('../../src/config/minio');
const GuestController = require('../../src/controllers/guestController');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');

let currentUser = null;
const originalE2ERequired = process.env.E2E_REQUIRED;

const fileApp = express();
fileApp.use(express.json());
fileApp.use((req, res, next) => { req.user = currentUser; next(); });
fileApp.get('/api/files', (req, res, next) => FileController.list(req, res, next));
fileApp.get('/api/files/:id', (req, res, next) => FileController.getById(req, res, next));
fileApp.get('/api/files/:id/download', (req, res, next) => FileController.download(req, res, next));
fileApp.get('/api/files/:id/url', (req, res, next) => FileController.getUrl(req, res, next));
fileApp.get('/api/files/patient/:patientId', (req, res, next) => FileController.listByPatient(req, res, next));
fileApp.use(notFound);
fileApp.use(errorHandler);

const guestApp = express();
guestApp.use(express.json());
guestApp.use((req, res, next) => { req.user = currentUser; next(); });
guestApp.post('/api/guest/transfer/init', (req, res, next) => GuestController.transferInit(req, res, next));
guestApp.post('/api/guest/transfer/:token/blob', (req, res, next) => GuestController.transferBlob(req, res, next));
guestApp.post('/api/guest/transfer/consume', (req, res, next) => GuestController.transferConsume(req, res, next));
guestApp.use(notFound);
guestApp.use(errorHandler);

// Файл гостя A в его чате (дефолтная видимость shared)
const guestAFile = {
  id: 'f-1',
  ownerId: 'pat-A',
  uploaderId: 'user-A',
  visibility: 'shared',
  chatId: 'chat-1',
  downloadCount: 0,
  update: jest.fn(),
};

const chatA = { id: 'chat-1', doctorId: 'doc-1', patientId: 'pat-A', clinicId: null };

const guestA = { id: 'user-A', role: 'patient', patientId: 'pat-A', doctorId: null };
const guestB = { id: 'user-B', role: 'patient', patientId: 'pat-B', doctorId: null };

beforeEach(() => {
  process.env.E2E_REQUIRED = 'false';
  jest.clearAllMocks();
  models.Chat.findByPk.mockResolvedValue(chatA);
  models.ChatParticipant.findOne.mockResolvedValue(null);
});

afterAll(() => {
  if (originalE2ERequired === undefined) delete process.env.E2E_REQUIRED;
  else process.env.E2E_REQUIRED = originalE2ERequired;
});

describe('File isolation (controllers/fileController.js)', () => {
  test('E2E mode rejects file uploads without a chat key-delivery context', async () => {
    const previous = process.env.E2E_REQUIRED;
    process.env.E2E_REQUIRED = 'true';
    const tempPath = require('node:path').join(require('node:os').tmpdir(), 'medchat-no-chat-upload-test.tmp');
    require('node:fs').writeFileSync(tempPath, 'ciphertext payload');
    const req = {
      body: { visibility: 'shared' },
      user: { id: 'doctor-user', role: 'doctor', doctorId: 'doc-1' },
      file: { path: tempPath, size: 64, originalname: 'payload.bin', mimetype: 'application/octet-stream' },
      get: (name) => (name.toLowerCase() === 'x-medchat-e2e-file' ? '2' : undefined),
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    try {
      await FileController.upload(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'E2E_CHAT_REQUIRED' }));
      expect(minioClient.putObject).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.E2E_REQUIRED;
      else process.env.E2E_REQUIRED = previous;
    }
  });

  test('E2E mode rejects plaintext file uploads before object storage', async () => {
    const previous = process.env.E2E_REQUIRED;
    process.env.E2E_REQUIRED = 'true';
    const tempPath = require('node:path').join(require('node:os').tmpdir(), 'medchat-plaintext-upload-test.tmp');
    require('node:fs').writeFileSync(tempPath, 'plaintext medical file');
    const req = {
      body: { chatId: 'chat-1', visibility: 'shared' },
      user: { id: 'doctor-user', role: 'doctor', doctorId: 'doc-1' },
      file: { path: tempPath, size: 21, originalname: 'record.pdf', mimetype: 'application/pdf' },
      get: () => undefined,
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    try {
      await FileController.upload(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ code: 'E2E_FILE_REQUIRED' }));
      expect(minioClient.putObject).not.toHaveBeenCalled();
      expect(models.File.create).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.E2E_REQUIRED;
      else process.env.E2E_REQUIRED = previous;
    }
  });

  test('E2E mode accepts application/octet-stream only with the file-encryption header', async () => {
    const previous = process.env.E2E_REQUIRED;
    process.env.E2E_REQUIRED = 'true';
    const tempPath = require('node:path').join(require('node:os').tmpdir(), 'medchat-e2e-upload-test.tmp');
    require('node:fs').writeFileSync(tempPath, 'x'.repeat(64));
    minioClient.putObject.mockImplementation((params, callback) => {
      params.Body.once('error', callback);
      params.Body.once('end', () => callback(null, 'etag-test'));
      params.Body.resume();
    });
    models.File.create.mockResolvedValue({ id: 'file-e2e', isEncrypted: true });
    const req = {
      body: { chatId: 'chat-1', visibility: 'shared', type: 'doctor_upload' },
      user: { id: 'doctor-user', role: 'doctor', doctorId: 'doc-1' },
      file: { path: tempPath, size: 64, originalname: 'payload.bin', mimetype: 'application/octet-stream' },
      get: (name) => (name.toLowerCase() === 'x-medchat-e2e-file' ? '2' : undefined),
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    try {
      await FileController.upload(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(models.File.create).toHaveBeenCalledWith(expect.objectContaining({ isEncrypted: true, mimeType: 'application/octet-stream' }));
      expect(res.status).toHaveBeenCalledWith(201);
    } finally {
      if (previous === undefined) delete process.env.E2E_REQUIRED;
      else process.env.E2E_REQUIRED = previous;
      try { require('node:fs').unlinkSync(tempPath); } catch (_error) { /* already removed */ }
    }
  });

  test('чужой гость не может скачать shared-файл из чужого чата (403)', async () => {
    currentUser = guestB;
    models.File.findByPk.mockResolvedValue(guestAFile);
    const res = await request(fileApp).get('/api/files/f-1/download');
    expect(res.status).toBe(403);
  });

  test('чужой гость не может прочитать метаданные файла (403)', async () => {
    currentUser = guestB;
    models.File.findByPk.mockResolvedValue(guestAFile);
    const res = await request(fileApp).get('/api/files/f-1');
    expect(res.status).toBe(403);
  });

  test('владелец файла из своего чата получает доступ (200)', async () => {
    currentUser = guestA;
    models.File.findByPk.mockResolvedValue(guestAFile);
    const res = await request(fileApp).get('/api/files/f-1');
    expect(res.status).toBe(200);
  });

  test('URL файла остаётся на защищённом API download endpoint', async () => {
    currentUser = guestA;
    models.File.findByPk.mockResolvedValue(guestAFile);
    const res = await request(fileApp).get('/api/files/f-1/url');
    expect(res.status).toBe(200);
    expect(res.body.url).toBe('/api/files/f-1/download');
    expect(res.body.url).not.toContain('minio');
    expect(res.body.url).not.toContain('token=');
  });

  test('чужой пользователь не получает URL защищённого файла', async () => {
    currentUser = guestB;
    models.File.findByPk.mockResolvedValue(guestAFile);
    const res = await request(fileApp).get('/api/files/f-1/url');
    expect(res.status).toBe(403);
  });

  test('shared-файл без чата недоступен постороннему (403)', async () => {
    currentUser = guestB;
    models.File.findByPk.mockResolvedValue({ ...guestAFile, chatId: null });
    const res = await request(fileApp).get('/api/files/f-1/download');
    expect(res.status).toBe(403);
  });

  test('public-файл доступен любому авторизованному (200)', async () => {
    currentUser = guestB;
    models.File.findByPk.mockResolvedValue({ ...guestAFile, chatId: null, visibility: 'public' });
    const res = await request(fileApp).get('/api/files/f-1');
    expect(res.status).toBe(200);
  });

  test('doctor_only file is visible to the chat doctor but not a non-owner patient', async () => {
    const doctor = { id: 'doctor-user', role: 'doctor', doctorId: 'doc-1', patientId: null };
    const patient = { id: 'user-B', role: 'patient', patientId: 'pat-B', doctorId: null };
    const restrictedFile = { ...guestAFile, uploaderId: 'user-A', ownerId: 'pat-A', visibility: 'doctor_only' };
    models.Chat.findByPk.mockResolvedValue({ ...chatA, patientId: 'pat-B' });
    models.File.findByPk.mockResolvedValue(restrictedFile);

    currentUser = doctor;
    const doctorResponse = await request(fileApp).get('/api/files/f-1');
    expect(doctorResponse.status).toBe(200);

    currentUser = patient;
    const patientResponse = await request(fileApp).get('/api/files/f-1');
    expect(patientResponse.status).toBe(403);
  });

  test('patient_only file is visible to the chat patient but not a non-owner doctor', async () => {
    const doctor = { id: 'doctor-user', role: 'doctor', doctorId: 'doc-1', patientId: null };
    const patient = { id: 'user-B', role: 'patient', patientId: 'pat-B', doctorId: null };
    const restrictedFile = { ...guestAFile, uploaderId: 'user-A', ownerId: 'pat-A', visibility: 'patient_only' };
    models.Chat.findByPk.mockResolvedValue({ ...chatA, patientId: 'pat-B' });
    models.File.findByPk.mockResolvedValue(restrictedFile);

    currentUser = patient;
    const patientResponse = await request(fileApp).get('/api/files/f-1');
    expect(patientResponse.status).toBe(200);

    currentUser = doctor;
    const doctorResponse = await request(fileApp).get('/api/files/f-1');
    expect(doctorResponse.status).toBe(403);
  });

  test('E2E-protected environments do not expose public files', async () => {
    const previous = process.env.E2E_REQUIRED;
    process.env.E2E_REQUIRED = 'true';
    currentUser = guestB;
    models.File.findByPk.mockResolvedValue({ ...guestAFile, chatId: null, visibility: 'public' });
    try {
      const response = await request(fileApp).get('/api/files/f-1');
      expect(response.status).toBe(403);
    } finally {
      if (previous === undefined) delete process.env.E2E_REQUIRED;
      else process.env.E2E_REQUIRED = previous;
    }
  });

  test('unrelated doctor cannot list patient files by guessing patientId', async () => {
    currentUser = { id: 'doctor-other', role: 'doctor', doctorId: 'doc-other', patientId: null };
    models.Patient.findByPk.mockResolvedValue({ id: 'pat-A', userId: 'user-A' });
    models.Chat.findAll.mockResolvedValue([]);
    const response = await request(fileApp).get('/api/files/patient/pat-A');
    expect(response.status).toBe(403);
    expect(models.File.findAndCountAll).not.toHaveBeenCalled();
  });

  test('treating doctor can list only files linked to their patient chat', async () => {
    currentUser = { id: 'doctor-user', role: 'doctor', doctorId: 'doc-1', patientId: null };
    models.Patient.findByPk.mockResolvedValue({ id: 'pat-A', userId: 'user-A' });
    models.Chat.findAll.mockResolvedValue([{ id: 'chat-1' }]);
    models.File.findAndCountAll.mockResolvedValue({ rows: [], count: 0 });
    const response = await request(fileApp).get('/api/files/patient/pat-A');
    expect(response.status).toBe(200);
    expect(models.File.findAndCountAll.mock.calls[0][0].where.chatId).toEqual({ in: ['chat-1'] });
    expect(models.File.findAndCountAll.mock.calls[0][0].where.visibility).toEqual({ in: ['shared', 'doctor_only'] });
  });

  test('clinic admin cannot list patient files without a treating clinic chat', async () => {
    currentUser = { id: 'clinic-admin', role: 'clinic_admin', clinicId: 'clinic-1' };
    models.Patient.findByPk.mockResolvedValue({ id: 'pat-A', userId: 'user-A' });
    models.Doctor.findAll.mockResolvedValue([{ id: 'doc-1' }]);
    models.Chat.findAll.mockResolvedValue([]);
    const response = await request(fileApp).get('/api/files/patient/pat-A');
    expect(response.status).toBe(403);
    expect(models.File.findAndCountAll).not.toHaveBeenCalled();
  });

  test('patient can list their own patient files', async () => {
    currentUser = { id: 'user-A', role: 'patient', patientId: 'pat-A' };
    models.Patient.findByPk.mockResolvedValue({ id: 'pat-A', userId: 'user-A' });
    models.File.findAndCountAll.mockResolvedValue({ rows: [], count: 0 });
    const response = await request(fileApp).get('/api/files/patient/pat-A');
    expect(response.status).toBe(200);
    expect(models.File.findAndCountAll.mock.calls[0][0].where.ownerId).toBe('pat-A');
  });

  test('список файлов ограничивает видимость ролью участника и исключает public в E2E', async () => {
    const previous = process.env.E2E_REQUIRED;
    process.env.E2E_REQUIRED = 'true';
    currentUser = guestB;
    models.ChatParticipant.findAll.mockResolvedValue([{ chatId: 'chat-own-1' }]);
    models.Chat.findAll.mockResolvedValue([]);
    models.File.findAndCountAll.mockResolvedValue({ rows: [], count: 0 });
    try {
      const res = await request(fileApp).get('/api/files');
      expect(res.status).toBe(200);
      const where = JSON.stringify(models.File.findAndCountAll.mock.calls[0][0].where);
      expect(where).toContain('"shared"');
      expect(where).toContain('"patient_only"');
      expect(where).not.toContain('"doctor_only"');
      expect(where).not.toContain('"public"');
      expect(where).toContain('chat-own-1');
    } finally {
      if (previous === undefined) delete process.env.E2E_REQUIRED;
      else process.env.E2E_REQUIRED = previous;
    }
  });
});

describe('Data transfer (controllers/guestController.js)', () => {
  const ME = 'user-A';
  const transfer = () => ({
    id: 'dt-1',
    token: 'a'.repeat(64),
    userId: ME,
    payload: null,
    expiresAt: new Date(Date.now() + 5 * 60 * 1000),
    consumedAt: null,
    update: jest.fn(),
  });

  test('init создаёт 256-бит токен и гасит предыдущие (201)', async () => {
    currentUser = { id: ME };
    models.User.findByPk.mockResolvedValue({ id: ME, status: 'active' });
    const res = await request(guestApp).post('/api/guest/transfer/init');
    expect(res.status).toBe(201);
    expect(res.body.token).toMatch(/^[a-f0-9]{64}$/);
    expect(models.DataTransfer.update).toHaveBeenCalled();
    expect(models.DataTransfer.create).toHaveBeenCalled();
  });

  test('blob чужого токена недоступен (404)', async () => {
    currentUser = { id: 'user-B' };
    models.DataTransfer.findOne.mockResolvedValue(transfer());
    const res = await request(guestApp)
      .post('/api/guest/transfer/' + 'a'.repeat(64) + '/blob')
      .send({ payload: 'AAAA' });
    expect(res.status).toBe(404);
  });

  test('повторное потребление токена запрещено (410)', async () => {
    models.DataTransfer.findOne.mockResolvedValue({ ...transfer(), consumedAt: new Date() });
    const res = await request(guestApp)
      .post('/api/guest/transfer/consume')
      .send({ token: 'a'.repeat(64) });
    expect(res.status).toBe(410);
    expect(res.body.code).toBe('TRANSFER_USED');
  });

  test('потребление отдаёт сессию и шифрованный blob, гасит токен', async () => {
    const t = transfer();
    t.payload = 'NONCE+CIPHERTEXT';
    models.DataTransfer.findOne.mockResolvedValue(t);
    models.User.findByPk.mockResolvedValue({
      id: ME, email: 'guest-x@guest.medchat.local', role: 'patient', status: 'active',
    });
    models.Patient.findOne.mockResolvedValue({ id: 'pat-A' });
    const res = await request(guestApp)
      .post('/api/guest/transfer/consume')
      .send({ token: 'a'.repeat(64) });
    expect(res.status).toBe(200);
    expect(res.body.payload).toBe('NONCE+CIPHERTEXT');
    expect(res.body.token).toBeTruthy();
    expect(res.body.refreshToken).toBeTruthy();
    expect(t.update).toHaveBeenCalledWith(
      expect.objectContaining({ consumedAt: expect.any(Date), payload: null }),
      expect.objectContaining({ transaction: expect.anything() })
    );
  });

  test('потребление без загруженного blob отклоняется (409)', async () => {
    models.DataTransfer.findOne.mockResolvedValue(transfer());
    const res = await request(guestApp)
      .post('/api/guest/transfer/consume')
      .send({ token: 'a'.repeat(64) });
    expect(res.status).toBe(409);
  });
});

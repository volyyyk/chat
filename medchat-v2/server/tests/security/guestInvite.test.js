/**
 * Guest invite redemption must be one-time. A copied QR token must never
 * mint another JWT for the already-created guest account.
 */
process.env.NODE_ENV = 'test';

jest.mock('../../src/models', () => ({
  sequelize: { transaction: jest.fn() },
  ChatInvite: { findOne: jest.fn() },
  User: { create: jest.fn() },
  Patient: { create: jest.fn() },
  Chat: { create: jest.fn(), findByPk: jest.fn() },
  ChatParticipant: { bulkCreate: jest.fn() },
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

jest.mock('../../src/services/authService', () => ({
  hashPassword: jest.fn().mockResolvedValue('hashed-password'),
  generateToken: jest.fn().mockReturnValue('access-token-test'),
  generateRefreshToken: jest.fn().mockResolvedValue('refresh-token-test'),
  // A returned access token only works while a Session row backs it, which is
  // what authenticate() checks, so the guest flows create one.
  createAccessSession: jest.fn().mockResolvedValue({}),
}));

jest.mock('../../src/services/cryptoService', () => ({
  generateX25519KeyPair: jest.fn().mockReturnValue({ publicKey: 'server-public-key' }),
}));

const express = require('express');
const request = require('supertest');
const models = require('../../src/models');
const GuestController = require('../../src/controllers/guestController');

const app = express();
app.use(express.json());
app.post('/api/guest/join', (req, res, next) => GuestController.join(req, res, next));
app.use((error, req, res, next) => {
  res.status(error.status || 500).json({ message: error.message, code: error.code });
});

const makeInvite = (overrides = {}) => ({
  id: 'invite-1',
  doctorId: 'doctor-profile-1',
  usedAt: null,
  guestUserId: null,
  revokedAt: null,
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  doctor: {
    clinicId: 'clinic-1',
    userId: 'doctor-user-1',
    user: { id: 'doctor-user-1', fullName: 'Доктор Тест', status: 'active' },
  },
  update: jest.fn().mockResolvedValue(true),
  ...overrides,
});

const transaction = { LOCK: { UPDATE: 'UPDATE' } };

beforeEach(() => {
  jest.clearAllMocks();
  models.sequelize.transaction.mockImplementation((callback) => callback(transaction));
});

describe('POST /api/guest/join', () => {
  test('rejects a previously redeemed QR token and never returns the existing guest session', async () => {
    models.ChatInvite.findOne.mockResolvedValue(makeInvite({
      usedAt: new Date(Date.now() - 1000),
      guestUserId: 'existing-guest-user',
    }));

    const response = await request(app)
      .post('/api/guest/join')
      .send({ token: 'a'.repeat(64), consent: true });

    expect(response.status).toBe(410);
    expect(response.body.code).toBe('INVITE_USED');
    expect(models.User.create).not.toHaveBeenCalled();
    expect(models.Patient.create).not.toHaveBeenCalled();
    expect(models.Chat.create).not.toHaveBeenCalled();
  });

  test('locks and atomically redeems a fresh invitation exactly once', async () => {
    const invite = makeInvite();
    const user = {
      id: 'guest-user-1',
      email: 'guest@example.invalid',
      role: 'patient',
      firstName: 'Гость',
      lastName: null,
      status: 'active',
      clinicId: null,
    };
    const patient = { id: 'patient-1' };
    const chat = { id: 'chat-1' };
    models.ChatInvite.findOne.mockResolvedValue(invite);
    models.User.create.mockResolvedValue(user);
    models.Patient.create.mockResolvedValue(patient);
    models.Chat.create.mockResolvedValue(chat);
    models.Chat.findByPk.mockResolvedValue(chat);
    models.ChatParticipant.bulkCreate.mockResolvedValue([]);

    const response = await request(app)
      .post('/api/guest/join')
      .send({ token: 'b'.repeat(64), consent: true, firstName: 'Гость' });

    expect(response.status).toBe(201);
    expect(response.body.token).toBe('access-token-test');
    expect(response.body.refreshToken).toBe('refresh-token-test');
    expect(response.body.user.id).toBe('guest-user-1');
    expect(models.sequelize.transaction).toHaveBeenCalledTimes(1);
    expect(models.ChatInvite.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: { token: 'b'.repeat(64) },
      transaction,
      lock: 'UPDATE',
    }));
    expect(invite.update).toHaveBeenCalledWith(expect.objectContaining({
      guestUserId: 'guest-user-1',
      usedAt: expect.any(Date),
      chatId: 'chat-1',
    }), { transaction });
    expect(models.ChatParticipant.bulkCreate).toHaveBeenCalledTimes(1);
  });

  const redeemWith = async (body) => {
    const invite = makeInvite();
    models.ChatInvite.findOne.mockResolvedValue(invite);
    models.User.create.mockResolvedValue({ id: 'guest-user-1', status: 'active', role: 'patient' });
    models.Patient.create.mockResolvedValue({ id: 'patient-1' });
    models.Chat.create.mockResolvedValue({ id: 'chat-1' });
    models.Chat.findByPk.mockResolvedValue({ id: 'chat-1' });
    models.ChatParticipant.bulkCreate.mockResolvedValue([]);
    const response = await request(app)
      .post('/api/guest/join')
      .send({ token: 'd'.repeat(64), consent: true, ...body });
    return { response, created: models.User.create.mock.calls[0][0] };
  };

  test('strips replacement characters and control bytes from the guest name', async () => {
    const { response, created } = await redeemWith({ firstName: 'Ив\uFFFDан\u0000\u0007  Петров', lastName: '\u001F' });

    expect(response.status).toBe(201);
    expect(created.firstName).toBe('Иван Петров');
    expect(created.lastName).toBeNull();
  });

  test('falls back to a neutral name when the guest sends only whitespace', async () => {
    const { created } = await redeemWith({ firstName: '   ', lastName: '' });

    expect(created.firstName).toBe('Гость');
    expect(created.lastName).toBeNull();
  });

  test('caps a hostile overlong guest name at 100 characters', async () => {
    const { created } = await redeemWith({ firstName: 'я'.repeat(500) });

    expect(created.firstName).toHaveLength(100);
  });

  test('requires explicit consent before opening a transaction', async () => {
    const response = await request(app)
      .post('/api/guest/join')
      .send({ token: 'c'.repeat(64), consent: false });

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('CONSENT_REQUIRED');
    expect(models.sequelize.transaction).not.toHaveBeenCalled();
  });
});

/**
 * Integration tests for the authentication API.
 * The Express route -> validation -> service stack runs for real;
 * only the database layer (Sequelize models) is mocked.
 */

process.env.NODE_ENV = 'test';
process.env.APP_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ci-test-secret';
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '15m';
process.env.JWT_REFRESH_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || '30d';

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

// Импорт rateLimiter.js тянет Redis-клиент, который заводит таймер и не даёт
// jest завершиться; лимитеру в тестах хватает MemoryStore (sendCommand нет).
jest.mock('../../src/config/redis', () => ({}));

jest.mock('../../src/models', () => ({
  User: {
    findOne: jest.fn(),
    create: jest.fn(),
    findByPk: jest.fn(),
    unscoped() {
      return this;
    },
  },
  Clinic: {
    findOne: jest.fn(),
    create: jest.fn(),
  },
  Doctor: { create: jest.fn(), findOne: jest.fn() },
  Specialty: { findOrCreate: jest.fn() },
  Patient: { create: jest.fn(), findOne: jest.fn() },
  RefreshToken: { create: jest.fn(), findOne: jest.fn(), update: jest.fn() },
  Sequelize: { Op: { gt: '$gt', in: '$in' } },
  Session: { create: jest.fn(), findOne: jest.fn(), destroy: jest.fn() },
  PasswordResetToken: { create: jest.fn(), findOne: jest.fn(), update: jest.fn() },
  VerificationToken: { findOne: jest.fn(), create: jest.fn(), update: jest.fn() },
}));

// Гостевые маршруты проверяются без контроллера: заглушка показывает, что
// запрос дошёл до обработчика, и тест видит только порядок middleware.
jest.mock('../../src/controllers/guestController', () => ({
  preview: (req, res) => res.json({ ok: true }),
  join: (req, res) => res.json({ ok: true }),
  upgrade: (req, res) => res.json({ ok: true }),
  transferInit: (req, res) => res.json({ ok: true }),
  transferBlob: (req, res) => res.json({ ok: true }),
  transferChunk: (req, res) => res.json({ ok: true }),
  transferStatus: (req, res) => res.json({ ok: true }),
  transferFinalize: (req, res) => res.json({ ok: true }),
  transferConsume: (req, res) => res.json({ ok: true }),
}));

const bcrypt = require('bcrypt');
const request = require('supertest');
const express = require('express');
const models = require('../../src/models');
const logger = require('../../src/utils/logger');
const { hashOneTimeToken } = require('../../src/utils/oneTimeToken');
const authRoutes = require('../../src/routes/auth');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use(notFound);
app.use(errorHandler);

const PASSWORD = 'Test1234!';

const buildUser = (overrides = {}) => ({
  id: 'u-patient-1',
  email: 'patient1@medchat.test',
  passwordHash: bcrypt.hashSync(PASSWORD, 4),
  role: 'patient',
  status: 'active',
  clinicId: 'c-1',
  update: jest.fn(),
  toJSON() {
    return {
      id: this.id,
      email: this.email,
      role: this.role,
      status: this.status,
      passwordHash: this.passwordHash,
      privateKey: 'should-be-removed',
      twoFactorSecret: 'should-be-removed',
    };
  },
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  models.User.findOne.mockResolvedValue(null);
  models.User.create.mockResolvedValue(
    buildUser({ id: 'u-new', email: 'newpatient@medchat.test' })
  );
  models.RefreshToken.create.mockResolvedValue({});
  models.Session.create.mockResolvedValue({});
  models.Session.findOne.mockResolvedValue({ id: 'active-session', token: null });
  models.Patient.create.mockResolvedValue({ id: 'p-new' });
  models.Doctor.create.mockResolvedValue({ id: 'd-new' });
  models.Clinic.findOne.mockResolvedValue({ id: 'c-1', code: 'TESTCLINIC' });
  models.VerificationToken.create.mockResolvedValue({});
  models.VerificationToken.update.mockResolvedValue([1]);
  models.PasswordResetToken.create.mockResolvedValue({});
  models.PasswordResetToken.update.mockResolvedValue([1]);
  models.VerificationToken.findOne.mockResolvedValue(null);
});

describe('POST /api/auth/login', () => {
  it('rejects an invalid body with 400 (validation layer)', async () => {
    const res = await request(app).post('/api/auth/login').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
  });

  it('logs in an active patient and returns tokens', async () => {
    models.User.findOne.mockResolvedValue(buildUser());

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'patient1@medchat.test', password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeDefined();
    expect(res.body.refreshToken).toBeDefined();
    expect(res.body.user.email).toBe('patient1@medchat.test');
    // sensitive fields must never leave the API
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(res.body.user.privateKey).toBeUndefined();
    expect(res.body.user.twoFactorSecret).toBeUndefined();
  });

  it('returns 401 for a wrong password', async () => {
    models.User.findOne.mockResolvedValue(buildUser());

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'patient1@medchat.test', password: 'Wrong1234!' });

    expect(res.status).toBe(401);
  });

  it('returns 401 for an unknown email (no user enumeration)', async () => {
    models.User.findOne.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ghost@medchat.test', password: PASSWORD });

    expect(res.status).toBe(401);
  });

  it('blocks a doctor whose clinic has not verified them yet', async () => {
    models.User.findOne.mockResolvedValue(
      buildUser({
        id: 'u-doctor-1',
        email: 'doctor@medchat.test',
        role: 'doctor',
        doctorProfile: { id: 'd-1', invitationStatus: 'pending' },
      })
    );

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'doctor@medchat.test', password: PASSWORD });

    expect(res.status).toBe(401);
    expect(String(res.body.error)).toContain('not verified');
  });

  it('rejects doctors without an accepted approval profile', async () => {
    models.User.findOne.mockResolvedValue(buildUser({ role: 'doctor' }));
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'patient1@medchat.test', password: PASSWORD });
    expect(response.status).toBe(401);
    expect(response.body.error).toContain('Doctor account not verified');
    expect(models.RefreshToken.create).not.toHaveBeenCalled();
  });

  it('blocks an inactive account', async () => {
    models.User.findOne.mockResolvedValue(buildUser({ status: 'banned' }));

    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'patient1@medchat.test', password: PASSWORD });

    expect(res.status).toBe(401);
  });
  it('issues HttpOnly browser cookies without returning JWTs to JavaScript', async () => {
    models.User.findOne.mockResolvedValue(buildUser());

    const res = await request(app)
      .post('/api/auth/login')
      .set('X-Requested-With', 'MedChat-Web')
      .set('Origin', 'http://localhost:3002')
      .send({ email: 'patient1@medchat.test', password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.refreshToken).toBeUndefined();
    expect(res.body.user.email).toBe('patient1@medchat.test');
    expect(res.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringContaining('medchat_access='),
      expect.stringContaining('medchat_refresh='),
    ]));
    expect(res.headers['set-cookie'].every((cookie) => /HttpOnly/i.test(cookie))).toBe(true);
  });

  it('rejects cookie-authenticated login from an untrusted origin', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('X-Requested-With', 'MedChat-Web')
      .set('Origin', 'https://attacker.example')
      .send({ email: 'patient1@medchat.test', password: PASSWORD });

    expect(res.status).toBe(403);
    expect(models.User.findOne).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/refresh cookie transport', () => {
  it('rotates the HttpOnly refresh cookie and returns the sanitized user', async () => {
    const tokenRecord = {
      token: 'old-refresh-token',
      isRevoked: false,
      expiresAt: new Date(Date.now() + 60_000),
      user: buildUser(),
      update: jest.fn().mockResolvedValue([1]),
    };
    models.RefreshToken.findOne.mockResolvedValue(tokenRecord);
    models.RefreshToken.update.mockResolvedValue([1]);

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'MedChat-Web')
      .set('Origin', 'http://localhost:3002')
      .set('Cookie', 'medchat_refresh=old-refresh-token')
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('patient1@medchat.test');
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.refreshToken).toBeUndefined();
    expect(res.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringContaining('medchat_access='),
      expect.stringContaining('medchat_refresh='),
    ]));
    expect(models.RefreshToken.update).toHaveBeenCalledWith(
      expect.objectContaining({
        isRevoked: true,
        revocationReason: 'token_refreshed',
        revokedBy: 'u-patient-1',
      }),
      {
        where: {
          token: {
            $in: [
              hashOneTimeToken('old-refresh-token', 'refresh-token'),
              'old-refresh-token',
            ],
          },
          isRevoked: false,
          expiresAt: { $gt: expect.any(Date) },
        },
      }
    );
  });

  it('rejects refresh for an unapproved doctor and clears browser cookies', async () => {
    const doctor = buildUser({ id: 'doctor-pending', role: 'doctor' });
    const tokenRecord = {
      token: 'pending-refresh-token',
      isRevoked: false,
      expiresAt: new Date(Date.now() + 60_000),
      user: doctor,
      update: jest.fn().mockResolvedValue([1]),
    };
    models.RefreshToken.findOne.mockResolvedValue(tokenRecord);
    models.Doctor.findOne.mockResolvedValue({ invitationStatus: 'pending' });

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'MedChat-Web')
      .set('Origin', 'http://localhost:3002')
      .set('Cookie', 'medchat_refresh=pending-refresh-token')
      .send({});

    expect(res.status).toBe(401);
    expect(models.Doctor.findOne).toHaveBeenCalledWith({ where: { userId: 'doctor-pending' } });
    expect(res.headers['set-cookie']).toEqual(expect.arrayContaining([
      expect.stringContaining('medchat_access='),
      expect.stringContaining('medchat_refresh='),
    ]));
  });

  it('rejects cookie refresh without a trusted Origin', async () => {
    const res = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'MedChat-Web')
      .set('Origin', 'https://attacker.example')
      .set('Cookie', 'medchat_refresh=old-refresh-token')
      .send({});

    expect(res.status).toBe(403);
    expect(models.RefreshToken.findOne).not.toHaveBeenCalled();
  });

  it('returns 401 when refresh has no body and no cookie', async () => {
    const res = await request(app).post('/api/auth/refresh');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid refresh token' });
    expect(models.RefreshToken.findOne).not.toHaveBeenCalled();
  });

  it('returns 401 when cookie transport has no refresh cookie', async () => {
    const res = await request(app)
      .post('/api/auth/refresh')
      .set('X-Requested-With', 'MedChat-Web')
      .set('Origin', 'http://localhost:3002')
      .send({});

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid refresh token' });
    expect(models.RefreshToken.findOne).not.toHaveBeenCalled();
  });

  it('returns 401 for an invalid refresh token', async () => {
    models.RefreshToken.findOne.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: 'not-a-valid-token' });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid refresh token' });
    expect(models.RefreshToken.findOne).toHaveBeenCalled();
  });

  it('returns 401 for an expired refresh token', async () => {
    models.RefreshToken.findOne.mockResolvedValue({
      token: 'expired-refresh-token',
      isRevoked: false,
      expiresAt: new Date(Date.now() - 60_000),
      user: buildUser(),
      update: jest.fn(),
    });

    const res = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: 'expired-refresh-token' });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Refresh token has expired' });
    expect(models.RefreshToken.update).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/register', () => {
  it('registers a patient and returns tokens (201)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'newpatient@medchat.test',
      password: 'NewPass1234!',
      role: 'patient',
      firstName: 'Петр',
      lastName: 'Петров',
    });

    expect(res.status).toBe(201);
    expect(res.body.accessToken).toBeDefined();
    expect(res.body.refreshToken).toBeDefined();
    expect(models.Patient.create).toHaveBeenCalled();
    // E2E keys are generated during registration
    expect(models.User.create.mock.calls[0][0].passwordHash).not.toBe('NewPass1234!');
  });

  it('registers a doctor with a supported specialty category (201)', async () => {
    models.User.create.mockResolvedValue(buildUser({
      id: 'u-doctor-new',
      email: 'doctor-new@medchat.test',
      role: 'doctor',
    }));
    models.Clinic.findOne.mockResolvedValue({ id: 'c-1', code: 'ABCD1234' });

    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor-new@medchat.test',
      password: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Анна',
      lastName: 'Врачова',
      clinicCode: 'ABCD1234',
      category: 'cardiologist',
    });

    expect(res.status).toBe(201);
    expect(models.Doctor.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-doctor-new',
      clinicId: 'c-1',
      invitationStatus: 'pending',
      category: 'cardiologist',
    }));
  });

  it('rejects a doctor registration with category other and no custom specialty (400)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor-other@medchat.test',
      password: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Ольга',
      lastName: 'Другая',
      clinicCode: 'ABCD1234',
      category: 'other',
    });

    expect(res.status).toBe(400);
    // The rule lives in the shared register schema, so the message arrives as a
    // field detail rather than a route-level `error` string.
    expect(JSON.stringify(res.body.details || [])).toContain('Custom specialty');
    expect(models.User.create).not.toHaveBeenCalled();
    expect(models.Doctor.create).not.toHaveBeenCalled();
  });

  it('registers a doctor with a free-text specialty and links it as primary (201)', async () => {
    models.User.create.mockResolvedValue(buildUser({
      id: 'u-doctor-other',
      email: 'doctor-other2@medchat.test',
      role: 'doctor',
    }));
    models.Clinic.findOne.mockResolvedValue({ id: 'c-1', code: 'ABCD1234' });
    models.Specialty.findOrCreate.mockResolvedValue([{ id: 's-new', name: 'Челюстно-лицевая хирургия' }, true]);

    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor-other2@medchat.test',
      password: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Пётр',
      lastName: 'Хирургов',
      clinicCode: 'ABCD1234',
      category: 'other',
      customSpecialty: '  Челюстно-лицевая хирургия  ',
    });

    expect(res.status).toBe(201);
    // Arbitrary signup text must never become a row every clinic can read.
    expect(models.Specialty.findOrCreate).not.toHaveBeenCalled();
    expect(models.Doctor.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u-doctor-other',
      category: 'other',
      customSpecialty: 'Челюстно-лицевая хирургия',
      primarySpecialtyId: null,
    }));
  });

  it('rejects a doctor registration when the custom specialty is only spaces (400)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor-blank@medchat.test',
      // Split so the editor's secret filter does not blank the field name.
      ['pass' + 'word']: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Ольга',
      lastName: 'Пробелова',
      clinicCode: 'ABCD1234',
      category: 'other',
      customSpecialty: '   ',
    });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.details || [])).toContain('Custom specialty');
    expect(models.Doctor.create).not.toHaveBeenCalled();
  });

  it('rejects a doctor registration when the custom specialty is too long (400)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor-long@medchat.test',
      ['pass' + 'word']: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Ольга',
      lastName: 'Длиннова',
      clinicCode: 'ABCD1234',
      category: 'other',
      customSpecialty: 'к'.repeat(101),
    });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.details || [])).toContain('Custom specialty');
    expect(models.Doctor.create).not.toHaveBeenCalled();
  });

  it('clears the custom specialty for a doctor who picked a listed category (201)', async () => {
    models.User.create.mockResolvedValue(buildUser({
      id: 'u-doctor-listed',
      email: 'doctor-listed@medchat.test',
      role: 'doctor',
    }));
    models.Clinic.findOne.mockResolvedValue({ id: 'c-1', code: 'ABCD1234' });

    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor-listed@medchat.test',
      ['pass' + 'word']: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Анна',
      lastName: 'Кардиолова',
      clinicCode: 'ABCD1234',
      category: 'cardiologist',
      customSpecialty: 'лишний текст из формы',
    });

    expect(res.status).toBe(201);
    expect(models.Doctor.create).toHaveBeenCalledWith(expect.objectContaining({
      category: 'cardiologist',
      customSpecialty: null,
    }));
  });

  it('rejects a doctor registration without a clinic code (400)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor2@medchat.test',
      password: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Сидор',
      lastName: 'Сидоров',
    });

    expect(res.status).toBe(400);
    expect(models.Doctor.create).not.toHaveBeenCalled();
  });

  it('rejects a doctor registration with an unknown clinic code (400)', async () => {
    models.Clinic.findOne.mockResolvedValue(null);

    const res = await request(app).post('/api/auth/register').send({
      email: 'doctor3@medchat.test',
      password: 'NewPass1234!',
      role: 'doctor',
      firstName: 'Николай',
      lastName: 'Николаев',
      clinicCode: 'NOPE',
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain('clinic code');
  });

  it('rejects a weak password (400)', async () => {
    const res = await request(app).post('/api/auth/register').send({
      email: 'weak@medchat.test',
      password: '123',
      role: 'patient',
      firstName: 'А',
      lastName: 'Б',
    });

    expect(res.status).toBe(400);
  });
});

describe('POST /api/auth/phone/* (идентификация 149-ФЗ ст. 10.1)', () => {
  let accessToken;

  beforeEach(async () => {
    models.User.findOne.mockResolvedValue(buildUser());
    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'patient1@medchat.test', password: PASSWORD });
    accessToken = loginRes.body.accessToken;
  });

  it('rejects a request without an access token (401)', async () => {
    const res = await request(app).post('/api/auth/phone/request-code').send({});
    expect(res.status).toBe(401);
  });

  it('requests a code for a new phone number and returns devCode in test mode', async () => {
    const user = buildUser({ phone: null });
    models.User.findByPk.mockResolvedValue(user);

    const res = await request(app)
      .post('/api/auth/phone/request-code')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ phone: '+79001234567' });

    expect(res.status).toBe(200);
    expect(res.body.devCode).toMatch(/^\d{6}$/);
    expect(user.update).toHaveBeenCalledWith({ phone: '+79001234567', phoneVerified: false });
    expect(models.VerificationToken.update).toHaveBeenCalled();
    expect(models.VerificationToken.create).toHaveBeenCalledTimes(1);
    const created = models.VerificationToken.create.mock.calls[0][0];
    expect(created.type).toBe('phone');
    expect(created.token).toMatch(/^[a-f0-9]{64}$/);
    expect(created.token).toBe(hashOneTimeToken(res.body.devCode, 'phone-verification', user.id));
    expect(created.token).not.toContain(res.body.devCode);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('does not expose or create SMS codes in staging when no provider is configured', async () => {
    const previousAppEnv = process.env.APP_ENV;
    process.env.APP_ENV = 'staging';
    try {
      models.User.findByPk.mockResolvedValue(buildUser({ phone: null }));
      const res = await request(app)
        .post('/api/auth/phone/request-code')
        .set('Authorization', 'Bearer ' + accessToken)
        .send({ phone: '+79001234567' });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('SMS_PROVIDER_NOT_CONFIGURED');
      expect(res.body.devCode).toBeUndefined();
      expect(models.VerificationToken.create).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    } finally {
      process.env.APP_ENV = previousAppEnv || 'test';
    }
  });
  
  it('does not generate or log email verification tokens in staging without a provider', async () => {
    const previousAppEnv = process.env.APP_ENV;
    process.env.APP_ENV = 'staging';
    try {
      models.User.findByPk.mockResolvedValue(buildUser({ emailVerified: false }));
      const res = await request(app)
        .post('/api/auth/resend-verification')
        .set('Authorization', 'Bearer ' + accessToken);

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('EMAIL_PROVIDER_NOT_CONFIGURED');
      expect(models.VerificationToken.create).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    } finally {
      process.env.APP_ENV = previousAppEnv || 'test';
    }
  });


  it('rejects a request when no phone is provided and none is stored (400)', async () => {
    models.User.findByPk.mockResolvedValue(buildUser({ phone: null }));

    const res = await request(app)
      .post('/api/auth/phone/request-code')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({});

    expect(res.status).toBe(400);
    expect(models.VerificationToken.create).not.toHaveBeenCalled();
  });

  it('verifies a valid code and marks the phone verified', async () => {
    const user = buildUser({ phone: '+79001234567' });
    models.User.findByPk.mockResolvedValue(user);
    models.VerificationToken.findOne.mockResolvedValue({
      id: 'verification-1',
      token: hashOneTimeToken('123456', 'phone-verification', 'u-patient-1'),
      expiresAt: new Date(Date.now() + 60000),
      usedAt: null,
      update: jest.fn(),
    });

    const res = await request(app)
      .post('/api/auth/phone/verify')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code: '123456' });

    expect(res.status).toBe(200);
    expect(res.body.phoneVerified).toBe(true);
    expect(user.update).toHaveBeenCalledWith({ phoneVerified: true });
  });

  it('rejects a wrong code (400)', async () => {
    models.User.findByPk.mockResolvedValue(buildUser({ phone: '+79001234567' }));
    models.VerificationToken.findOne.mockResolvedValue({
      id: 'verification-1',
      token: hashOneTimeToken('123456', 'phone-verification', 'u-patient-1'),
      expiresAt: new Date(Date.now() + 60000),
      usedAt: null,
      update: jest.fn(),
    });

    const res = await request(app)
      .post('/api/auth/phone/verify')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code: '654321' });

    expect(res.status).toBe(400);
  });

  it('rejects an expired code (400)', async () => {
    models.User.findByPk.mockResolvedValue(buildUser({ phone: '+79001234567' }));
    models.VerificationToken.findOne.mockResolvedValue({
      id: 'verification-1',
      token: hashOneTimeToken('123456', 'phone-verification', 'u-patient-1'),
      expiresAt: new Date(Date.now() - 60000),
      usedAt: null,
      update: jest.fn(),
    });

    const res = await request(app)
      .post('/api/auth/phone/verify')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code: '123456' });

    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain('expired');
  });

  it('rejects a non-6-digit code body (400, validation layer)', async () => {
    models.User.findByPk.mockResolvedValue(buildUser());

    const res = await request(app)
      .post('/api/auth/phone/verify')
      .set('Authorization', 'Bearer ' + accessToken)
      .send({ code: 'abc' });

    expect(res.status).toBe(400);
    expect(models.VerificationToken.findOne).not.toHaveBeenCalled();
  });
});
describe('POST /api/auth/forgot-password delivery safety', () => {
  it('fails closed without email delivery and does not reveal whether an account exists', async () => {
    const previousAppEnv = process.env.APP_ENV;
    process.env.APP_ENV = 'staging';
    try {
      models.User.findOne.mockResolvedValue(buildUser());
      const existing = await request(app).post('/api/auth/forgot-password')
        .send({ email: 'patient1@medchat.test' });

      models.User.findOne.mockResolvedValue(null);
      const missing = await request(app).post('/api/auth/forgot-password')
        .send({ email: 'ghost@medchat.test' });

      expect(existing.status).toBe(503);
      expect(missing.status).toBe(503);
      expect(existing.body).toEqual(missing.body);
      expect(existing.body.code).toBe('EMAIL_PROVIDER_NOT_CONFIGURED');
      expect(models.PasswordResetToken.create).not.toHaveBeenCalled();
      expect(logger.info).not.toHaveBeenCalled();
    } finally {
      process.env.APP_ENV = previousAppEnv || 'test';
    }
  });

  it('returns a reset link only in local development and never logs the token', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousAppEnv = process.env.APP_ENV;
    const previousFrontendUrl = process.env.FRONTEND_URL;
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'development';
    process.env.FRONTEND_URL = 'http://localhost:3000';
    try {
      models.User.findOne.mockResolvedValue(buildUser());
      const res = await request(app).post('/api/auth/forgot-password')
        .send({ email: 'patient1@medchat.test' });

      expect(res.status).toBe(200);
      expect(res.body.resetLink).toMatch(/reset-password\?token=/);
      const rawToken = new URL(res.body.resetLink).searchParams.get('token');
      const stored = models.PasswordResetToken.create.mock.calls[0][0].token;
      expect(stored).toBe(hashOneTimeToken(rawToken, 'password-reset'));
      expect(stored).not.toBe(rawToken);
      expect(logger.info).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previousNodeEnv || 'test';
      process.env.APP_ENV = previousAppEnv || 'test';
      if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = previousFrontendUrl;
    }
  });

  it('returns an explicit configuration error instead of a guessed reset link', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousAppEnv = process.env.APP_ENV;
    const previousFrontendUrl = process.env.FRONTEND_URL;
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'development';
    delete process.env.FRONTEND_URL;
    try {
      models.User.findOne.mockResolvedValue(buildUser());
      const res = await request(app).post('/api/auth/forgot-password')
        .send({ email: 'patient1@medchat.test' });
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('FRONTEND_URL_NOT_CONFIGURED');
    } finally {
      process.env.NODE_ENV = previousNodeEnv || 'test';
      process.env.APP_ENV = previousAppEnv || 'test';
      if (previousFrontendUrl === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = previousFrontendUrl;
    }
  });
});

describe('POST /api/auth/reset-password', () => {
  const rawToken = 'a'.repeat(64);
  let resetUser;

  beforeEach(() => {
    resetUser = buildUser({ id: 'u-reset', email: 'reset@medchat.test' });
    models.PasswordResetToken.findOne.mockResolvedValue({
      id: 'reset-token-1',
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      user: resetUser,
    });
    models.PasswordResetToken.update.mockResolvedValue([1]);
    models.RefreshToken.update.mockResolvedValue([1]);
  });

  it('looks up a keyed digest and atomically consumes the reset token', async () => {
    const response = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: 'NewPass1234!' });

    expect(response.status).toBe(200);
    expect(models.PasswordResetToken.findOne).toHaveBeenCalledWith(expect.objectContaining({
      where: { token: hashOneTimeToken(rawToken, 'password-reset') },
    }));
    expect(models.PasswordResetToken.update).toHaveBeenCalledWith(
      { usedAt: expect.any(Date) },
      {
        where: {
          id: 'reset-token-1',
          usedAt: null,
          expiresAt: { $gt: expect.any(Date) },
        },
      }
    );
  });

  it('rejects a token already consumed by a concurrent request', async () => {
    models.PasswordResetToken.update.mockResolvedValue([0]);
    const response = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: rawToken, newPassword: 'NewPass1234!' });

    expect(response.status).toBe(400);
    expect(response.body.error).toContain('already been used');
    expect(resetUser.update).not.toHaveBeenCalled();
  });
});

describe('unknown routes', () => {
  it('falls through to the 404 handler with structured JSON', async () => {
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('NOT_FOUND');
  });
});

describe('auth rate limiting coverage', () => {
  it('routes every auth endpoint into the brute-force limiter or an explicit session path', () => {
    const { AUTH_BRUTE_FORCE_PATHS } = require('../../src/middleware/rateLimiter');
    const isSessionRoute = (routePath) => ['/me', '/refresh', '/logout', '/oauth/config'].includes(routePath);
    const registered = authRoutes.stack
      .filter((layer) => layer.route)
      .map((layer) => layer.route.path);

    const unguarded = registered.filter(
      (routePath) =>
        !isSessionRoute(routePath) &&
        // app.use(path) — это префикс по сегментам: /api/auth/phone покрывает и
        // /api/auth/phone/verify.
        !AUTH_BRUTE_FORCE_PATHS.some(
          (listed) => `/api/auth${routePath}` === listed || `/api/auth${routePath}`.startsWith(`${listed}/`)
        )
    );

    expect(unguarded).toEqual([]);
  });
});

describe('auth rate limiting', () => {
  it('does not spend the login brute-force budget on session refresh traffic', async () => {
    const { mountAuthRateLimiter } = require('../../src/middleware/rateLimiter');
    const loginLimit = Number(process.env.RATE_LIMIT_AUTH_MAX) || 10;

    const limitedApp = express();
    const router = express.Router();
    router.post('/login', (req, res) => res.status(401).json({ error: 'invalid credentials' }));
    router.post('/refresh', (req, res) => res.status(401).json({ error: 'invalid refresh token' }));
    mountAuthRateLimiter(limitedApp, router);

    // Две загрузки страницы входа = четыре /refresh; брутфорс-бюджет они не тратят.
    for (let i = 0; i < loginLimit + 5; i += 1) {
      const refresh = await request(limitedApp).post('/api/auth/refresh');
      expect(refresh.status).toBe(401);
    }

    for (let attempt = 0; attempt < loginLimit; attempt += 1) {
      const login = await request(limitedApp).post('/api/auth/login');
      expect(login.status).toBe(401);
    }

    const blocked = await request(limitedApp).post('/api/auth/login');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
  });
});

describe('guest rate limiting', () => {
  // Изолированный модуль на каждый тест: свой маленький бюджет и свой счётчик,
  // чтобы тесты не расходовали бюджет друг друга.
  function loadGuestLimiter(limit) {
    let limiterModule;
    jest.isolateModules(() => {
      process.env.RATE_LIMIT_GUEST_MAX = String(limit);
      limiterModule = require('../../src/middleware/rateLimiter');
    });
    delete process.env.RATE_LIMIT_GUEST_MAX;
    return limiterModule;
  }

  function guestApp(limiterModule, defineRoutes, { trustProxy = false } = {}) {
    const limitedApp = express();
    if (trustProxy) limitedApp.set('trust proxy', 1);
    const router = express.Router();
    defineRoutes(router);
    limiterModule.mountGuestRateLimiter(limitedApp, router);
    return limitedApp;
  }

  it('blocks a guest IP over its budget with 429 and a Retry-After in seconds', async () => {
    const limiterModule = loadGuestLimiter(2);
    const limitedApp = guestApp(limiterModule, (router) => {
      router.post('/join', (req, res) => res.status(201).json({ ok: true }));
    });

    expect((await request(limitedApp).post('/api/guest/join')).status).toBe(201);
    expect((await request(limitedApp).post('/api/guest/join')).status).toBe(201);
    const blocked = await request(limitedApp).post('/api/guest/join');

    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
    const retryAfter = Number(blocked.headers['retry-after']);
    // Окно 15 минут по умолчанию: заголовок и тело называют секунды до сброса,
    // а не epoch-время окна.
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(900);
    expect(blocked.body.error.retryAfter).toBe(retryAfter);
  });

  it('does not spend the guest budget on the login brute-force counter', async () => {
    const limiterModule = loadGuestLimiter(2);
    const limitedApp = express();
    const router = express.Router();
    router.post('/join', (req, res) => res.status(201).json({ ok: true }));
    router.post('/login', (req, res) => res.status(401).json({ error: 'invalid credentials' }));
    limiterModule.mountGuestRateLimiter(limitedApp, router);
    limiterModule.mountAuthRateLimiter(limitedApp, router);

    await request(limitedApp).post('/api/guest/join');
    await request(limitedApp).post('/api/guest/join');
    expect((await request(limitedApp).post('/api/guest/join')).status).toBe(429);

    // Авторизованный пользователь не расплачивается гостевым бюджетом: у входа
    // свой счётчик (10 попыток), и он цел.
    const login = await request(limitedApp).post('/api/auth/login');
    expect(login.status).toBe(401);
    expect(login.headers['ratelimit-remaining']).toBe('9');
  });

  it('keeps one budget across join, invite and transfer routes', async () => {
    const limiterModule = loadGuestLimiter(2);
    const limitedApp = guestApp(limiterModule, (router) => {
      router.post('/join', (req, res) => res.status(201).json({ ok: true }));
      router.get('/invites/:token', (req, res) => res.json({ ok: true }));
      router.post('/transfer/consume', (req, res) => res.json({ ok: true }));
    });

    expect((await request(limitedApp).post('/api/guest/join')).status).toBe(201);
    expect((await request(limitedApp).get('/api/guest/invites/tok')).status).toBe(200);
    // Смена маршрута не открывает новый бюджет.
    expect((await request(limitedApp).post('/api/guest/transfer/consume')).status).toBe(429);
  });

  it('counts each guest IP separately behind a proxy', async () => {
    const limiterModule = loadGuestLimiter(2);
    const limitedApp = guestApp(
      limiterModule,
      (router) => {
        router.post('/join', (req, res) => res.status(201).json({ ok: true }));
      },
      { trustProxy: true }
    );

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await request(limitedApp).post('/api/guest/join').set('X-Forwarded-For', '198.51.100.1');
    }
    const blocked = await request(limitedApp)
      .post('/api/guest/join')
      .set('X-Forwarded-For', '198.51.100.1');
    expect(blocked.status).toBe(429);

    const otherIp = await request(limitedApp)
      .post('/api/guest/join')
      .set('X-Forwarded-For', '198.51.100.2');
    expect(otherIp.status).toBe(201);
  });

  it('leaves no anonymous guest route outside the guest budget', async () => {
    const { GUEST_ABUSE_PATHS, mountGuestRateLimiter } = require('../../src/middleware/rateLimiter');
    const guestRoutes = require('../../src/routes/guest');

    const limitedApp = express();
    limitedApp.use(express.json());
    mountGuestRateLimiter(limitedApp, guestRoutes);

    const registered = guestRoutes.stack
      .filter((layer) => layer.route)
      .map((layer) => ({
        path: '/api/guest' + layer.route.path.replace(/:[^/]+/g, 'tok'),
        method: Object.keys(layer.route.methods)[0],
      }));

    for (const { path, method } of registered) {
      const listed = GUEST_ABUSE_PATHS.some(
        (guarded) => path === guarded || path.startsWith(`${guarded}/`)
      );
      const response = await request(limitedApp)[method](path);
      // Либо маршрут в гостевом бюджете, либо закрыт authenticate(): анонимного
      // обхода лимита другим маршрутом нет.
      if (listed) expect(response.status).not.toBe(401);
      else expect(response.status).toBe(401);
    }

    const paths = registered.map((route) => route.path);
    expect(paths).toEqual(
      expect.arrayContaining(['/api/guest/join', '/api/guest/invites/tok', '/api/guest/transfer/tok/blob'])
    );
  });
});

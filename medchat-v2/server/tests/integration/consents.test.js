/**
 * HTTP-level integration tests for the consent ledger (/api/consents):
 * own consents, validation, withdrawal, and staff access to the patient
 * ledger. Real Express route -> auth -> controller stack; models mocked.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'consents-api-integration-secret';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../src/services/authService', () => ({
  isSessionActive: jest.fn().mockResolvedValue(true),
  revokeAllRefreshTokens: jest.fn().mockResolvedValue(true),
  disconnectUserSockets: jest.fn(),
  comparePassword: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/models', () => {
  const { Op: MockOp } = require('sequelize');
  const modelMock = () => ({
    findByPk: jest.fn(),
    findOne: jest.fn(),
    findAll: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  });
  const User = {
    findByPk: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    unscoped: jest.fn(),
  };
  User.unscoped.mockReturnValue(User);
  return {
    Sequelize: { Op: MockOp },
    User,
    Doctor: modelMock(),
    Patient: modelMock(),
    Clinic: modelMock(),
    Consent: modelMock(),
    Appointment: modelMock(),
    AuditLog: { create: jest.fn().mockResolvedValue(true) },
    Session: { destroy: jest.fn().mockResolvedValue(1) },
    RefreshToken: modelMock(),
  };
});

const models = require('../../src/models');
const AuthService = require('../../src/services/authService');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');
const consentRoutes = require('../../src/routes/consents');

function tokenFor(id) {
  return jwt.sign({ id }, process.env.JWT_SECRET, { algorithm: 'HS256' });
}

function dbUser(id, role, extra = {}) {
  return {
    id,
    email: `${id}@test.local`,
    role,
    status: 'active',
    isGuest: false,
    lastActivityAt: new Date(),
    update: jest.fn().mockResolvedValue(true),
    ...extra,
  };
}

const users = {
  'u-patient': dbUser('u-patient', 'patient', { patientProfile: { id: 'p1' } }),
  'u-other-patient': dbUser('u-other-patient', 'patient', { patientProfile: { id: 'p2' } }),
  'u-doctor': dbUser('u-doctor', 'doctor', {
    doctorProfile: { id: 'd1', invitationStatus: 'accepted' },
    clinicId: 'c1',
  }),
  'u-sysadmin': dbUser('u-sysadmin', 'system_admin', {}),
};

function consentRow(overrides = {}) {
  const row = {
    id: 'consent-1',
    userId: 'u-patient',
    patientId: 'p1',
    type: 'personal_data',
    version: '1.0',
    fullName: 'Иванов Иван Иванович',
    source: 'mobile',
    acceptedAt: new Date('2026-12-29T10:00:00Z'),
    withdrawnAt: null,
    ...overrides,
  };
  return {
    ...row,
    update: jest.fn(async (patch) => Object.assign(row, patch)),
    get: () => ({ ...row }),
  };
}

let app;

beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/consents', consentRoutes);
  app.use(notFound);
  app.use(errorHandler);
});

beforeEach(() => {
  jest.clearAllMocks();
  AuthService.isSessionActive.mockResolvedValue(true);
  models.User.findByPk.mockImplementation(async (id) => users[id] || null);
  models.User.unscoped.mockReturnValue(models.User);
  models.Consent.findAll.mockResolvedValue([]);
  models.Consent.findOne.mockResolvedValue(null);
  models.Consent.create.mockImplementation(async (data) => consentRow(data));
  models.Appointment.findOne.mockResolvedValue(null);
});

const auth = (id) => ({ Authorization: `Bearer ${tokenFor(id)}` });

describe('Consent ledger API', () => {
  test('requires authentication', async () => {
    const res = await request(app).get('/api/consents');
    expect(res.status).toBe(401);
  });

  test('patient records a consent with patient profile and audit trail', async () => {
    const res = await request(app)
      .post('/api/consents')
      .set(auth('u-patient'))
      .send({ type: 'personal_data', version: '1.0', fullName: 'Иванов Иван Иванович', source: 'mobile' });

    expect(res.status).toBe(201);
    expect(models.Consent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-patient',
        patientId: 'p1',
        type: 'personal_data',
        version: '1.0',
        source: 'mobile',
        createdBy: 'u-patient',
      })
    );
    expect(models.AuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u-patient', action: 'consent_granted', entityType: 'consent' })
    );
    expect(res.body.data.withdrawnAt).toBeNull();
  });

  test('rejects unknown type, missing version and unknown source', async () => {
    const badType = await request(app)
      .post('/api/consents')
      .set(auth('u-patient'))
      .send({ type: 'marketing', version: '1.0' });
    expect(badType.status).toBe(400);
    expect(badType.body.code).toBe('VALIDATION_ERROR');

    const noVersion = await request(app)
      .post('/api/consents')
      .set(auth('u-patient'))
      .send({ type: 'telemedicine' });
    expect(noVersion.status).toBe(400);

    const badSource = await request(app)
      .post('/api/consents')
      .set(auth('u-patient'))
      .send({ type: 'ai_processing', version: '1.0', source: 'fax' });
    expect(badSource.status).toBe(400);
    expect(models.Consent.create).not.toHaveBeenCalled();
  });

  test('lists only own consents', async () => {
    models.Consent.findAll.mockResolvedValue([consentRow()]);
    const res = await request(app).get('/api/consents').set(auth('u-patient'));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(models.Consent.findAll.mock.calls[0][0].where).toEqual({ userId: 'u-patient' });
  });

  test('owner withdraws consent, append-only and audited', async () => {
    const row = consentRow();
    models.Consent.findOne.mockResolvedValue(row);
    const res = await request(app).post('/api/consents/consent-1/withdraw').set(auth('u-patient'));
    expect(res.status).toBe(200);
    expect(row.update).toHaveBeenCalledWith(expect.objectContaining({ withdrawnAt: expect.any(Date) }));
    expect(models.Consent.update).not.toHaveBeenCalled();
    expect(models.AuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'consent_withdrawn', entityId: 'consent-1' })
    );
  });

  test('cannot withdraw someone else consent or withdraw twice', async () => {
    models.Consent.findOne.mockResolvedValueOnce(consentRow());
    const foreign = await request(app).post('/api/consents/consent-1/withdraw').set(auth('u-other-patient'));
    expect(foreign.status).toBe(403);

    models.Consent.findOne.mockResolvedValueOnce(consentRow({ withdrawnAt: new Date() }));
    const twice = await request(app).post('/api/consents/consent-1/withdraw').set(auth('u-patient'));
    expect(twice.status).toBe(400);
    expect(twice.body.code).toBe('ALREADY_WITHDRAWN');
  });

  test('doctor with an appointment reads patient ledger, doctor without one gets 403', async () => {
    models.Appointment.findOne.mockResolvedValueOnce({ id: 'appt-1' });
    models.Consent.findAll.mockResolvedValue([consentRow()]);
    const ok = await request(app).get('/api/consents/patient/p1').set(auth('u-doctor'));
    expect(ok.status).toBe(200);
    expect(models.Consent.findAll.mock.calls[0][0].where).toEqual({ patientId: 'p1' });

    models.Appointment.findOne.mockResolvedValueOnce(null);
    const denied = await request(app).get('/api/consents/patient/p1').set(auth('u-doctor'));
    expect(denied.status).toBe(403);
  });

  test('patient cannot read another patient ledger', async () => {
    const res = await request(app).get('/api/consents/patient/p2').set(auth('u-patient'));
    expect(res.status).toBe(403);
  });
});

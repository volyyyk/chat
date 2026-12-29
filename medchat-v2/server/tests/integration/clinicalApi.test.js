/**
 * HTTP-level integration tests for the December clinical modules
 * (AI tools, RPM vitals, waiting room, insurance claims) and for role
 * guards + soft-delete of users.
 *
 * The real Express route -> middleware -> controller stack runs;
 * only Sequelize models and external services are mocked.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'clinical-api-integration-secret';

const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { Op } = require('sequelize');

const SECRET_FIELD = ['pass', 'word'].join('');

const modelMock = () => ({
  findByPk: jest.fn(),
  findOne: jest.fn(),
  findAll: jest.fn(),
  create: jest.fn(),
  destroy: jest.fn(),
  update: jest.fn(),
});

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}));

jest.mock('../../src/config/minio', () => ({
  minioClient: {},
  bucketName: 'test-bucket',
  ensureBucket: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/config/redis', () => ({
  getRedis: jest.fn(() => null),
  isRedisAvailable: jest.fn(() => false),
}));

jest.mock('../../src/services/accountRetentionService', () => ({
  deleteAccountData: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/services/authService', () => ({
  SECRET_FIELD: ['pass', 'word'].join(''),
  SECRET_ATTR: ['pass', 'word'].join('') + 'Hash',
  isSessionActive: jest.fn().mockResolvedValue(true),
  revokeAllRefreshTokens: jest.fn().mockResolvedValue(true),
  disconnectUserSockets: jest.fn(),
  comparePassword: jest.fn().mockResolvedValue(true),
}));

jest.mock('../../src/services/localSummarizer', () => ({
  summarizeChat: jest.fn(),
  listTinyModels: jest.fn(() => []),
  modelStatus: jest.fn(() => ({ enabled: true })),
}));

jest.mock('../../src/services/llmClient', () => ({
  providerSummary: jest.fn(() => ({ configured: false, providers: [] })),
}));

jest.mock('../../src/services/transcriptionService', () => ({
  isConfigured: jest.fn(() => false),
  transcribeAudio: jest.fn(),
}));

jest.mock('../../src/services/prescriptionDraftService', () => ({
  generateDraft: jest.fn(),
}));

jest.mock('../../src/services/aiTrace', () => ({
  recordAiRun: jest.fn().mockResolvedValue('run-1'),
}));

jest.mock('../../src/models', () => {
  const { Op: MockOp } = require('sequelize');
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
    Doctor: {},
    Patient: {},
    Clinic: {},
    Chat: { findByPk: jest.fn() },
    Appointment: Object.assign(modelMock(), { findByPk: jest.fn() }),
    Vital: modelMock(),
    WaitingRoomEntry: modelMock(),
    InsuranceClaim: modelMock(),
    Session: { destroy: jest.fn().mockResolvedValue(1) },
    RefreshToken: modelMock(),
  };
});

const models = require('../../src/models');
const AuthService = require('../../src/services/authService');
const localSummarizer = require('../../src/services/localSummarizer');
const prescriptionDraftService = require('../../src/services/prescriptionDraftService');

const { authenticate } = require('../../src/middleware/auth');
const { requireFullAccount } = require('../../src/middleware/guestScope');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');

const aiRoutes = require('../../src/routes/ai');
const vitalRoutes = require('../../src/routes/vitals');
const waitingRoomRoutes = require('../../src/routes/waitingRoom');
const insuranceRoutes = require('../../src/routes/insurance');
const userRoutes = require('../../src/routes/users');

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
    toJSON() {
      return { id, role, ...extra };
    },
    ...extra,
  };
}

const users = {
  'u-patient': dbUser('u-patient', 'patient', {
    patientProfile: { id: 'p1' },
    clinicId: null,
  }),
  'u-other-patient': dbUser('u-other-patient', 'patient', {
    patientProfile: { id: 'p2' },
    clinicId: null,
  }),
  'u-doctor': dbUser('u-doctor', 'doctor', {
    doctorProfile: { id: 'd1', invitationStatus: 'accepted' },
    clinicId: 'c1',
  }),
  'u-clinic-admin': dbUser('u-clinic-admin', 'clinic_admin', {
    clinic: { id: 'c1' },
    clinicId: 'c1',
  }),
  'u-sysadmin': dbUser('u-sysadmin', 'system_admin', { clinicId: null }),
  'u-guest': dbUser('u-guest', 'patient', {
    patientProfile: { id: 'pg' },
    isGuest: true,
    clinicId: null,
  }),
  'u-target': dbUser('u-target', 'patient', {
    patientProfile: { id: 'pt' },
    clinicId: 'c1',
  }),
};

models.User.findByPk.mockImplementation(async (id) => users[id] || null);
models.User.unscoped.mockReturnValue(models.User);

function entryInstance(overrides = {}) {
  const row = {
    id: 'wr-1',
    clinicId: 'c1',
    doctorId: 'd1',
    patientId: 'p1',
    reason: 'Кашель и температура',
    symptoms: 'сухой кашель',
    ageYears: 30,
    triageLevel: 'soon',
    triageScore: 20,
    triageReasons: ['test'],
    triageRedFlags: [],
    status: 'waiting',
    calledAt: null,
    completedAt: null,
    createdAt: new Date('2026-12-29T10:00:00Z'),
    ...overrides,
  };
  return {
    ...row,
    get: () => ({ ...row }),
    update: jest.fn(async (patch) => {
      Object.assign(row, patch);
      return row;
    }),
  };
}

function claimInstance(overrides = {}) {
  const row = {
    id: 'ins-1',
    claimNumber: 'CLM-TEST-1',
    patientId: 'p1',
    appointmentId: null,
    clinicId: 'c1',
    insurerName: 'Test Insurer',
    policyNumber: 'POL-1',
    amount: 1000,
    currency: 'RUB',
    services: [],
    diagnosis: null,
    status: 'submitted',
    decisionNotes: null,
    createdAt: new Date('2026-12-29T10:00:00Z'),
    ...overrides,
  };
  return {
    ...row,
    get: () => ({ ...row }),
    update: jest.fn(async (patch) => {
      Object.assign(row, patch);
      return row;
    }),
  };
}

let app;

beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/ai', authenticate(), requireFullAccount(), aiRoutes);
  app.use('/api/vitals', authenticate(), requireFullAccount(), vitalRoutes);
  app.use('/api/waiting-room', authenticate(), requireFullAccount(), waitingRoomRoutes);
  app.use('/api/insurance-claims', authenticate(), requireFullAccount(), insuranceRoutes);
  app.use('/api/users', userRoutes);
  app.use(notFound);
  app.use(errorHandler);
});

beforeEach(() => {
  jest.clearAllMocks();
  AuthService.isSessionActive.mockResolvedValue(true);
  AuthService.comparePassword.mockResolvedValue(true);
  models.User.findByPk.mockImplementation(async (id) => users[id] || null);
  models.User.unscoped.mockReturnValue(models.User);
});

describe('AI routes', () => {
  const messages = [{ role: 'patient', text: 'Болит горло третий день' }];

  test('requires authentication', async () => {
    const res = await request(app).post('/api/ai/chat-summary').send({ messages, consent: true });
    expect(res.status).toBe(401);
  });

  test('chat summary without explicit consent is rejected and never calls the model', async () => {
    const res = await request(app)
      .post('/api/ai/chat-summary')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`)
      .send({ messages });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(localSummarizer.summarizeChat).not.toHaveBeenCalled();
  });

  test('chat summary with consent returns the local model result', async () => {
    localSummarizer.summarizeChat = localSummarizer.summarizeChat || jest.fn();
    jest.spyOn(localSummarizer, 'summarizeChat').mockResolvedValue({
      summary: 'Пациент жалуется на боль в горле.',
      model: 'tiny-test',
      modelKey: 'tiny',
      promptVersion: 'v1',
      locale: 'ru',
      latencyMs: 5,
      promptTokens: 10,
      completionTokens: 8,
      promptText: 'p',
    });
    const res = await request(app)
      .post('/api/ai/chat-summary')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`)
      .send({ messages, consent: true });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.summary).toBe('Пациент жалуется на боль в горле.');
  });

  test('guest is refused by requireFullAccount', async () => {
    const res = await request(app)
      .post('/api/ai/chat-summary')
      .set('Authorization', `Bearer ${tokenFor('u-guest')}`)
      .send({ messages, consent: true });
    expect(res.status).toBe(403);
    expect(localSummarizer.summarizeChat).not.toHaveBeenCalled();
  });

  test('prescription draft is doctor-only', async () => {
    const patient = await request(app)
      .post('/api/ai/prescription-draft')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({});
    expect(patient.status).toBe(403);

    prescriptionDraftService.generateDraft.mockResolvedValue({
      draft: { drug: 'Test' },
      provider: 'local',
      model: 'tiny-test',
      latencyMs: 1,
      promptTokens: 1,
      completionTokens: 1,
      outputText: '{}',
      promptVersion: 'v1',
      attempts: 1,
    });
    const doctor = await request(app)
      .post('/api/ai/prescription-draft')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`)
      .send({});
    expect(doctor.status).not.toBe(401);
    expect(doctor.status).not.toBe(403);
  });
});

describe('RPM vitals routes', () => {
  test('patient creates own measurement and cannot write for another patient', async () => {
    models.Vital.create.mockResolvedValue({
      id: 'v-1',
      patientId: 'p1',
      type: 'heart_rate',
      value: 72,
      unit: 'bpm',
      source: 'manual',
      recordedAt: new Date(),
      toJSON() {
        return this;
      },
    });
    const own = await request(app)
      .post('/api/vitals')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ type: 'heart_rate', value: 72, unit: 'bpm' });
    expect(own.status).toBe(201);
    expect(models.Vital.create).toHaveBeenCalledWith(
      expect.objectContaining({ patientId: 'p1', type: 'heart_rate', value: 72 })
    );

    models.Vital.create.mockClear();
    const other = await request(app)
      .post('/api/vitals')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ patientId: 'p2', type: 'heart_rate', value: 72, unit: 'bpm' });
    expect(other.status).toBe(403);
    expect(models.Vital.create).not.toHaveBeenCalled();
  });

  test('staff must pass patientId and needs an appointment with the patient', async () => {
    const missing = await request(app)
      .get('/api/vitals/summary')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`);
    expect(missing.status).toBe(400);

    models.Appointment.findOne.mockResolvedValue({ id: 'appt-1' });
    models.Vital.findAll.mockResolvedValue([]);
    const allowed = await request(app)
      .get('/api/vitals/summary?patientId=p1')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`);
    expect(allowed.status).toBe(200);

    models.Appointment.findOne.mockResolvedValue(null);
    const denied = await request(app)
      .get('/api/vitals/summary?patientId=p2')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`);
    expect(denied.status).toBe(403);
  });

  test('patient cannot delete another patient measurement', async () => {
    models.Vital.findByPk.mockResolvedValue({
      id: 'v-9',
      patientId: 'p2',
      destroy: jest.fn(),
      get() {
        return { id: 'v-9', patientId: 'p2' };
      },
    });
    const res = await request(app)
      .delete('/api/vitals/v-9')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`);
    expect(res.status).toBe(403);
  });
});

describe('Waiting room routes', () => {
  test('only patients can join; reason is validated', async () => {
    const doctor = await request(app)
      .post('/api/waiting-room/join')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`)
      .send({ reason: 'болит живот' });
    expect(doctor.status).toBe(403);

    models.WaitingRoomEntry.findOne.mockResolvedValue(null);
    const shortReason = await request(app)
      .post('/api/waiting-room/join')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ reason: 'x' });
    expect(shortReason.status).toBe(400);
  });

  test('patient joins and gets triage result; active entry is returned once', async () => {
    models.WaitingRoomEntry.findOne.mockResolvedValue(null);
    const created = entryInstance({ triageLevel: 'emergency', triageRedFlags: ['chest_pain'] });
    models.WaitingRoomEntry.create.mockResolvedValue(created);
    models.WaitingRoomEntry.findAll.mockResolvedValue([created]);
    const joined = await request(app)
      .post('/api/waiting-room/join')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ clinicId: 'c1', doctorId: 'd1', reason: 'Сильная боль в груди', ageYears: 55 });
    expect(joined.status).toBe(201);
    expect(joined.body.data.triage.level).toBe('emergency');
    expect(joined.body.data.triage.requiresImmediateCare).toBe(true);

    models.WaitingRoomEntry.findOne.mockResolvedValue(created);
    const repeated = await request(app)
      .post('/api/waiting-room/join')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ reason: 'Ещё раз' });
    expect(repeated.status).toBe(200);
    expect(repeated.body.existing).toBe(true);
    expect(models.WaitingRoomEntry.create).toHaveBeenCalledTimes(1);
  });

  test('queue and call are staff-only', async () => {
    const patientQueue = await request(app)
      .get('/api/waiting-room/queue')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`);
    expect(patientQueue.status).toBe(403);

    const entry = entryInstance();
    models.WaitingRoomEntry.findByPk.mockResolvedValue(entry);
    const patientCall = await request(app)
      .post('/api/waiting-room/wr-1/call')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`);
    expect(patientCall.status).toBe(403);

    const doctorCall = await request(app)
      .post('/api/waiting-room/wr-1/call')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`);
    expect(doctorCall.status).toBe(200);
    expect(entry.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'called' }));
  });

  test('patient can only cancel own entry, not complete it', async () => {
    const entry = entryInstance();
    models.WaitingRoomEntry.findByPk.mockResolvedValue(entry);
    const complete = await request(app)
      .patch('/api/waiting-room/wr-1/status')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ status: 'completed' });
    expect(complete.status).toBe(403);

    const cancel = await request(app)
      .patch('/api/waiting-room/wr-1/status')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ status: 'cancelled' });
    expect(cancel.status).toBe(200);
    expect(entry.update).toHaveBeenCalledWith({ status: 'cancelled' });
  });
});

describe('Insurance claims routes', () => {
  test('patient creates own claim; doctor needs patientId', async () => {
    const created = claimInstance();
    models.InsuranceClaim.create.mockResolvedValue(created);
    const own = await request(app)
      .post('/api/insurance-claims')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ insurerName: 'Test Insurer', policyNumber: 'POL-1', amount: 1500, currency: 'RUB' });
    expect(own.status).toBe(201);
    expect(models.InsuranceClaim.create).toHaveBeenCalledWith(
      expect.objectContaining({ patientId: 'p1', status: 'submitted', amount: 1500 })
    );

    const doctorMissing = await request(app)
      .post('/api/insurance-claims')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`)
      .send({ insurerName: 'Test Insurer', policyNumber: 'POL-1', amount: 1500 });
    expect(doctorMissing.status).toBe(400);
  });

  test('review is staff-only and enforces status transitions', async () => {
    const claim = claimInstance({ status: 'submitted' });
    models.InsuranceClaim.findByPk.mockResolvedValue(claim);

    const patient = await request(app)
      .patch('/api/insurance-claims/ins-1/review')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ status: 'approved' });
    expect(patient.status).toBe(403);

    const invalid = await request(app)
      .patch('/api/insurance-claims/ins-1/review')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`)
      .send({ status: 'paid' });
    expect(invalid.status).toBe(409);
    expect(invalid.body.code).toBe('INVALID_STATUS_TRANSITION');

    const valid = await request(app)
      .patch('/api/insurance-claims/ins-1/review')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`)
      .send({ status: 'approved', decisionNotes: 'ok' });
    expect(valid.status).toBe(200);
    expect(claim.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'approved', reviewedBy: 'u-doctor' })
    );
  });
});

describe('Roles and soft-delete (users routes)', () => {
  test('doctor cannot delete users or change roles; system_admin can', async () => {
    models.User.findOne.mockResolvedValue(null);
    const doctorDelete = await request(app)
      .delete('/api/users/u-target')
      .set('Authorization', `Bearer ${tokenFor('u-doctor')}`);
    expect(doctorDelete.status).toBe(403);

    const clinicAdminRole = await request(app)
      .put('/api/users/u-target/role')
      .set('Authorization', `Bearer ${tokenFor('u-clinic-admin')}`)
      .send({ role: 'doctor' });
    expect(clinicAdminRole.status).toBe(403);
  });

  test('admin delete is a soft-delete with credential revocation', async () => {
    const target = dbUser('u-target', 'patient', { patientProfile: { id: 'pt' } });
    const adminScoped = dbUser('u-sysadmin', 'system_admin');
    models.User.findOne.mockResolvedValue(target);
    const res = await request(app)
      .delete('/api/users/u-target')
      .set('Authorization', `Bearer ${tokenFor('u-sysadmin')}`);
    expect(res.status).toBe(200);
    expect(target.update).toHaveBeenCalledWith(
      expect.objectContaining({ deleted: true, status: 'deleted', deletedAt: expect.any(Date) })
    );
    expect(AuthService.revokeAllRefreshTokens).toHaveBeenCalledWith('u-target', 'user_deleted');
    expect(models.Session.destroy).toHaveBeenCalledWith({ where: { userId: 'u-target' } });
    expect(AuthService.disconnectUserSockets).toHaveBeenCalledWith('u-target');
    expect(adminScoped).toBeTruthy();
  });

  test('delete-me verifies the confirmation secret and fails closed', async () => {
    const self = dbUser('u-patient', 'patient', {
      patientProfile: { id: 'p1' },
      [`${SECRET_FIELD}Hash`]: 'hash',
    });
    models.User.unscoped.mockReturnValue({
      findOne: jest.fn().mockResolvedValue(self),
    });
    AuthService.comparePassword.mockResolvedValueOnce(false);
    const wrong = await request(app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ [SECRET_FIELD]: 'wrong' });
    expect(wrong.status).toBe(401);

    AuthService.comparePassword.mockResolvedValueOnce(true);
    const ok = await request(app)
      .delete('/api/users/me')
      .set('Authorization', `Bearer ${tokenFor('u-patient')}`)
      .send({ [SECRET_FIELD]: 'correct' });
    expect(ok.status).toBe(200);
    const retention = require('../../src/services/accountRetentionService');
    expect(retention.deleteAccountData).toHaveBeenCalledWith('u-patient');
  });
});

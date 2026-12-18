'use strict';

jest.mock('../src/models', () => ({
  sequelize: { fn: jest.fn(), col: jest.fn() },
  Vital: { create: jest.fn(), bulkCreate: jest.fn(), findAll: jest.fn(), findByPk: jest.fn() },
  WaitingRoomEntry: { create: jest.fn(), findOne: jest.fn(), findAll: jest.fn(), findByPk: jest.fn() },
  InsuranceClaim: { create: jest.fn(), findOne: jest.fn(), findAll: jest.fn(), findByPk: jest.fn() },
  Appointment: { findOne: jest.fn(), findByPk: jest.fn(), findAll: jest.fn() },
  Patient: { findByPk: jest.fn(), findAll: jest.fn() },
  User: { findByPk: jest.fn() },
  Doctor: { findOne: jest.fn() },
  EPrescription: { findAll: jest.fn() },
  ApiKey: { create: jest.fn(), findOne: jest.fn(), findAll: jest.fn() },
}));

const models = require('../src/models');
const apiKeyService = require('../src/services/apiKeyService');
const VitalsController = require('../src/controllers/vitalsController');
const WaitingRoomController = require('../src/controllers/waitingRoomController');
const InsuranceController = require('../src/controllers/insuranceController');
const FhirController = require('../src/controllers/fhirController');
const PartnerKeysController = require('../src/controllers/partnerKeysController');
const PartnerController = require('../src/controllers/partnerController');
const { partnerAuth } = require('../src/middleware/partnerAuth');

function boxed(data) {
  const plain = { ...data };
  const instance = {
    ...plain,
    get: () => plain,
    update: jest.fn(async (values) => Object.assign(plain, values)),
  };
  return instance;
}

function call(handler, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      body: null,
      headers: {},
      status(code) { this.statusCode = code; return this; },
      set(name, value) { this.headers[name] = value; return this; },
      json(payload) { this.body = payload; resolve({ res: this, nextError: null }); },
      end() { resolve({ res: this, nextError: null }); },
    };
    handler(req, res, (error) => resolve({ res, nextError: error }));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  models.Appointment.findOne.mockResolvedValue(null);
  models.Appointment.findAll.mockResolvedValue([]);
  models.WaitingRoomEntry.findAll.mockResolvedValue([]);
  models.EPrescription.findAll.mockResolvedValue([]);
  models.Vital.findAll.mockResolvedValue([]);
  models.Patient.findAll.mockResolvedValue([]);
});

describe('VitalsController', () => {
  test('patient records own vital, staff must pass patientId', async () => {
    const created = boxed({
      id: 'v1', patientId: 'p1', type: 'heart_rate', value: 72, unit: 'bpm',
      flag: 'normal', source: 'manual', recordedAt: new Date(), createdAt: new Date(),
    });
    models.Vital.create.mockResolvedValue(created);
    const { res, nextError } = await call(VitalsController.create, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      body: { type: 'heart_rate', value: 72 },
    });
    expect(nextError).toBeNull();
    expect(res.statusCode).toBe(201);
    expect(models.Vital.create).toHaveBeenCalledWith(expect.objectContaining({ patientId: 'p1', type: 'heart_rate', value: 72 }));

    const other = await call(VitalsController.create, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      body: { type: 'heart_rate', value: 72, patientId: 'p2' },
    });
    expect(other.nextError).toMatchObject({ status: 403, code: 'FORBIDDEN' });

    const doctor = await call(VitalsController.create, {
      user: { id: 'd1', role: 'doctor', doctorId: 'doc1' },
      body: { type: 'heart_rate', value: 72 },
    });
    expect(doctor.nextError).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });

  test('doctor can read vitals only for a patient they have an appointment with', async () => {
    models.Appointment.findOne.mockResolvedValueOnce({ id: 'a1' });
    models.Vital.findAll.mockResolvedValue([]);
    const allowed = await call(VitalsController.list, {
      user: { id: 'd1', role: 'doctor', doctorId: 'doc1' },
      query: { patientId: 'p1' },
    });
    expect(allowed.nextError).toBeNull();
    expect(allowed.res.body.success).toBe(true);

    const denied = await call(VitalsController.list, {
      user: { id: 'd2', role: 'doctor', doctorId: 'doc2' },
      query: { patientId: 'p1' },
    });
    expect(denied.nextError).toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });
});

describe('WaitingRoomController', () => {
  test('emergency complaint gets emergency triage level', async () => {
    models.WaitingRoomEntry.findOne.mockResolvedValue(null);
    const entry = boxed({
      id: 'w1', patientId: 'p1', clinicId: 'c1', reason: 'Сильная боль в груди',
      triageLevel: 'emergency', triageScore: 100, triageReasons: [], triageRedFlags: ['боль в груди'],
      status: 'waiting', createdAt: new Date(),
    });
    models.WaitingRoomEntry.create.mockResolvedValue(entry);
    models.WaitingRoomEntry.findAll.mockResolvedValue([entry]);
    const { res, nextError } = await call(WaitingRoomController.join, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      body: { reason: 'Сильная боль в груди, отдаёт в руку', clinicId: 'c1' },
    });
    expect(nextError).toBeNull();
    expect(res.statusCode).toBe(201);
    expect(res.body.data.triage.level).toBe('emergency');
    expect(res.body.data.triage.requiresImmediateCare).toBe(true);
    expect(models.WaitingRoomEntry.create).toHaveBeenCalledWith(expect.objectContaining({ triageLevel: 'emergency' }));

    const staff = await call(WaitingRoomController.join, {
      user: { id: 'd1', role: 'doctor', doctorId: 'doc1' },
      body: { reason: 'Боль в груди' },
    });
    expect(staff.nextError).toMatchObject({ status: 403 });
  });

  test('doctor calls own queue entry and patient may only cancel', async () => {
    const entry = boxed({
      id: 'w1', patientId: 'p1', doctorId: 'doc1', clinicId: 'c1',
      triageLevel: 'urgent', triageScore: 50, status: 'waiting', createdAt: new Date(),
    });
    models.WaitingRoomEntry.findByPk.mockResolvedValue(entry);

    const called = await call(WaitingRoomController.call, {
      user: { id: 'd1', role: 'doctor', doctorId: 'doc1' },
      params: { id: 'w1' },
    });
    expect(called.nextError).toBeNull();
    expect(entry.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'called' }));

    const cancel = await call(WaitingRoomController.updateStatus, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      params: { id: 'w1' },
      body: { status: 'cancelled' },
    });
    expect(cancel.nextError).toBeNull();
    expect(cancel.res.body.data.status).toBe('cancelled');

    const complete = await call(WaitingRoomController.updateStatus, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      params: { id: 'w1' },
      body: { status: 'completed' },
    });
    expect(complete.nextError).toMatchObject({ status: 403 });

    const otherDoctor = await call(WaitingRoomController.call, {
      user: { id: 'd2', role: 'doctor', doctorId: 'doc2' },
      params: { id: 'w1' },
    });
    expect(otherDoctor.nextError).toMatchObject({ status: 403 });
  });
});

describe('InsuranceController', () => {
  const claimData = {
    id: 'cl1', claimNumber: 'CLM-1', patientId: 'p1', clinicId: 'c1', insurerName: 'Страховая',
    policyNumber: 'POL-1', amount: 2500, currency: 'RUB', services: [], status: 'submitted',
    submittedAt: new Date(), createdAt: new Date(),
  };

  test('patient submits claim and staff follows allowed transitions', async () => {
    const claim = boxed(claimData);
    models.InsuranceClaim.create.mockImplementation(async (values) => boxed({ ...claimData, ...values, id: 'cl1' }));
    const created = await call(InsuranceController.create, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      body: { insurerName: 'Страховая', policyNumber: 'POL-1', amount: 2500 },
    });
    expect(created.nextError).toBeNull();
    expect(created.res.statusCode).toBe(201);
    expect(created.res.body.data.claimNumber).toMatch(/^CLM-\d{8}-[A-F0-9]{6}$/);

    const bad = await call(InsuranceController.create, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      body: { insurerName: 'Страховая', policyNumber: 'POL-1', amount: -1 },
    });
    expect(bad.nextError).toMatchObject({ status: 400 });

    models.InsuranceClaim.findByPk.mockResolvedValue(claim);
    const inReview = await call(InsuranceController.review, {
      user: { id: 'admin', role: 'clinic_admin', clinicId: 'c1' },
      params: { id: 'cl1' },
      body: { status: 'in_review' },
    });
    expect(inReview.nextError).toBeNull();
    expect(claim.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'in_review' }));

    const rejected = boxed({ ...claimData, status: 'rejected' });
    models.InsuranceClaim.findByPk.mockResolvedValue(rejected);
    const invalid = await call(InsuranceController.review, {
      user: { id: 'admin', role: 'clinic_admin', clinicId: 'c1' },
      params: { id: 'cl1' },
      body: { status: 'paid' },
    });
    expect(invalid.nextError).toMatchObject({ status: 409, code: 'INVALID_STATUS_TRANSITION' });

    const patientReview = await call(InsuranceController.review, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      params: { id: 'cl1' },
      body: { status: 'in_review' },
    });
    expect(patientReview.nextError).toMatchObject({ status: 403 });
  });
});

describe('FhirController', () => {
  test('exports Patient/$everything for own record and denies others', async () => {
    models.Patient.findByPk.mockResolvedValue({
      id: 'p1', patientNumber: 'P-1', gender: 'male', userId: 'u1', dateOfBirth: '1985-02-03',
    });
    models.User.findByPk.mockResolvedValue({ id: 'u1', firstName: 'Иван', lastName: ' Петров' });
    const allowed = await call(FhirController.patientEverything, {
      user: { id: 'u1', role: 'patient', patientId: 'p1' },
      params: { id: 'p1' },
    });
    expect(allowed.nextError).toBeNull();
    expect(allowed.res.body.resourceType).toBe('Bundle');
    expect(allowed.res.headers['Content-Type']).toContain('application/fhir+json');

    const denied = await call(FhirController.patientEverything, {
      user: { id: 'u2', role: 'patient', patientId: 'p2' },
      params: { id: 'p1' },
    });
    expect(denied.nextError).toMatchObject({ status: 403 });
  });

  test('metadata returns FHIR R4 CapabilityStatement', async () => {
    const { res } = await call(FhirController.metadata, {});
    expect(res.body).toMatchObject({ resourceType: 'CapabilityStatement', fhirVersion: '4.0.1' });
  });
});

describe('Partner API keys and auth', () => {
  test('creates key shown once, lists without hash, revokes', async () => {
    const stored = boxed({
      id: 'k1', name: 'EHR', keyPrefix: 'lmk_abcdefgh', scopes: ['read'],
      keyHash: 'hash-should-not-leak', ownerUserId: 'u1', revokedAt: null, createdAt: new Date(),
    });
    models.ApiKey.create.mockResolvedValue(stored);
    const created = await call(PartnerKeysController.create, {
      user: { id: 'u1', role: 'doctor', doctorId: 'doc1' },
      body: { name: 'EHR', scopes: ['read'] },
    });
    expect(created.nextError).toBeNull();
    expect(created.res.statusCode).toBe(201);
    expect(created.res.body.apiKey).toMatch(/^lmk_/);
    expect(created.res.body.key).not.toHaveProperty('keyHash');

    models.ApiKey.findAll.mockResolvedValue([stored]);
    const list = await call(PartnerKeysController.list, { user: { id: 'u1' } });
    expect(list.res.body.keys).toHaveLength(1);
    expect(list.res.body.keys[0]).not.toHaveProperty('keyHash');
    expect(list.res.body.keys[0]).not.toHaveProperty('apiKey');

    models.ApiKey.findOne.mockResolvedValue(stored);
    const revoked = await call(PartnerKeysController.revoke, { user: { id: 'u1' }, params: { id: 'k1' } });
    expect(revoked.nextError).toBeNull();
    expect(stored.update).toHaveBeenCalledWith(expect.objectContaining({ revokedAt: expect.any(Date) }));
  });

  test('partnerAuth resolves doctor profile and enforces scope', async () => {
    const rawKey = apiKeyService.generateRawKey();
    const record = boxed({
      id: 'k1', name: 'EHR', scopes: ['read'], ownerUserId: 'u1',
      keyHash: apiKeyService.hashApiKey(rawKey), revokedAt: null, expiresAt: null,
    });
    models.ApiKey.findOne.mockImplementation(async ({ where }) => (where.keyHash === record.keyHash ? record : null));
    models.User.findByPk.mockResolvedValue(boxed({ id: 'u1', role: 'doctor', email: 'doc@test', clinicId: 'c1' }));
    models.Doctor.findOne.mockResolvedValue({ id: 'doc1' });

    const req = { headers: { 'x-api-key': rawKey }, user: null };
    let nextError = 'not-called';
    await partnerAuth('read')(req, {}, (error) => { nextError = error || null; });
    expect(nextError).toBeNull();
    expect(req.user).toMatchObject({ id: 'u1', role: 'doctor', doctorId: 'doc1', patientId: null, clinicId: 'c1' });
    expect(req.user.apiKey).toMatchObject({ id: 'k1', scopes: ['read'] });

    await partnerAuth('write')({ headers: { authorization: `Bearer ${rawKey}` } }, {}, (error) => { nextError = error; });
    expect(nextError).toMatchObject({ status: 403, code: 'FORBIDDEN' });

    let missingError = null;
    await partnerAuth('read')({ headers: {} }, {}, (error) => { missingError = error; });
    expect(missingError).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
  });

  test('partner appointments are scoped to the owning doctor', async () => {
    models.Appointment.findAll.mockResolvedValue([{ get: () => ({ id: 'a1', doctorId: 'doc1' }) }]);
    const { res, nextError } = await call(PartnerController.appointments, {
      user: { id: 'u1', role: 'doctor', doctorId: 'doc1' },
      query: {},
    });
    expect(nextError).toBeNull();
    expect(models.Appointment.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { doctorId: 'doc1' },
    }));
    expect(res.body.data).toEqual([{ id: 'a1', doctorId: 'doc1' }]);
  });
});

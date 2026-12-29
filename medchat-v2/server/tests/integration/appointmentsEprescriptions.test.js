/**
 * HTTP-level integration tests for appointments and e-prescriptions:
 * the real Express route -> middleware -> controller stack runs; only
 * Sequelize models and external services are mocked.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'appointments-api-integration-secret';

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

jest.mock('../../src/services/cryptoService', () => ({
  encrypt: jest.fn((v) => v),
  decrypt: jest.fn((v) => v),
}));

jest.mock('../../src/models', () => {
  const { Op: MockOp } = require('sequelize');
  const modelMock = () => ({
    findByPk: jest.fn(),
    findOne: jest.fn(),
    findAll: jest.fn(),
    findAndCountAll: jest.fn(),
    create: jest.fn(),
    destroy: jest.fn(),
    update: jest.fn(),
    count: jest.fn(),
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
    Appointment: modelMock(),
    Reminder: modelMock(),
    EPrescription: modelMock(),
    AuditLog: { create: jest.fn().mockResolvedValue(true) },
    Session: { destroy: jest.fn().mockResolvedValue(1) },
    RefreshToken: modelMock(),
  };
});

const models = require('../../src/models');
const AuthService = require('../../src/services/authService');

const { authenticate } = require('../../src/middleware/auth');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');

const appointmentRoutes = require('../../src/routes/appointments');
const eprescriptionRoutes = require('../../src/routes/eprescriptions');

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
  'u-patient': dbUser('u-patient', 'patient', { patientProfile: { id: 'p1' }, clinicId: null }),
  'u-other-patient': dbUser('u-other-patient', 'patient', { patientProfile: { id: 'p2' }, clinicId: null }),
  'u-doctor': dbUser('u-doctor', 'doctor', {
    doctorProfile: { id: 'd1', invitationStatus: 'accepted' },
    clinicId: 'c1',
  }),
  'u-other-doctor': dbUser('u-other-doctor', 'doctor', {
    doctorProfile: { id: 'd2', invitationStatus: 'accepted' },
    clinicId: 'c1',
  }),
  'u-clinic-admin': dbUser('u-clinic-admin', 'clinic_admin', { clinic: { id: 'c1' }, clinicId: 'c1' }),
  'u-sysadmin': dbUser('u-sysadmin', 'system_admin', { clinicId: null }),
};

models.User.findByPk.mockImplementation(async (id) => users[id] || null);
models.User.unscoped.mockReturnValue(models.User);

function appointmentRow(overrides = {}) {
  const row = {
    id: 'appt-1',
    doctorId: 'd1',
    patientId: 'p1',
    clinicId: 'c1',
    startTime: new Date('2027-01-10T09:00:00Z'),
    endTime: new Date('2027-01-10T09:30:00Z'),
    status: 'pending',
    type: 'consultation',
    ...overrides,
  };
  return {
    ...row,
    update: jest.fn(async (patch) => Object.assign(row, patch)),
    toJSON: () => ({ ...row }),
  };
}

function eprescriptionRow(overrides = {}) {
  const row = {
    id: 'ep-1',
    prescriptionNumber: 'EP-TEST-1',
    doctorId: 'd1',
    patientId: 'p1',
    status: 'active',
    type: 'medication',
    medications: [{ name: 'Ибупрофен', dosage: '200 мг' }],
    ...overrides,
  };
  return {
    ...row,
    update: jest.fn(async (patch) => Object.assign(row, patch)),
    toJSON: () => ({ ...row }),
  };
}

function resetModelMocks() {
  models.Appointment.findOne.mockReset();
  models.Appointment.create.mockReset();
  models.Reminder.create.mockReset();
  models.Reminder.update.mockReset();
  models.EPrescription.findOne.mockReset();
  models.EPrescription.create.mockReset();
  models.Doctor.findOne.mockResolvedValue({ id: 'd1', userId: 'u-doctor' });
  models.Patient.findOne.mockImplementation(async ({ where }) => {
    if (where.id === 'p1' || where.userId === 'u-patient') return { id: 'p1', userId: 'u-patient' };
    if (where.id === 'p2' || where.userId === 'u-other-patient') return { id: 'p2', userId: 'u-other-patient' };
    if (where.id === '22222222-2222-4222-8222-222222222222') {
      return { id: where.id, userId: 'u-patient' };
    }
    return null;
  });
  models.Clinic.findOne.mockResolvedValue({ id: 'c1', name: 'Клиника 1' });
  models.Appointment.findOne.mockResolvedValue(null);
  models.Appointment.create.mockImplementation(async (data) => ({ id: 'appt-1', ...data }));
  models.Reminder.create.mockResolvedValue({ id: 'rem-1' });
  models.Reminder.update.mockResolvedValue([1]);
  models.EPrescription.create.mockImplementation(async (data) => ({ id: 'ep-1', ...data }));
  models.EPrescription.findOne.mockResolvedValue(null);
}

let app;

beforeAll(() => {
  app = express();
  app.use(express.json());
  app.use('/api/appointments', appointmentRoutes);
  app.use('/api/eprescriptions', eprescriptionRoutes);
  app.use(notFound);
  app.use(errorHandler);
});

beforeEach(() => {
  jest.clearAllMocks();
  AuthService.isSessionActive.mockResolvedValue(true);
  models.User.findByPk.mockImplementation(async (id) => users[id] || null);
  models.User.unscoped.mockReturnValue(models.User);
  resetModelMocks();
});

const auth = (id) => ({ Authorization: `Bearer ${tokenFor(id)}` });

const validAppointment = {
  doctorId: '11111111-1111-4111-8111-111111111111',
  startTime: '2027-01-10T09:00:00.000Z',
  duration: 30,
  type: 'consultation',
  reason: 'Плановый приём',
};

const validPrescription = {
  patientId: '22222222-2222-4222-8222-222222222222',
  medications: [{ name: 'Ибупрофен', dosage: '200 мг' }],
  diagnosis: 'ОРВИ',
};

describe('Appointments API', () => {
  test('requires authentication', async () => {
    const res = await request(app).get('/api/appointments/patient/p1');
    expect(res.status).toBe(401);
  });

  test('patient books an appointment with own profile and gets a reminder', async () => {
    const created = appointmentRow({ id: 'appt-1', patientId: 'p1' });
    models.Appointment.findOne
      .mockResolvedValueOnce(null) // conflict check
      .mockResolvedValueOnce(created); // full appointment

    const res = await request(app)
      .post('/api/appointments')
      .set(auth('u-patient'))
      .send(validAppointment);

    expect(res.status).toBe(201);
    expect(models.Appointment.create).toHaveBeenCalledWith(
      expect.objectContaining({ patientId: 'p1', createdBy: 'u-patient' })
    );
    expect(models.Reminder.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-patient',
        recipientId: 'u-patient',
        appointmentId: 'appt-1',
        createdBy: 'u-patient',
      })
    );
  });

  test('conflicting appointment is rejected with CONFLICT', async () => {
    models.Appointment.findOne.mockResolvedValueOnce(appointmentRow({ id: 'appt-existing' }));
    const res = await request(app)
      .post('/api/appointments')
      .set(auth('u-patient'))
      .send(validAppointment);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('CONFLICT');
    expect(models.Appointment.create).not.toHaveBeenCalled();
  });

  test('patient cannot read another patient appointment', async () => {
    models.Appointment.findOne.mockResolvedValue(appointmentRow({ patientId: 'p2' }));
    const res = await request(app).get('/api/appointments/appt-1').set(auth('u-patient'));
    expect(res.status).toBe(403);
  });

  test('doctor sees only own appointments in patient card', async () => {
    models.Appointment.findAndCountAll.mockResolvedValue({ rows: [], count: 0 });
    const res = await request(app).get('/api/appointments/patient/p1').set(auth('u-doctor'));
    expect(res.status).toBe(200);
    const where = models.Appointment.findAndCountAll.mock.calls[0][0].where;
    expect(where.patientId).toBe('p1');
    expect(where.doctorId).toBe('d1');
  });

  test('patient cannot list doctor schedule', async () => {
    const res = await request(app).get('/api/appointments/doctor/d1').set(auth('u-patient'));
    expect(res.status).toBe(403);
  });

  test('other patient cannot cancel appointment, owner can', async () => {
    models.Appointment.findOne.mockResolvedValueOnce(appointmentRow());
    const denied = await request(app).post('/api/appointments/appt-1/cancel').set(auth('u-other-patient')).send({});
    expect(denied.status).toBe(403);

    const row = appointmentRow();
    models.Appointment.findOne
      .mockResolvedValueOnce(row)
      .mockResolvedValueOnce(row);
    const ok = await request(app).post('/api/appointments/appt-1/cancel').set(auth('u-patient')).send({ reason: 'не смогу' });
    expect(ok.status).toBe(200);
    expect(row.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'cancelled', cancelledBy: 'u-patient' })
    );
    expect(models.Reminder.update).toHaveBeenCalledWith(
      { status: 'cancelled' },
      { where: { appointmentId: 'appt-1' } }
    );
  });
});

describe('E-Prescriptions API', () => {
  test('patient cannot create an e-prescription', async () => {
    const res = await request(app)
      .post('/api/eprescriptions')
      .set(auth('u-patient'))
      .send(validPrescription);
    expect(res.status).toBe(403);
    expect(models.EPrescription.create).not.toHaveBeenCalled();
  });

  test('doctor creates an e-prescription for a patient', async () => {
    const created = eprescriptionRow();
    models.EPrescription.findOne.mockResolvedValueOnce(created);
    const res = await request(app)
      .post('/api/eprescriptions')
      .set(auth('u-doctor'))
      .send(validPrescription);
    expect(res.status).toBe(201);
    expect(models.EPrescription.create).toHaveBeenCalledWith(
      expect.objectContaining({
        doctorId: 'd1',
        patientId: '22222222-2222-4222-8222-222222222222',
        createdBy: 'u-doctor',
        status: 'active',
      })
    );
  });

  test('invalid body is rejected with VALIDATION_ERROR', async () => {
    const res = await request(app)
      .post('/api/eprescriptions')
      .set(auth('u-doctor'))
      .send({ patientId: '22222222-2222-4222-8222-222222222222', diagnosis: 'ОРВИ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation Error');
  });

  test('patient cannot read another patient e-prescription', async () => {
    models.EPrescription.findOne.mockResolvedValue(eprescriptionRow({ patientId: 'p2' }));
    const res = await request(app).get('/api/eprescriptions/ep-1').set(auth('u-patient'));
    expect(res.status).toBe(403);
  });

  test('other doctor cannot cancel or delete, owner doctor can', async () => {
    models.EPrescription.findOne.mockResolvedValueOnce(eprescriptionRow());
    const denied = await request(app).post('/api/eprescriptions/ep-1/cancel').set(auth('u-other-doctor')).send({});
    expect(denied.status).toBe(403);

    models.EPrescription.findOne.mockResolvedValueOnce(eprescriptionRow());
    const deniedDelete = await request(app).delete('/api/eprescriptions/ep-1').set(auth('u-other-doctor'));
    expect(deniedDelete.status).toBe(403);

    const row = eprescriptionRow();
    models.EPrescription.findOne.mockResolvedValueOnce(row).mockResolvedValueOnce(row);
    const ok = await request(app).post('/api/eprescriptions/ep-1/cancel').set(auth('u-doctor')).send({ reason: 'ошибка' });
    expect(ok.status).toBe(200);
    expect(row.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'cancelled', cancelledBy: 'u-doctor' })
    );
  });

  test('fulfilled e-prescription cannot be cancelled', async () => {
    models.EPrescription.findOne.mockResolvedValue(eprescriptionRow({ status: 'fulfilled' }));
    const res = await request(app).post('/api/eprescriptions/ep-1/cancel').set(auth('u-doctor')).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
  });

  test('delete is a soft delete', async () => {
    const row = eprescriptionRow();
    models.EPrescription.findOne.mockResolvedValueOnce(row);
    const res = await request(app).delete('/api/eprescriptions/ep-1').set(auth('u-doctor'));
    expect(res.status).toBe(200);
    expect(row.update).toHaveBeenCalledWith(
      expect.objectContaining({ deleted: true, deletedBy: 'u-doctor' })
    );
    expect(models.EPrescription.destroy).not.toHaveBeenCalled();
  });
});

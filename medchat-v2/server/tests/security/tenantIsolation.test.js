/**
 * Security tests: изоляция клиник для clinic_admin (управление пользователями,
 * статистика) и проверка доступа к медицинским картам пациентов.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'tenant-test-secret';

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

jest.mock('../../src/config/minio', () => ({
  minioClient: { putObject: jest.fn(), getObject: jest.fn(), removeObject: jest.fn() },
  bucketName: 'test-bucket',
}));

jest.mock('../../src/services/authService', () => ({
  revokeAllRefreshTokens: jest.fn().mockResolvedValue(true),
  disconnectUserSockets: jest.fn(),
}));

jest.mock('../../src/models', () => ({
  User: {
    findOne: jest.fn(),
    findByPk: jest.fn(),
    findAll: jest.fn(),
    findAndCountAll: jest.fn(),
    count: jest.fn(),
    destroy: jest.fn(),
    update: jest.fn(),
  },
  Patient: { findByPk: jest.fn(), findOne: jest.fn(), findAndCountAll: jest.fn() },
  Doctor: {},
  Specialty: {},
  Clinic: { findOne: jest.fn() },
  Session: { destroy: jest.fn() },
  Sequelize: {
    Op: { ne: 'ne', or: 'or', and: 'and', in: 'in', iLike: 'iLike' },
    fn: jest.fn((...args) => args),
    col: jest.fn((c) => c),
  },
}));

const express = require('express');
const request = require('supertest');
const models = require('../../src/models');
const UserController = require('../../src/controllers/userController');
const PatientController = require('../../src/controllers/patientController');
const { authorize } = require('../../src/middleware/auth');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');

let currentUser = null;

const app = express();
app.use(express.json());
app.use((req, res, next) => { req.user = currentUser; next(); });
app.get('/api/users', (req, res, next) => UserController.list(req, res, next));
app.get('/api/users/statistics', (req, res, next) => UserController.getStatistics(req, res, next));
app.get('/api/users/:id', (req, res, next) => UserController.getById(req, res, next));
app.put('/api/users/:id', (req, res, next) => UserController.update(req, res, next));
app.put('/api/users/:id/status', (req, res, next) => UserController.updateStatus(req, res, next));
app.delete('/api/users/:id', (req, res, next) => UserController.delete(req, res, next));
app.put('/api/users/:id/role', (req, res, next) => UserController.updateRole(req, res, next));
app.get('/api/patients', (req, res, next) => PatientController.list(req, res, next));
app.get('/api/patients/:id', (req, res, next) => PatientController.getById(req, res, next));
app.get('/api/patients/:id/medical', (req, res, next) => PatientController.getMedicalInfo(req, res, next));
app.put('/api/patients/:id/medical', (req, res, next) => PatientController.updateMedicalInfo(req, res, next));
app.use(notFound);
app.use(errorHandler);

const clinicAdmin = { id: 'admin-A', role: 'clinic_admin', clinicId: 'clinic-A' };
const otherClinicPatientUser = {
  id: 'user-B',
  role: 'patient',
  clinicId: 'clinic-B',
  firstName: 'Other',
  lastName: 'Patient',
};
const sameClinicDoctorUser = {
  id: 'user-C',
  role: 'doctor',
  clinicId: 'clinic-A',
  doctorId: 'doc-A',
};

const patientB = {
  id: 'patient-B',
  userId: 'user-B',
  clinicId: 'clinic-B',
  doctorId: 'doc-B',
  dateOfBirth: '1990-01-01',
  update: jest.fn(),
};

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = null;
});

describe('UserController isolation for clinic_admin', () => {
  test('clinic_admin cannot change roles', async () => {
    currentUser = clinicAdmin;
    models.User.findOne.mockResolvedValue({ id: 'admin-A', update: jest.fn() });

    const res = await request(app).put('/api/users/admin-A/role').send({ role: 'system_admin' });

    expect(res.status).toBe(403);
    expect(models.User.findOne).not.toHaveBeenCalled();
  });

  test('authorize([system_admin]) rejects clinic_admin on role route', () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    authorize(['system_admin'])({ user: clinicAdmin }, res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('list forces clinic_admin scope to own clinic and ignores query clinicId', async () => {
    currentUser = clinicAdmin;
    models.User.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });

    await request(app).get('/api/users?clinicId=clinic-B');

    const args = models.User.findAndCountAll.mock.calls[0][0];
    expect(args.where.clinicId).toBe('clinic-A');
  });

  test('list without clinicId for clinic_admin is denied', async () => {
    currentUser = { id: 'admin-X', role: 'clinic_admin' };

    const res = await request(app).get('/api/users');

    expect(res.status).toBe(403);
    expect(models.User.findAndCountAll).not.toHaveBeenCalled();
  });

  test('update returns 404 for user from another clinic and passes scoped where', async () => {
    currentUser = clinicAdmin;
    models.User.findOne.mockResolvedValue(null);

    const res = await request(app).put('/api/users/user-B').send({ firstName: 'Hacked' });

    expect(res.status).toBe(404);
    const where = models.User.findOne.mock.calls[0][0].where;
    expect(where.clinicId).toBe('clinic-A');
    expect(where.role).toEqual({ ne: 'system_admin' });
  });

  test('update strips email and username for clinic_admin', async () => {
    currentUser = clinicAdmin;
    const target = {
      id: 'user-C',
      clinicId: 'clinic-A',
      role: 'doctor',
      update: jest.fn().mockResolvedValue(true),
      toJSON: () => ({ id: 'user-C', clinicId: 'clinic-A' }),
    };
    models.User.findOne.mockResolvedValue(target);

    const res = await request(app)
      .put('/api/users/user-C')
      .send({ firstName: 'Ok', email: 'attacker@evil.test', username: 'stolen' });

    expect(res.status).toBe(200);
    expect(target.update).toHaveBeenCalledWith({ firstName: 'Ok' });
  });

  test('delete is scoped to own clinic', async () => {
    currentUser = clinicAdmin;
    models.User.findOne.mockResolvedValue(null);

    const res = await request(app).delete('/api/users/user-B');

    expect(res.status).toBe(404);
    expect(models.User.destroy).not.toHaveBeenCalled();
    expect(models.User.findOne.mock.calls[0][0].where.clinicId).toBe('clinic-A');
  });

  test('updateStatus is scoped to own clinic', async () => {
    currentUser = clinicAdmin;
    models.User.findOne.mockResolvedValue(null);

    const res = await request(app).put('/api/users/user-B/status').send({ status: 'banned' });

    expect(res.status).toBe(404);
    expect(models.User.findOne.mock.calls[0][0].where.clinicId).toBe('clinic-A');
  });

  test('getStatistics ignores query clinicId for clinic_admin', async () => {
    currentUser = clinicAdmin;
    models.User.findAll.mockResolvedValue([]);
    models.User.count.mockResolvedValue(0);

    await request(app).get('/api/users/statistics?clinicId=clinic-B');

    expect(models.User.findAll.mock.calls[0][0].where.clinicId).toBe('clinic-A');
    expect(models.User.count.mock.calls[0][0].where.clinicId).toBe('clinic-A');
  });
});

describe('PatientController access control', () => {
  test('patient from same clinic cannot read another patient profile', async () => {
    currentUser = { id: 'user-A', role: 'patient', clinicId: 'clinic-B', patientId: 'patient-A' };
    models.Patient.findByPk.mockResolvedValue(patientB);

    const res = await request(app).get('/api/patients/patient-B');

    expect(res.status).toBe(403);
  });

  test('two users without doctorId do not match on undefined doctorId', async () => {
    currentUser = { id: 'user-A', role: 'doctor' };
    models.Patient.findByPk.mockResolvedValue({ ...patientB, doctorId: undefined });

    const res = await request(app).get('/api/patients/patient-B');

    expect(res.status).toBe(403);
  });

  test('patient can read own profile', async () => {
    currentUser = { id: 'user-B', role: 'patient', clinicId: 'clinic-B' };
    models.Patient.findByPk.mockResolvedValue(patientB);

    const res = await request(app).get('/api/patients/patient-B');

    expect(res.status).toBe(200);
  });

  test('treating doctor can read patient profile', async () => {
    currentUser = { id: 'user-D', role: 'doctor', clinicId: 'clinic-B', doctorId: 'doc-B' };
    models.Patient.findByPk.mockResolvedValue(patientB);

    const res = await request(app).get('/api/patients/patient-B');

    expect(res.status).toBe(200);
  });

  test('doctor of another clinic/doctor cannot read medical info', async () => {
    currentUser = { id: 'user-C', role: 'doctor', clinicId: 'clinic-A', doctorId: 'doc-A' };
    models.Patient.findByPk.mockResolvedValue(patientB);

    const res = await request(app).get('/api/patients/patient-B/medical');

    expect(res.status).toBe(403);
  });

  test('clinic_admin of other clinic cannot read medical info', async () => {
    currentUser = clinicAdmin;
    models.Patient.findByPk.mockResolvedValue(patientB);

    const res = await request(app).get('/api/patients/patient-B/medical');

    expect(res.status).toBe(403);
  });

  test('doctor cannot modify medical info of a patient they do not treat', async () => {
    currentUser = { id: 'user-C', role: 'doctor', clinicId: 'clinic-B', doctorId: 'doc-A' };
    models.Patient.findByPk.mockResolvedValue(patientB);

    const res = await request(app).put('/api/patients/patient-B/medical').send({ notes: 'x' });

    expect(res.status).toBe(403);
    expect(patientB.update).not.toHaveBeenCalled();
  });

  test('list for patient scope is own userId only', async () => {
    currentUser = { id: 'user-B', role: 'patient', clinicId: 'clinic-B' };
    models.Patient.findAndCountAll.mockResolvedValue({ count: 0, rows: [] });

    await request(app).get('/api/patients?userId=user-A');

    const where = models.Patient.findAndCountAll.mock.calls[0][0].where;
    expect(where.userId).toBe('user-B');
  });

  test('list for doctor without doctorId is denied', async () => {
    currentUser = { id: 'user-X', role: 'doctor', clinicId: 'clinic-A' };

    const res = await request(app).get('/api/patients');

    expect(res.status).toBe(403);
    expect(models.Patient.findAndCountAll).not.toHaveBeenCalled();
  });

  test('list for clinic_admin without clinic scope is denied', async () => {
    currentUser = { id: 'admin-Y', role: 'clinic_admin' };
    models.Clinic.findOne.mockResolvedValue(null);

    const res = await request(app).get('/api/patients');

    expect(res.status).toBe(403);
    expect(models.Patient.findAndCountAll).not.toHaveBeenCalled();
  });

  test('same-clinic assistant admin is allowed by canAccessPatient only for staff', async () => {
    currentUser = sameClinicDoctorUser;
    models.Patient.findByPk.mockResolvedValue({ ...patientB, clinicId: 'clinic-A', doctorId: 'doc-Z' });

    const res = await request(app).get('/api/patients/patient-B');

    expect(res.status).toBe(200);
  });
});

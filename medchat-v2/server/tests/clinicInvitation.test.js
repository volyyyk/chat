'use strict';

jest.mock('../src/models', () => ({
  Clinic: { findByPk: jest.fn() },
  User: { findOne: jest.fn(), create: jest.fn() },
  Doctor: { findOne: jest.fn(), create: jest.fn(), findAndCountAll: jest.fn() },
  Specialty: {},
  Sequelize: { Op: { iLike: '$iLike' } },
  Session: { destroy: jest.fn() },
  AuditLog: { create: jest.fn() },
}));
jest.mock('../src/utils/logger', () => ({ info: jest.fn() }));
jest.mock('../src/services/authService', () => ({
  revokeAllRefreshTokens: jest.fn().mockResolvedValue(undefined),
  disconnectUserSockets: jest.fn(),
}));

const models = require('../src/models');
const logger = require('../src/utils/logger');
const AuthService = require('../src/services/authService');
const ClinicController = require('../src/controllers/clinicController');

describe('ClinicController.inviteDoctor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.Clinic.findByPk.mockResolvedValue({
      id: 'clinic-1',
      adminId: 'admin-1',
      code: 'TESTCLINIC',
      name: 'Test Clinic',
    });
    models.User.findOne.mockResolvedValue({
      id: 'doctor-1',
      update: jest.fn().mockResolvedValue(undefined),
    });
    models.Doctor.findOne.mockResolvedValue(null);
    models.Doctor.create.mockResolvedValue({ id: 'doctor-profile-1' });
  });

  test('reports a pending invitation record without falsely claiming an email was sent', async () => {
    const req = {
      params: { id: 'clinic-1' },
      body: { email: 'doctor@example.test', firstName: 'Test', lastName: 'Doctor' },
      user: { id: 'admin-1', role: 'clinic_admin' },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await ClinicController.inviteDoctor(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(models.Doctor.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'doctor-1',
      clinicId: 'clinic-1',
      invitationStatus: 'pending',
    }));
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      invitationStatus: 'pending',
      emailSent: false,
    }));
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('email delivery is not configured'));
  });
});

describe('ClinicController.verifyDoctor decisions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.Clinic.findByPk.mockResolvedValue({ id: 'clinic-1', adminId: 'admin-1' });
    models.Session.destroy.mockResolvedValue(1);
  });

  const makeDoctor = () => ({
    id: 'doctor-profile-1',
    userId: 'doctor-user-1',
    user: { id: 'doctor-user-1', update: jest.fn().mockResolvedValue(undefined) },
    update: jest.fn().mockResolvedValue(undefined),
  });

  test('approving a doctor stamps verifier and date, activates the account, keeps sessions', async () => {
    const doctor = makeDoctor();
    models.Doctor.findOne.mockResolvedValue(doctor);
    const req = {
      params: { id: 'clinic-1', doctorId: 'doctor-profile-1' },
      validatedData: { verified: true, notes: 'Диплом проверен' },
      user: { id: 'admin-1', role: 'clinic_admin' },
    };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await ClinicController.verifyDoctor(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(doctor.update).toHaveBeenCalledWith(expect.objectContaining({
      verified: true,
      verifiedBy: 'admin-1',
      verificationNotes: 'Диплом проверен',
      invitationStatus: 'accepted',
    }));
    expect(doctor.update.mock.calls[0][0].verificationDate).toBeInstanceOf(Date);
    expect(doctor.user.update).toHaveBeenCalledWith({ status: 'active' });
    // Подтверждение не должно отзывать сессии врача.
    expect(AuthService.revokeAllRefreshTokens).not.toHaveBeenCalled();
    expect(models.Session.destroy).not.toHaveBeenCalled();
  });

  test('rejecting a doctor records the reason and revokes sessions and sockets', async () => {
    const doctor = makeDoctor();
    models.Doctor.findOne.mockResolvedValue(doctor);
    const req = {
      params: { id: 'clinic-1', doctorId: 'doctor-profile-1' },
      validatedData: { verified: false, notes: 'Документ о специализации не приложен' },
      user: { id: 'admin-1', role: 'clinic_admin' },
    };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await ClinicController.verifyDoctor(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(doctor.update).toHaveBeenCalledWith(expect.objectContaining({
      verified: false,
      verifiedBy: null,
      verificationDate: null,
      verificationNotes: 'Документ о специализации не приложен',
      invitationStatus: 'rejected',
    }));
    expect(AuthService.revokeAllRefreshTokens).toHaveBeenCalledWith(
      'doctor-user-1',
      'doctor_verification_revoked'
    );
    expect(models.Session.destroy).toHaveBeenCalledWith({ where: { userId: 'doctor-user-1' } });
    expect(AuthService.disconnectUserSockets).toHaveBeenCalledWith('doctor-user-1');
  });

  test('a clinic admin of another clinic cannot verify (403)', async () => {    models.Doctor.findOne.mockResolvedValue(makeDoctor());
    const req = {
      params: { id: 'clinic-1', doctorId: 'doctor-profile-1' },
      validatedData: { verified: true },
      user: { id: 'admin-other', role: 'clinic_admin' },
    };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await ClinicController.verifyDoctor(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 403,
      code: 'AUTHORIZATION_ERROR',
    }));
  });
});

describe('ClinicController.verifyDoctor session revocation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.Clinic.findByPk.mockResolvedValue({ id: 'clinic-1', adminId: 'admin-1' });
    models.Session.destroy.mockResolvedValue(1);
  });

  test('revoking doctor verification revokes refresh/access sessions and disconnects sockets', async () => {
    const doctor = {
      id: 'doctor-profile-1',
      userId: 'doctor-user-1',
      user: { id: 'doctor-user-1' },
      update: jest.fn().mockResolvedValue(undefined),
    };
    models.Doctor.findOne.mockResolvedValue(doctor);
    const req = {
      params: { id: 'clinic-1', doctorId: 'doctor-profile-1' },
      validatedData: { verified: false, notes: 'Verification revoked' },
      user: { id: 'admin-1', role: 'clinic_admin' },
    };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await ClinicController.verifyDoctor(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(AuthService.revokeAllRefreshTokens).toHaveBeenCalledWith(
      'doctor-user-1',
      'doctor_verification_revoked'
    );
    expect(models.Session.destroy).toHaveBeenCalledWith({
      where: { userId: 'doctor-user-1' },
    });
    expect(AuthService.disconnectUserSockets).toHaveBeenCalledWith('doctor-user-1');
    expect(res.json).toHaveBeenCalledWith({
      message: 'Doctor verification updated successfully',
      doctor,
    });
  });
});

describe('ClinicController.verifyDoctor contract and audit trail', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.Clinic.findByPk.mockResolvedValue({ id: 'clinic-1', adminId: 'admin-1' });
    models.Session.destroy.mockResolvedValue(1);
    models.AuditLog.create.mockResolvedValue({ id: 'audit-1' });
  });

  const makeDoctor = () => ({
    id: 'doctor-profile-1',
    userId: 'doctor-user-1',
    user: { id: 'doctor-user-1', update: jest.fn().mockResolvedValue(undefined) },
    update: jest.fn().mockResolvedValue(undefined),
  });

  // The operator screen posts only {verified, notes}; the doctor comes from the
  // route parameter, so the body must not be the place where the id is required.
  test('accepts a decision body without doctorId', () => {
    const { verifyDoctorSchema } = require('../src/validators/clinic');
    const { error } = verifyDoctorSchema.validate({ verified: true, notes: 'Диплом проверен' });
    expect(error).toBeUndefined();
  });

  test('rejects a decision body without the decision itself', () => {
    const { verifyDoctorSchema } = require('../src/validators/clinic');
    const { error } = verifyDoctorSchema.validate({ notes: 'без решения' });
    expect(error).toBeDefined();
    expect(error.message).toContain('verified');
  });

  test('writes an audit record for approval with operator, clinic and doctor', async () => {
    models.Doctor.findOne.mockResolvedValue(makeDoctor());
    const req = {
      params: { id: 'clinic-1', doctorId: 'doctor-profile-1' },
      validatedData: { verified: true, notes: 'Лицензия проверена' },
      user: { id: 'admin-1', role: 'clinic_admin' },
    };

    await ClinicController.verifyDoctor(req, { json: jest.fn() }, jest.fn());

    expect(models.AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1',
      clinicId: 'clinic-1',
      doctorId: 'doctor-profile-1',
      action: 'doctor_verification_approved',
      entityType: 'doctor',
      entityId: 'doctor-profile-1',
      metadata: expect.objectContaining({ verified: true, notes: 'Лицензия проверена' }),
    }));
  });

  test('writes an audit record for rejection that keeps the reason', async () => {
    models.Doctor.findOne.mockResolvedValue(makeDoctor());
    const req = {
      params: { id: 'clinic-1', doctorId: 'doctor-profile-1' },
      validatedData: { verified: false, notes: 'Документ о специализации не приложен' },
      user: { id: 'admin-1', role: 'clinic_admin' },
    };

    await ClinicController.verifyDoctor(req, { json: jest.fn() }, jest.fn());

    expect(models.AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doctor_verification_rejected',
      metadata: expect.objectContaining({ verified: false, notes: 'Документ о специализации не приложен' }),
    }));
  });
});

describe('clinic review queue keeps a doctor\'s own specialty ("Другое")', () => {
  const makePendingDoctor = (customSpecialty) => ({
    id: 'doctor-profile-2',
    userId: 'doctor-user-2',
    clinicId: 'clinic-1',
    category: customSpecialty ? 'other' : 'cardiologist',
    customSpecialty,
    invitationStatus: 'pending',
    verified: false,
    user: { id: 'doctor-user-2', firstName: 'Пётр', lastName: 'Хирургов', update: jest.fn() },
    update: jest.fn().mockResolvedValue(undefined),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    models.Clinic.findByPk.mockResolvedValue({ id: 'clinic-1', adminId: 'admin-1' });
    models.Session.destroy.mockResolvedValue(1);
  });

  test('lists the pending doctor with the free-text specialty the admin must judge', async () => {
    const doctor = makePendingDoctor('клинический фармаколог');
    models.Doctor.findAndCountAll.mockResolvedValue({ rows: [doctor], count: 1 });
    const res = { json: jest.fn() };

    await ClinicController.getDoctors(
      { params: { id: 'clinic-1' }, query: { verified: 'false' }, user: { id: 'admin-1', role: 'clinic_admin' } },
      res,
      jest.fn()
    );

    const [payload] = res.json.mock.calls[0];
    expect(payload.data[0].customSpecialty).toBe('клинический фармаколог');
    expect(payload.data[0].category).toBe('other');
  });

  test('a clinic admin of another clinic never sees the queue (403)', async () => {
    const next = jest.fn();
    await ClinicController.getDoctors(
      { params: { id: 'clinic-1' }, query: {}, user: { id: 'admin-other', clinicId: 'clinic-2', role: 'clinic_admin' } },
      { json: jest.fn() },
      next
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(models.Doctor.findAndCountAll).not.toHaveBeenCalled();
  });

  test('the approval audit keeps the doctor\'s own specialty next to the decision', async () => {
    const doctor = makePendingDoctor('медицинский физик');
    models.Doctor.findOne.mockResolvedValue(doctor);

    await ClinicController.verifyDoctor(
      {
        params: { id: 'clinic-1', doctorId: 'doctor-profile-2' },
        validatedData: { verified: true, notes: 'Диплом и сертификат проверены' },
        user: { id: 'admin-1', role: 'clinic_admin' },
      },
      { json: jest.fn() },
      jest.fn()
    );

    expect(models.AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doctor_verification_approved',
      metadata: expect.objectContaining({
        verified: true,
        category: 'other',
        customSpecialty: 'медицинский физик',
      }),
    }));
  });

  test('a rejection records the same specialty so the reason stays readable', async () => {
    const doctor = makePendingDoctor('клинический фармаколог');
    models.Doctor.findOne.mockResolvedValue(doctor);

    await ClinicController.verifyDoctor(
      {
        params: { id: 'clinic-1', doctorId: 'doctor-profile-2' },
        validatedData: { verified: false, notes: 'Специальность вне профиля клиники' },
        user: { id: 'admin-1', role: 'clinic_admin' },
      },
      { json: jest.fn() },
      jest.fn()
    );

    expect(models.AuditLog.create).toHaveBeenCalledWith(expect.objectContaining({
      action: 'doctor_verification_rejected',
      metadata: expect.objectContaining({
        verified: false,
        customSpecialty: 'клинический фармаколог',
      }),
    }));
  });
});

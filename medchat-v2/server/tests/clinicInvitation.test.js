'use strict';

jest.mock('../src/models', () => ({
  Clinic: { findByPk: jest.fn() },
  User: { findOne: jest.fn(), create: jest.fn() },
  Doctor: { findOne: jest.fn(), create: jest.fn() },
  Session: { destroy: jest.fn() },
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

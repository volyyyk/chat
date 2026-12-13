'use strict';

process.env.JWT_SECRET = 'auth-refresh-test-secret';

jest.mock('../src/models', () => ({
  RefreshToken: { update: jest.fn(), create: jest.fn(), findOne: jest.fn() },
  Session: { create: jest.fn(), destroy: jest.fn(), findOne: jest.fn() },
  User: { findByPk: jest.fn() },
  Doctor: { findOne: jest.fn() },
  Patient: {},
  Clinic: {},
  Sequelize: { Op: { gt: '$gt', in: '$in' } },
}));

jest.mock('bcrypt', () => ({
  hash: jest.fn(),
  compare: jest.fn(),
}));

const models = require('../src/models');
const AuthService = require('../src/services/authService');
const { hashOneTimeToken } = require('../src/utils/oneTimeToken');

describe('refresh-token rotation concurrency protection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.Session.create.mockResolvedValue({ id: 'session-1' });
    models.Session.destroy.mockResolvedValue(1);
    models.Session.findOne.mockResolvedValue(null);
    models.RefreshToken.create.mockResolvedValue({});
    models.RefreshToken.findOne.mockResolvedValue(null);
  });

  afterEach(() => {
    delete global.io;
    jest.restoreAllMocks();
  });

  test('consumes a refresh token with one conditional update', async () => {
    models.RefreshToken.update.mockResolvedValue([1]);

    await expect(
      AuthService.revokeRefreshToken('refresh-token', 'token_refreshed', 'user-1')
    ).resolves.toBe(true);

    expect(models.RefreshToken.update).toHaveBeenCalledWith(
      expect.objectContaining({
        isRevoked: true,
        revokedBy: 'user-1',
        revocationReason: 'token_refreshed',
        revokedAt: expect.any(Date),
      }),
      {
        where: {
          token: {
            $in: [
              hashOneTimeToken('refresh-token', 'refresh-token'),
              'refresh-token',
            ],
          },
          isRevoked: false,
          expiresAt: { $gt: expect.any(Date) },
        },
      }
    );
  });

  test('preserves doctor and patient profile claims in refreshed access tokens', async () => {
    jest.spyOn(AuthService, 'findRefreshToken').mockResolvedValue({
      isRevoked: false,
      expiresAt: new Date(Date.now() + 60_000),
      user: {
        id: 'user-1',
        email: 'test@example.test',
        role: 'doctor',
        clinicId: 'clinic-1',
        status: 'active',
        doctorProfile: { id: 'doctor-1', invitationStatus: 'accepted' },
        patientProfile: { id: 'patient-1' },
        toJSON() {
          return {
            id: 'user-1',
            email: 'test@example.test',
            role: 'doctor',
            clinicId: 'clinic-1',
            doctorProfile: { id: 'doctor-1', invitationStatus: 'accepted' },
            patientProfile: { id: 'patient-1' },
          };
        },
      },
    });
    models.Doctor.findOne.mockResolvedValue({ invitationStatus: 'accepted' });
    models.RefreshToken.update.mockResolvedValue([1]);
    const signSpy = jest.spyOn(AuthService, 'generateToken').mockReturnValue('new-access');
    jest.spyOn(AuthService, 'generateRefreshToken').mockResolvedValue('new-refresh');

    const result = await AuthService.refreshToken(
      'valid-refresh',
      { ip: '127.0.0.1', get: () => 'test-agent' }
    );

    expect(signSpy).toHaveBeenCalledWith({
      id: 'user-1',
      email: 'test@example.test',
      role: 'doctor',
      clinicId: 'clinic-1',
      doctorId: 'doctor-1',
      patientId: 'patient-1',
    });
    expect(models.Session.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1',
      token: hashOneTimeToken('new-access', 'access-token'),
      expiresAt: expect.any(Date),
    }));
    expect(result).toMatchObject({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
    });
  });

  test('does not consume or rotate a token that another request already used', async () => {
    jest.spyOn(AuthService, 'findRefreshToken').mockResolvedValue({
      isRevoked: false,
      expiresAt: new Date(Date.now() + 60_000),
      user: { id: 'user-1', email: 'test@example.test', role: 'patient', status: 'active' },
    });
    models.RefreshToken.update.mockResolvedValue([0]);
    const signSpy = jest.spyOn(AuthService, 'generateToken');

    await expect(
      AuthService.refreshToken('already-consumed', { ip: '127.0.0.1', get: () => 'test-agent' })
    ).rejects.toThrow('already been used, revoked, or expired');

    expect(signSpy).not.toHaveBeenCalled();
    expect(models.RefreshToken.create).not.toHaveBeenCalled();
  });
});

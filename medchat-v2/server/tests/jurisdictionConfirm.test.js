/**
 * POST /api/users/me/jurisdiction-confirm — first-time confirmation of a
 * legacy account's legal region. Sequelize models are mocked; the atomic
 * NULL → confirmed transition is pinned here (the real SQL path is covered
 * by the PostgreSQL suite once the account fixtures exist there).
 */

process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => ({
  User: {
    unscoped: jest.fn(),
    update: jest.fn(),
  },
  AuditLog: { create: jest.fn() },
}));
// The controller import chain pulls config/minio, whose module init starts a
// background MinIO probe that outlives the jest environment and fails the
// suite after all tests pass. fileCleanupService.test.js mocks it the same way.
jest.mock('../src/config/minio', () => ({
  initializeBucket: jest.fn(),
  ensureBucket: jest.fn(),
  bucketExists: jest.fn(),
}));

const models = require('../src/models');
const UserController = require('../src/controllers/userController');
const { confirmJurisdictionSchema } = require('../src/validators/user');

function makeUser(attrs = {}) {
  return {
    id: 'u-1',
    jurisdiction: null,
    jurisdictionConfirmedAt: null,
    isGuest: false,
    ...attrs,
  };
}

function callConfirm(body, user = { id: 'u-1' }) {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  };
  const next = jest.fn();
  return UserController.confirmJurisdiction({ user, body, ip: '127.0.0.1', get: jest.fn() }, res, next)
    .then(() => ({ res, next }));
}

beforeEach(() => {
  jest.clearAllMocks();
  models.User.unscoped.mockReturnValue({
    findOne: jest.fn().mockResolvedValue(makeUser()),
  });
  // Default: the atomic update wins (1 row affected).
  models.User.update.mockResolvedValue([1]);
  models.AuditLog.create.mockResolvedValue({});
});

describe('confirmJurisdiction', () => {
  test('confirms a NULL-jurisdiction account atomically and audits the decision', async () => {
    const { res, next } = await callConfirm({ jurisdiction: 'ru' });

    expect(next).not.toHaveBeenCalled();
    expect(models.User.update).toHaveBeenCalledWith(
      expect.objectContaining({ jurisdiction: 'ru', jurisdictionConfirmedAt: expect.any(Date) }),
      expect.objectContaining({ where: { id: 'u-1', jurisdiction: null } })
    );
    expect(models.AuditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-1',
        action: 'jurisdiction.confirmed',
        entityType: 'user',
      })
    );
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data: expect.objectContaining({
        jurisdiction: 'ru',
        profileName: expect.any(String),
        policyVersion: expect.anything(),
      }),
    });
  });

  test('rejects a second confirmation with 409 JURISDICTION_ALREADY_CONFIRMED', async () => {
    models.User.update.mockResolvedValue([0]);

    const { res, next } = await callConfirm({ jurisdiction: 'ru' });

    expect(res.json).not.toHaveBeenCalled();
    const err = next.mock.calls[0][0];
    expect(err.status).toBe(409);
    expect(err.code).toBe('JURISDICTION_ALREADY_CONFIRMED');
    expect(models.AuditLog.create).not.toHaveBeenCalled();
  });

  test('rejects an unknown jurisdiction with 400 before touching the database', async () => {
    const { res, next } = await callConfirm({ jurisdiction: 'antarctica' });

    expect(next).toHaveBeenCalled();
    const err = next.mock.calls[0][0];
    expect(err.status).toBe(400);
    expect(err.code).toBe('INVALID_JURISDICTION');
    expect(models.User.update).not.toHaveBeenCalled();
  });

  test('rejects guest sessions with 403', async () => {
    models.User.unscoped.mockReturnValue({
      findOne: jest.fn().mockResolvedValue(makeUser({ isGuest: true })),
    });

    const { next } = await callConfirm({ jurisdiction: 'ru' });

    const err = next.mock.calls[0][0];
    expect(err.status).toBe(403);
    expect(err.code).toBe('FORBIDDEN');
    expect(models.User.update).not.toHaveBeenCalled();
  });

  test('validation schema accepts exactly the selectable registry ids', () => {
    const ok = confirmJurisdictionSchema.validate({ jurisdiction: 'international' });
    expect(ok.error).toBeUndefined();

    const free = confirmJurisdictionSchema.validate({ jurisdiction: 'US' });
    expect(free.error).toBeDefined();
  });

  test('missing jurisdiction fails validation', () => {
    const { error } = confirmJurisdictionSchema.validate({});
    expect(error).toBeDefined();
  });
});

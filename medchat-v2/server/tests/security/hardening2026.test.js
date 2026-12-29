/**
 * Regression tests for the 2.2.1 security hardening pass:
 * - reserve amount validation and FOR UPDATE lock on release/commit
 * - payment webhook amount/currency verification and conditional transition
 * - anonymous access to an unpublished review returns 404 (no crash)
 * - patient medical-info update ignores ownership fields (mass assignment)
 * - backup cleanup rejects out-of-range retention windows
 * - Telegram auth rejects auth_date far in the future
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'hardening-2026-test-secret';

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
  debug: jest.fn(),
}), { virtual: true });

jest.mock('../../src/models', () => ({
  sequelize: { transaction: jest.fn() },
  BalanceReserve: { findOne: jest.fn() },
  Balance: { findOne: jest.fn(), create: jest.fn() },
  Transaction: { findOne: jest.fn(), update: jest.fn() },
  Review: { findOne: jest.fn() },
  Patient: { findByPk: jest.fn() },
  Backup: { findAll: jest.fn() },
  Doctor: {},
  Specialty: {},
  Clinic: {},
  User: {},
  Sequelize: {
    Op: { lt: Symbol('lt'), or: Symbol('or'), gte: Symbol('gte') },
  },
}), { virtual: true });

const crypto = require('crypto');
const models = require('../../src/models');
const BalanceService = require('../../src/services/balanceService');
const WebhookController = require('../../src/controllers/webhookController');
const ReviewController = require('../../src/controllers/reviewController');
const PatientController = require('../../src/controllers/patientController');
const BackupController = require('../../src/controllers/backupController');
const { verifyTelegramAuth } = require('../../src/utils/oauthVerify');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('BalanceService.reserve amount validation', () => {
  test.each([-100, 0, Number.NaN, Number.POSITIVE_INFINITY, 'NaN'])(
    'rejects invalid amount %p before opening a transaction',
    async (amount) => {
      await expect(
        BalanceService.reserve('user-1', amount, 'RUB', 'ref-1')
      ).rejects.toMatchObject({ statusCode: 400 });
      expect(models.sequelize.transaction).not.toHaveBeenCalled();
    }
  );
});

describe('BalanceService.release / commit row lock', () => {
  test('release locks the reserve row FOR UPDATE', async () => {
    const t = { LOCK: { UPDATE: 'UPDATE' } };
    models.sequelize.transaction.mockImplementation(async (fn) => fn(t));
    models.BalanceReserve.findOne.mockResolvedValue(null);

    await expect(BalanceService.release('transaction_1')).rejects.toMatchObject({ statusCode: 404 });
    expect(models.BalanceReserve.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ lock: 'UPDATE' })
    );
  });

  test('commit locks the reserve row FOR UPDATE', async () => {
    const t = { LOCK: { UPDATE: 'UPDATE' } };
    models.sequelize.transaction.mockImplementation(async (fn) => fn(t));
    models.BalanceReserve.findOne.mockResolvedValue(null);

    await expect(BalanceService.commit('transaction_1')).rejects.toMatchObject({ statusCode: 404 });
    expect(models.BalanceReserve.findOne).toHaveBeenCalledWith(
      expect.objectContaining({ lock: 'UPDATE' })
    );
  });
});

describe('WebhookController.applyPaymentOutcome integrity', () => {
  const pendingTx = { id: 'tx-1', status: 'pending', amount: 500, currency: 'RUB' };

  test('refuses an event whose amount differs from the pending transaction', async () => {
    models.Transaction.findOne.mockResolvedValue({ ...pendingTx });

    const outcome = await WebhookController.applyPaymentOutcome({
      provider: 'yookassa',
      providerTransactionId: 'pay-1',
      status: 'completed',
      paidAmount: '1.00',
      paidCurrency: 'RUB',
    });

    expect(outcome).toMatchObject({ applied: false, mismatch: true });
    expect(models.Transaction.update).not.toHaveBeenCalled();
  });

  test('refuses an event whose currency differs from the pending transaction', async () => {
    models.Transaction.findOne.mockResolvedValue({ ...pendingTx });

    const outcome = await WebhookController.applyPaymentOutcome({
      provider: 'yookassa',
      providerTransactionId: 'pay-1',
      status: 'completed',
      paidAmount: '500.00',
      paidCurrency: 'USD',
    });

    expect(outcome).toMatchObject({ applied: false, mismatch: true });
    expect(models.Transaction.update).not.toHaveBeenCalled();
  });

  test('completes only a still-pending row and checks minor units for Stripe', async () => {
    models.Transaction.findOne.mockResolvedValue({ ...pendingTx });
    models.Transaction.update.mockResolvedValue([1]);

    const outcome = await WebhookController.applyPaymentOutcome({
      provider: 'stripe',
      providerTransactionId: 'cs_1',
      status: 'completed',
      paidMinor: 50000,
      paidCurrency: 'rub',
    });

    expect(outcome).toEqual({ applied: true });
    expect(models.Transaction.update).toHaveBeenCalledWith(
      { status: 'completed', provider: 'stripe' },
      { where: { id: 'tx-1', status: 'pending' } }
    );
  });

  test('a losing race against cancel is ignored instead of overwriting it', async () => {
    models.Transaction.findOne.mockResolvedValue({ ...pendingTx });
    models.Transaction.update.mockResolvedValue([0]);

    const outcome = await WebhookController.applyPaymentOutcome({
      provider: 'yookassa',
      providerTransactionId: 'pay-1',
      status: 'completed',
      paidAmount: '500.00',
      paidCurrency: 'RUB',
    });

    expect(outcome).toEqual({ applied: true, ignored: true });
  });
});

describe('ReviewController.getById access', () => {
  test('anonymous viewer of an unpublished review gets 404, not a crash', async () => {
    models.Review.findOne.mockResolvedValue({
      status: 'pending',
      patientId: 'pat-1',
      createdBy: 'user-1',
      toJSON: () => ({ id: 'r1', status: 'pending' }),
    });
    const req = { params: { id: 'r1' } };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await ReviewController.getById(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({ statusCode: 404 });
  });

  test('system_admin can read an unpublished review', async () => {
    models.Review.findOne.mockResolvedValue({
      status: 'pending',
      patientId: 'pat-1',
      createdBy: 'user-1',
      toJSON: () => ({ id: 'r1', status: 'pending', tags: null }),
    });
    const req = { params: { id: 'r1' }, user: { id: 'adm-1', role: 'system_admin' } };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await ReviewController.getById(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
  });
});

describe('PatientController.updateMedicalInfo mass-assignment guard', () => {
  test('ownership and security fields from the body are ignored', async () => {
    const update = jest.fn().mockResolvedValue(true);
    models.Patient.findByPk.mockResolvedValue({ userId: 'user-1', doctorId: 'doc-1', update });
    const req = {
      params: { id: 'pat-1' },
      user: { id: 'user-1', role: 'patient' },
      body: {
        medicalHistory: 'no chronic diseases',
        userId: 'victim',
        doctorId: 'other-doctor',
        clinicId: 'other-clinic',
        isActive: false,
      },
    };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await PatientController.updateMedicalInfo(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ medicalHistory: 'no chronic diseases' });
  });
});

describe('BackupController.cleanup retention window', () => {
  test.each([-1, 0, 1.5, 5000])('rejects olderThanDays=%p', async (olderThanDays) => {
    const req = { user: { id: 'user-1' }, body: { olderThanDays } };
    const res = { json: jest.fn() };
    const next = jest.fn();

    await BackupController.cleanup(req, res, next);

    expect(models.Backup.findAll).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
  });
});

describe('verifyTelegramAuth freshness', () => {
  const botToken = '123456:TEST-BOT-TOKEN';

  test('rejects auth_date far in the future', () => {
    const data = {
      id: 123456789,
      first_name: 'Ivan',
      auth_date: Math.floor(Date.now() / 1000) + 3600,
    };
    const secret = crypto.createHash('sha256').update(botToken).digest();
    const checkString = Object.keys(data).sort().map((k) => k + '=' + data[k]).join('\n');
    data.hash = crypto.createHmac('sha256', secret).update(checkString).digest('hex');

    const result = verifyTelegramAuth(data, botToken);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/expired/i);
  });
});

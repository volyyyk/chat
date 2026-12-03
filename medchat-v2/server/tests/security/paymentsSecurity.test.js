/**
 * Security tests: server-side price pinning for payments.
 * A client must never be able to choose how much a message/file/subscription
 * costs, nor pass arbitrary amounts through the validators.
 *
 * NOTE: the jest.mock factories here MUST be registered with { virtual: true }.
 * In this project a plain (non-virtual) factory registered from this file does
 * not intercept require('../models') inside paymentService (the suite then hits
 * a real Postgres). The exact pattern of tests/paymentService.test.js (virtual
 * mocks + clearAllMocks + direct mockResolvedValue) is CI-proven green.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'payments-security-secret';

jest.mock('../../src/models', () => ({
  Chat: { findByPk: jest.fn(), findOne: jest.fn() },
  Message: { count: jest.fn(), findOne: jest.fn() },
  Appointment: { findOne: jest.fn() },
  Transaction: { create: jest.fn(), findOne: jest.fn(), findByPk: jest.fn() },
  sequelize: { transaction: jest.fn() },
  Sequelize: { Op: { or: Symbol('or'), gte: Symbol('gte'), lt: Symbol('lt'), gt: Symbol('gt') } },
}), { virtual: true });

jest.mock('../../src/services/balanceService', () => ({
  charge: jest.fn(),
  deposit: jest.fn(),
  getBalance: jest.fn(),
}), { virtual: true });

const request = require('supertest');
const express = require('express');
const models = require('../../src/models');
const BalanceService = require('../../src/services/balanceService');
const PaymentService = require('../../src/services/paymentService');
const { processPaymentSchema } = require('../../src/validators/payment');
const { depositSchema } = require('../../src/validators/transaction');

const CHAT_ID = '123e4567-e89b-42d3-a456-426614174000';
let activeTransaction;

const chat = {
  id: CHAT_ID,
  doctorId: 'doc-1',
  patientId: 'pat-1',
  clinicId: 'clinic-1',
  doctor: { userId: 'doctor-user' },
  clinic: { adminId: 'admin-user', doctorSharePercent: 80 },
};

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MESSAGE_PRICE_RUB;
  delete process.env.FILE_PRICE_RUB;

  activeTransaction = { LOCK: { UPDATE: 'UPDATE' } };
  models.sequelize.transaction.mockImplementation(async (fn) => fn(activeTransaction));
  models.Chat.findByPk.mockResolvedValue(chat);
  models.Transaction.create.mockResolvedValue({ id: 'tx-1' });
  BalanceService.charge.mockResolvedValue({ success: true, balanceBefore: 100, balanceAfter: 50 });
  BalanceService.deposit.mockResolvedValue({ success: true });
});

describe('Server-side price pinning (services/paymentService.js)', () => {
  test('a message payment cannot be made cheaper by the client', async () => {
    const r = await PaymentService.processMessagePayment('patient-user', 1, 'RUB', CHAT_ID, null, null);
    expect(r.success).toBe(true);
    expect(BalanceService.charge).toHaveBeenCalledWith('patient-user', 50, 'RUB', 'Оплата сообщения', expect.anything());
  });

  test('a file payment cannot be made cheaper by the client', async () => {
    const r = await PaymentService.processFilePayment('patient-user', 1, 'RUB', 'file-1', null);
    expect(r.success).toBe(true);
    expect(BalanceService.charge).toHaveBeenCalledWith('patient-user', 100, 'RUB', 'Оплата файла', expect.anything());
  });

  test('subscription prices are fixed (monthly=500, yearly=5000)', async () => {
    await PaymentService.processSubscriptionPayment('u1', 1, 'RUB', 'monthly', null);
    expect(BalanceService.charge).toHaveBeenLastCalledWith('u1', 500, 'RUB', 'Оплата подписки', expect.anything());
    await PaymentService.processSubscriptionPayment('u1', 1, 'RUB', 'yearly', null);
    expect(BalanceService.charge).toHaveBeenLastCalledWith('u1', 5000, 'RUB', 'Оплата подписки', expect.anything());
  });

  test('chargeMessagePayment ignores the amount option', async () => {
    await PaymentService.chargeMessagePayment('patient-user', chat, { amount: 1 });
    expect(BalanceService.charge).toHaveBeenCalledWith('patient-user', 50, 'RUB', 'Оплата сообщения', expect.anything());
  });
});

describe('Production payment method availability', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousTestBalance = process.env.TEST_BALANCE_ENABLED;
  const previousAppEnv = process.env.APP_ENV;

  afterEach(() => {
    process.env.NODE_ENV = previousNodeEnv;
    if (previousTestBalance === undefined) delete process.env.TEST_BALANCE_ENABLED;
    else process.env.TEST_BALANCE_ENABLED = previousTestBalance;
    if (previousAppEnv === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = previousAppEnv;
  });

  test('hides test balance in production by default', async () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'production';
    delete process.env.TEST_BALANCE_ENABLED;
    const methods = await PaymentService.getPaymentMethods();
    expect(methods.find((method) => method.id === 'test_balance').isAvailable).toBe(false);
  });

  test('exposes test balance in an explicitly opted-in isolated staging environment', async () => {
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'staging';
    process.env.TEST_BALANCE_ENABLED = 'true';
    const methods = await PaymentService.getPaymentMethods();
    expect(methods.find((method) => method.id === 'test_balance').isAvailable).toBe(true);
  });
});

describe('Refund atomicity and idempotency', () => {
  let originalTransaction;

  beforeEach(() => {
    originalTransaction = {
      id: 'payment-1',
      userId: 'patient-user',
      type: 'message_payment',
      status: 'completed',
      amount: 50,
      currency: 'RUB',
      paymentMethod: 'test_balance',
      update: jest.fn().mockResolvedValue(undefined),
    };
    models.Transaction.findOne.mockResolvedValue(originalTransaction);
    models.Transaction.create.mockResolvedValue({ id: 'refund-1' });
    BalanceService.deposit.mockResolvedValue({
      success: true,
      balance: { userId: 'patient-user', amount: 50, available: 50, reserved: 0 },
    });
  });

  test('refund locks the original payment and commits credit, refund row and status together', async () => {
    const result = await PaymentService.refundTransaction('payment-1', 'duplicate charge');

    expect(result.success).toBe(true);
    expect(models.Transaction.findOne).toHaveBeenCalledWith({
      where: { id: 'payment-1' },
      transaction: activeTransaction,
      lock: 'UPDATE',
    });
    expect(BalanceService.deposit).toHaveBeenCalledWith(
      'patient-user',
      50,
      'RUB',
      'Refund for transaction payment-1',
      { transaction: activeTransaction }
    );
    expect(models.Transaction.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'patient-user',
      type: 'refund',
      metadata: { originalTransactionId: 'payment-1' },
    }), { transaction: activeTransaction });
    expect(originalTransaction.update).toHaveBeenCalledWith(expect.objectContaining({
      status: 'refunded',
    }), { transaction: activeTransaction });
  });

  test('a refunded payment cannot be credited twice', async () => {
    originalTransaction.status = 'refunded';
    const result = await PaymentService.refundTransaction('payment-1', 'retry');
    expect(result).toMatchObject({ success: false, error: 'INVALID_STATUS' });
    expect(BalanceService.deposit).not.toHaveBeenCalled();
    expect(models.Transaction.create).not.toHaveBeenCalled();
  });

  test('payouts and deposits cannot be refunded as incoming payments', async () => {
    originalTransaction.type = 'payout';
    const result = await PaymentService.refundTransaction('payment-1', 'wrong type');
    expect(result).toMatchObject({ success: false, error: 'INVALID_TRANSACTION_TYPE' });
    expect(BalanceService.deposit).not.toHaveBeenCalled();
    expect(models.Transaction.create).not.toHaveBeenCalled();
  });

  test('a failed balance credit creates no refund row and does not change the original payment', async () => {
    BalanceService.deposit.mockRejectedValue(new Error('test balance disabled'));
    const result = await PaymentService.refundTransaction('payment-1', 'provider unavailable');
    expect(result).toMatchObject({ success: false, error: 'REFUND_ERROR' });
    expect(models.Transaction.create).not.toHaveBeenCalled();
    expect(originalTransaction.update).not.toHaveBeenCalled();
  });
});

describe('Payment schema validation', () => {
  test('rejects zero, negative, string amounts and invalid types', () => {
    expect(processPaymentSchema.validate({ type: 'message', amount: 0 }).error).toBeTruthy();
    expect(processPaymentSchema.validate({ type: 'message', amount: -5 }).error).toBeTruthy();
    expect(processPaymentSchema.validate({ type: 'message', amount: '50abc' }).error).toBeTruthy();
    expect(processPaymentSchema.validate({ type: 'evil' }).error).toBeTruthy();
    expect(processPaymentSchema.validate({ type: 'deposit', amount: 500 }).error).toBeFalsy();
  });

  test('test-balance deposit is capped at 100000', () => {
    expect(depositSchema.validate({ amount: 100001 }).error).toBeTruthy();
    expect(depositSchema.validate({ amount: 500 }).error).toBeFalsy();
  });
});

describe('HTTP hardening', () => {
  const bigApp = express();
  bigApp.use(express.json());
  bigApp.post('/api/echo', (req, res) => res.json({ ok: true }));

  test('oversized JSON bodies are rejected with 413 (default 100kb limit)', async () => {
    const big = { blob: 'A'.repeat(200 * 1024) };
    const res = await request(bigApp).post('/api/echo').send(big);
    expect(res.status).toBe(413);
  });
});

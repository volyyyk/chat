/**
 * Security tests: a balance credit must never be reachable by a patient.
 *
 * The platform has no real payment provider, so a "deposit" adds money to a
 * balance without charging anybody. Three endpoints used to do that for any
 * authenticated caller (and a payer could also refund themselves), which let a
 * patient mint money and pay doctors with it. All three are now limited to an
 * administrator unless the deployment opts in with
 * ALLOW_SELF_SERVICE_TEST_DEPOSIT=true.
 */

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'balance-minting-secret';

jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

jest.mock('../../src/services/balanceService', () => ({
  deposit: jest.fn().mockResolvedValue({ success: true, transaction: {} }),
  withdraw: jest.fn(),
  reserve: jest.fn(),
  release: jest.fn(),
  commit: jest.fn(),
  charge: jest.fn(),
  hasSufficientBalance: jest.fn(),
  getBalance: jest.fn(),
}));

jest.mock('../../src/services/paymentService', () => ({
  processMessagePayment: jest.fn(),
  processFilePayment: jest.fn(),
  processSubscriptionPayment: jest.fn(),
}));

jest.mock('../../src/models', () => ({
  User: { findByPk: jest.fn(), findOne: jest.fn() },
  Doctor: { create: jest.fn(), findOne: jest.fn() },
  Patient: { create: jest.fn(), findOne: jest.fn() },
  Clinic: { findOne: jest.fn(), create: jest.fn() },
  Chat: { findByPk: jest.fn(), findOne: jest.fn(), findAll: jest.fn() },
  ChatParticipant: { findOne: jest.fn(), findAll: jest.fn() },
  Transaction: {
    findOne: jest.fn(),
    create: jest.fn(),
    findAndCountAll: jest.fn(),
    findAll: jest.fn(),
    count: jest.fn(),
    sum: jest.fn(),
    findByPk: jest.fn(),
    update: jest.fn(),
  },
  Balance: { findOne: jest.fn() },
  BalanceReserve: { findOne: jest.fn(), create: jest.fn() },
  Session: { create: jest.fn(), destroy: jest.fn(), findOne: jest.fn().mockResolvedValue({ token: 'hashed' }) },
  RefreshToken: { create: jest.fn(), findOne: jest.fn(), destroy: jest.fn() },
  sequelize: { transaction: jest.fn() },
  Sequelize: { Op: {}, fn: jest.fn(), col: jest.fn() },
}));

const jwt = require('jsonwebtoken');
const request = require('supertest');
const express = require('express');
const models = require('../../src/models');
const BalanceService = require('../../src/services/balanceService');
const txRoutes = require('../../src/routes/transactions');
const paymentRoutes = require('../../src/routes/payments');
const { notFound, errorHandler } = require('../../src/middleware/errorHandler');

const app = express();
app.use(express.json());
app.use('/api/transactions', txRoutes);
app.use('/api/payments', paymentRoutes);
app.use(notFound);
app.use(errorHandler);

const PATIENT = 'a1b2c3d4-e89b-42d3-a456-426614174101';
const ADMIN = 'a1b2c3d4-e89b-42d3-a456-426614174102';

const sign = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '5m' });

const baseUser = {
  id: PATIENT,
  email: 'patient@medchat.test',
  role: 'patient',
  status: 'active',
  patientProfile: { id: 'pat-1' },
  lastActivityAt: new Date(),
  update: jest.fn(),
};

const adminUser = {
  ...baseUser,
  id: ADMIN,
  email: 'admin@medchat.test',
  role: 'system_admin',
  patientProfile: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ALLOW_SELF_SERVICE_TEST_DEPOSIT;
  models.User.findByPk.mockResolvedValue(baseUser);
});

afterEach(() => {
  delete process.env.ALLOW_SELF_SERVICE_TEST_DEPOSIT;
  process.env.NODE_ENV = 'test';
});

describe('a patient cannot create money', () => {
  test('POST /api/transactions/balance/deposit is forbidden (403)', async () => {
    const res = await request(app)
      .post('/api/transactions/balance/deposit')
      .set('Authorization', 'Bearer ' + sign(PATIENT))
      .send({ amount: 5000 });

    expect(res.status).toBe(403);
    expect(BalanceService.deposit).not.toHaveBeenCalled();
  });

  test('POST /api/payments/process with type=deposit is forbidden (403)', async () => {
    const res = await request(app)
      .post('/api/payments/process')
      .set('Authorization', 'Bearer ' + sign(PATIENT))
      .send({ type: 'deposit', amount: 5000 });

    expect(res.status).toBe(403);
    expect(BalanceService.deposit).not.toHaveBeenCalled();
  });

  test('POST /api/payments/process with type=package is forbidden (403)', async () => {
    const res = await request(app)
      .post('/api/payments/process')
      .set('Authorization', 'Bearer ' + sign(PATIENT))
      .send({ type: 'package', amount: 5000 });

    expect(res.status).toBe(403);
    expect(BalanceService.deposit).not.toHaveBeenCalled();
  });

  test('POST /api/transactions with paymentMethod=test_balance is forbidden (403)', async () => {
    const res = await request(app)
      .post('/api/transactions')
      .set('Authorization', 'Bearer ' + sign(PATIENT))
      .send({
        userId: PATIENT,
        type: 'deposit',
        amount: 5000,
        paymentMethod: 'test_balance',
      });

    expect(res.status).toBe(403);
    expect(BalanceService.deposit).not.toHaveBeenCalled();
  });
});

describe('an administrator may credit a balance', () => {
  beforeEach(() => {
    models.User.findByPk.mockResolvedValue(adminUser);
  });

  test('deposit succeeds (200) and reaches the balance service', async () => {
    const res = await request(app)
      .post('/api/transactions/balance/deposit')
      .set('Authorization', 'Bearer ' + sign(ADMIN))
      .send({ amount: 500 });

    expect(res.status).toBeLessThan(300);
    expect(BalanceService.deposit).toHaveBeenCalledTimes(1);
  });
});

describe('the opt-in demo flag', () => {
  test('self-service top-up works only when ALLOW_SELF_SERVICE_TEST_DEPOSIT=true', async () => {
    process.env.ALLOW_SELF_SERVICE_TEST_DEPOSIT = 'true';

    const res = await request(app)
      .post('/api/transactions/balance/deposit')
      .set('Authorization', 'Bearer ' + sign(PATIENT))
      .send({ amount: 500 });

    expect(res.status).toBeLessThan(300);
    expect(BalanceService.deposit).toHaveBeenCalledTimes(1);
  });

  test('the opt-in is ignored when NODE_ENV=production', async () => {
    process.env.ALLOW_SELF_SERVICE_TEST_DEPOSIT = 'true';
    process.env.NODE_ENV = 'production';

    const res = await request(app)
      .post('/api/transactions/balance/deposit')
      .set('Authorization', 'Bearer ' + sign(PATIENT))
      .send({ amount: 500 });

    expect(res.status).toBe(403);
    expect(BalanceService.deposit).not.toHaveBeenCalled();
  });

  test('any value other than the string true keeps the endpoint closed', async () => {
    process.env.ALLOW_SELF_SERVICE_TEST_DEPOSIT = '1';

    const res = await request(app)
      .post('/api/transactions/balance/deposit')
      .set('Authorization', 'Bearer ' + sign(PATIENT))
      .send({ amount: 500 });

    expect(res.status).toBe(403);
    expect(BalanceService.deposit).not.toHaveBeenCalled();
  });
});

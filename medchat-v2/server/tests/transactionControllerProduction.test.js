'use strict';

jest.mock('../src/models', () => ({
  User: {},
  Doctor: {},
  Patient: {},
  Clinic: {},
  Chat: {},
  Transaction: { create: jest.fn() },
}));

jest.mock('../src/services/balanceService', () => ({
  deposit: jest.fn(),
  reserve: jest.fn(),
}));

const models = require('../src/models');
const TransactionController = require('../src/controllers/transactionController');

describe('unconfigured payment methods in production', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'production';
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  test('does not create pending transactions for non-test payment providers', async () => {
    const req = {
      body: {
        type: 'message_payment',
        amount: 50,
        currency: 'RUB',
        paymentMethod: 'card',
      },
      user: { id: 'user-1', role: 'patient' },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await TransactionController.create(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]).toMatchObject({
      statusCode: 503,
      code: 'PAYMENT_PROVIDER_NOT_CONFIGURED',
    });
    expect(models.Transaction.create).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});

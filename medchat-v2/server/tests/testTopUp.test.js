'use strict';

jest.mock('../src/models', () => ({
  Sequelize: { fn: jest.fn(), col: jest.fn() },
  Transaction: {},
}));

jest.mock('../src/services/balanceService', () => ({
  assertTestBalanceEnabled: jest.fn(),
  deposit: jest.fn(),
  getBalance: jest.fn(),
}));

const BalanceService = require('../src/services/balanceService');
const PaymentController = require('../src/controllers/paymentController');

const invoke = async () => {
  const req = { user: { id: 'user-1', role: 'patient' } };
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  let nextError = null;
  await PaymentController.testTopUp(req, res, (err) => { nextError = err; });
  return { res, nextError };
};

describe('POST /api/payments/test-topup (simulated +1000 RUB)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    BalanceService.assertTestBalanceEnabled.mockImplementation(() => {});
    BalanceService.deposit.mockResolvedValue({
      success: true,
      transaction: { id: 'tx-1', amount: 1000 },
      balance: { userId: 'user-1', currency: 'RUB', amount: 1000, available: 1000, reserved: 0 },
    });
  });

  test('credits 1000 RUB with a simulated receipt and payment metadata', async () => {
    const { res, nextError } = await invoke();
    expect(nextError).toBeNull();
    expect(res.statusCode).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.simulated).toBe(true);
    expect(res.body.data.payment).toEqual(expect.objectContaining({
      provider: 'test_gateway',
      amount: 1000,
      currency: 'RUB',
      status: 'completed',
      simulated: true,
    }));
    expect(res.body.data.payment.providerTransactionId).toMatch(/^test_/);
    expect(res.body.data.payment.receipt).toEqual(expect.objectContaining({
      title: 'Кассовый чек (имитация)',
      amount: 1000,
      currency: 'RUB',
      status: 'paid',
    }));
    expect(res.body.data.balance.available).toBe(1000);

    expect(BalanceService.deposit).toHaveBeenCalledTimes(1);
    const [userId, amount, currency, description, options] = BalanceService.deposit.mock.calls[0];
    expect(userId).toBe('user-1');
    expect(amount).toBe(1000);
    expect(currency).toBe('RUB');
    expect(description).toContain('имитация оплаты');
    expect(options.providerTransactionId).toMatch(/^test_/);
    expect(options.metadata).toEqual(expect.objectContaining({
      category: 'test_topup',
      simulated: true,
      provider: 'test_gateway',
    }));
  });

  test('fails closed when test balance is disabled', async () => {
    BalanceService.assertTestBalanceEnabled.mockImplementation(() => {
      throw new Error('TEST_BALANCE_DISABLED');
    });
    const { res, nextError } = await invoke();
    expect(res.statusCode).toBeNull();
    expect(nextError).toBeInstanceOf(Error);
    expect(BalanceService.deposit).not.toHaveBeenCalled();
  });
});

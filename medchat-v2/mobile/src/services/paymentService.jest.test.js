/**
 * Имитация оплаты +1000 ₽ на мобильном: контракт с POST /api/payments/test-topup.
 */

jest.mock('../config/config', () => ({
  __esModule: true,
  API_BASE_URL: 'https://api.test',
}));

const { paymentService } = require('./paymentService');

describe('paymentService.testTopUp', () => {
  afterEach(() => {
    delete global.fetch;
  });

  test('отправляет POST /api/payments/test-topup с токеном и возвращает чек и баланс', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        simulated: true,
        data: {
          payment: {
            amount: 1000,
            currency: 'RUB',
            status: 'completed',
            receipt: { number: 'TEST-ABC', title: 'Кассовый чек (имитация)' },
          },
          transaction: { id: 'tx-1', amount: 1000 },
          balance: { available: 1000, currency: 'RUB' },
        },
      }),
    }));

    const res = await paymentService.testTopUp('tok-1');

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.test/api/payments/test-topup',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer tok-1' }),
      })
    );
    expect(res.success).toBe(true);
    expect(res.payment.amount).toBe(1000);
    expect(res.payment.receipt.number).toBe('TEST-ABC');
    expect(res.balance.available).toBe(1000);
  });

  test('возвращает success=false и сообщение сервера при отказе', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      json: async () => ({ success: false, message: 'Test balance is disabled' }),
    }));

    const res = await paymentService.testTopUp('tok-1');
    expect(res.success).toBe(false);
    expect(res.message).toBe('Test balance is disabled');
  });
});

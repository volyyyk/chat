'use strict';

jest.mock('../src/models', () => ({
  sequelize: { transaction: jest.fn() },
}));

const models = require('../src/models');
const BalanceService = require('../src/services/balanceService');

describe('test-balance production safety', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'production';
    delete process.env.TEST_BALANCE_ENABLED;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test.each([
    ['deposit', () => BalanceService.deposit('user-1', 100)],
    ['withdraw', () => BalanceService.withdraw('user-1', 100)],
    ['charge', () => BalanceService.charge('user-1', 100)],
    ['transfer', () => BalanceService.transfer('user-1', 'user-2', 100)],
    ['reserve', () => BalanceService.reserve('user-1', 100, 'RUB', 'test-reference')],
  ])('blocks %s in production unless explicitly enabled', async (_name, operation) => {
    expect(_name).toBeTruthy();
    await expect(operation()).rejects.toMatchObject({
      statusCode: 503,
      code: 'TEST_BALANCE_DISABLED',
    });
    expect(models.sequelize.transaction).not.toHaveBeenCalled();
  });

  test('allows test balance only after explicit opt-in for isolated staging', async () => {
    process.env.APP_ENV = 'staging';
    process.env.TEST_BALANCE_ENABLED = 'true';
    models.sequelize.transaction.mockResolvedValue({ started: true });

    await expect(BalanceService.deposit('user-1', 100)).resolves.toEqual({ started: true });
    expect(models.sequelize.transaction).toHaveBeenCalledTimes(1);
  });

  test('keeps test balance available in development and automated tests', async () => {
    process.env.NODE_ENV = 'test';
    process.env.APP_ENV = 'test';
    models.sequelize.transaction.mockResolvedValue({ started: true });

    await expect(BalanceService.deposit('user-1', 100)).resolves.toEqual({ started: true });
    expect(models.sequelize.transaction).toHaveBeenCalledTimes(1);
  });
});

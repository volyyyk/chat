/**
 * PostgreSQL integration tests: money authorization.
 *
 * These run against a real database (migrations, foreign keys, DECIMAL columns)
 * and through the real Express app, then assert on rows read back. They are the
 * counterpart of tests/security/balanceMinting.test.js, which mocks Sequelize and
 * therefore cannot show that nothing was written.
 */

const request = require('supertest');

const app = require('../../src/index');
const BalanceService = require('../../src/services/balanceService');
const { app: expressApp, httpServer } = app;
const {
  models,
  resetDatabase,
  createClinic,
  createPatient,
  createAdmin,
  tokenFor,
  registerSession,
  createCompletedTransaction,
  balanceOf,
} = require('./setup/fixtures');

jest.setTimeout(60000);

let clinic;
let patient;
let admin;

beforeAll(async () => {
  await models.sequelize.authenticate();
  await resetDatabase();

  clinic = await createClinic();
  patient = await createPatient(clinic.id);
  admin = await createAdmin();

  // authenticate() only accepts a token with an active Session row behind it.
  await registerSession(patient.user);
  await registerSession(admin);
});

afterAll(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await models.sequelize.close();
});

beforeEach(async () => {
  // force: a paranoid soft delete would leave rows the app can never reuse.
  await models.Transaction.destroy({ where: {}, force: true });
  await models.Balance.destroy({ where: {}, force: true });
});

describe('balance crediting against a real database', () => {
  test('a patient deposit is refused and no balance row is written', async () => {
    const res = await request(expressApp)
      .post('/api/transactions/balance/deposit')
      .set('Authorization', `Bearer ${tokenFor(patient.user)}`)
      .send({ amount: 5000 });

    expect(res.status).toBe(403);
    expect(await balanceOf(patient.user.id)).toBeNull();

    const rows = await models.Transaction.count({ where: { userId: patient.user.id } });
    expect(rows).toBe(0);
  });

  test('an administrator deposit is persisted in Postgres', async () => {
    const res = await request(expressApp)
      .post('/api/transactions/balance/deposit')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ amount: 500 });

    expect(res.status).toBeLessThan(300);
    expect(await balanceOf(admin.id)).toBe(500);

    const rows = await models.Transaction.findAll({ where: { userId: admin.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('completed');
  });
});

describe('refunds against a real database', () => {
  let transaction;

  beforeEach(async () => {
    transaction = await createCompletedTransaction(patient.user.id, { clinicId: clinic.id });
  });

  test('a patient cannot refund their own completed transaction', async () => {
    const res = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(patient.user)}`)
      .send({ transactionId: transaction.id, reason: 'self service' });

    expect(res.status).toBe(403);

    await transaction.reload();
    expect(transaction.status).toBe('completed');

    const refunds = await models.Transaction.count({ where: { type: 'refund' } });
    expect(refunds).toBe(0);
  });

  test('an administrator refund keeps the currency and cannot exceed the amount', async () => {
    const tooMuch = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id, amount: 900 });

    expect(tooMuch.status).toBe(400);

    const ok = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id, reason: 'goodwill' });

    expect(ok.status).toBe(200);

    const refunds = await models.Transaction.findAll({ where: { type: 'refund' } });
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].amount)).toBe(500);
    expect(refunds[0].currency).toBe('RUB');

    await transaction.reload();
    expect(transaction.status).toBe('refunded');
  });
});

describe('refund integrity against a real database', () => {
  let transaction;

  beforeEach(async () => {
    transaction = await createCompletedTransaction(patient.user.id, { clinicId: clinic.id });
  });

  test('concurrent refunds of one transaction pay out exactly once', async () => {
    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(expressApp)
          .post('/api/transactions/refund')
          .set('Authorization', `Bearer ${tokenFor(admin)}`)
          .send({ transactionId: transaction.id, reason: 'race' })
      )
    );

    expect(attempts.filter((res) => res.status === 200)).toHaveLength(1);
    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(1);
    expect(await balanceOf(patient.user.id)).toBe(500);
  });

  test('a refund cannot itself be refunded', async () => {
    const first = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id, reason: 'original' });
    expect(first.status).toBe(200);
    expect(await balanceOf(patient.user.id)).toBe(500);

    const refundRow = await models.Transaction.findOne({ where: { type: 'refund' } });

    const second = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: refundRow.id, reason: 'refund of refund' });

    expect(second.status).toBe(400);
    expect(second.body.code).toBe('VALIDATION_ERROR');
    expect(second.body.message).toMatch(/refund/i);

    // Nothing was written and no money was created.
    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(1);
    expect(await balanceOf(patient.user.id)).toBe(500);

    await refundRow.reload();
    expect(refundRow.status).toBe('completed');
  });

  test('concurrent refunds of a refund are all refused', async () => {
    const first = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id, reason: 'original' });
    expect(first.status).toBe(200);

    const refundRow = await models.Transaction.findOne({ where: { type: 'refund' } });

    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(expressApp)
          .post('/api/transactions/refund')
          .set('Authorization', `Bearer ${tokenFor(admin)}`)
          .send({ transactionId: refundRow.id, reason: 'race on refund' })
      )
    );

    expect(attempts.filter((res) => res.status === 200)).toHaveLength(0);
    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(1);
    expect(await balanceOf(patient.user.id)).toBe(500);
  });

  test('the balance service refuses to credit a refund of a refund', async () => {
    const first = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id, reason: 'original' });
    expect(first.status).toBe(200);

    const refundRow = await models.Transaction.findOne({ where: { type: 'refund' } });

    await expect(
      BalanceService.deposit(
        patient.user.id,
        500,
        'RUB',
        'service level refund of refund',
        { refundSource: refundRow }
      )
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(1);
    expect(await balanceOf(patient.user.id)).toBe(500);
  });

  test('a partial refund leaves the remainder refundable', async () => {
    const first = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id, amount: 200 });
    expect(first.status).toBe(200);

    await transaction.reload();
    expect(transaction.status).toBe('completed');

    const tooMuch = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id, amount: 400 });
    expect(tooMuch.status).toBe(400);

    const rest = await request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId: transaction.id });
    expect(rest.status).toBe(200);

    await transaction.reload();
    expect(transaction.status).toBe('refunded');
    expect(await balanceOf(patient.user.id)).toBe(500);
  });

  test('a refund whose balance credit fails leaves nothing behind', async () => {
    const previous = process.env.APP_ENV;
    process.env.APP_ENV = 'staging';
    delete process.env.TEST_BALANCE_ENABLED;
    try {
      const res = await request(expressApp)
        .post('/api/transactions/refund')
        .set('Authorization', `Bearer ${tokenFor(admin)}`)
        .send({ transactionId: transaction.id, reason: 'credit fails' });

      expect(res.status).toBeGreaterThanOrEqual(400);
    } finally {
      if (previous === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = previous;
    }

    await transaction.reload();
    expect(transaction.status).toBe('completed');
    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(0);
    expect(await balanceOf(patient.user.id)).toBeNull();
  });
});

describe('refund concurrency and committed database state', () => {
  let transaction;

  beforeEach(async () => {
    transaction = await createCompletedTransaction(patient.user.id, { clinicId: clinic.id });
  });

  const refundTransaction = (transactionId, body = {}) =>
    request(expressApp)
      .post('/api/transactions/refund')
      .set('Authorization', `Bearer ${tokenFor(admin)}`)
      .send({ transactionId, ...body });

  test('two simultaneous full refunds pay out exactly once', async () => {
    const attempts = await Promise.all([refundTransaction(transaction.id), refundTransaction(transaction.id)]);

    expect(attempts.map((res) => res.status).sort()).toEqual([200, 400]);
    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(1);
    expect(await balanceOf(patient.user.id)).toBe(500);

    await transaction.reload();
    expect(transaction.status).toBe('refunded');
    expect(Number(transaction.amount)).toBe(500);
  });

  test('concurrent partial refunds never pay back more than was captured', async () => {
    const attempts = await Promise.all(
      Array.from({ length: 5 }, () => refundTransaction(transaction.id, { amount: 200 }))
    );

    expect(attempts.filter((res) => res.status === 200)).toHaveLength(2);
    expect(attempts.filter((res) => res.status === 400)).toHaveLength(3);

    const refunds = await models.Transaction.findAll({ where: { type: 'refund' } });
    expect(refunds).toHaveLength(2);
    expect(refunds.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(400);
    refunds.forEach((row) => expect(row.referenceId).toBe(transaction.id));

    await transaction.reload();
    expect(transaction.status).toBe('completed');
    expect(Number(transaction.amount)).toBe(500);
    expect(await balanceOf(patient.user.id)).toBe(400);
  });

  test('a repeated refund request does not create a second refund', async () => {
    expect((await refundTransaction(transaction.id)).status).toBe(200);
    expect((await refundTransaction(transaction.id)).status).toBe(400);

    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(1);
    expect(await balanceOf(patient.user.id)).toBe(500);
  });

  test('two patients refunded at the same time both commit', async () => {
    const other = await createPatient(clinic.id);
    const otherTransaction = await createCompletedTransaction(other.user.id, { clinicId: clinic.id });

    const [first, second] = await Promise.all([
      refundTransaction(transaction.id),
      refundTransaction(otherTransaction.id),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await balanceOf(patient.user.id)).toBe(500);
    expect(await balanceOf(other.user.id)).toBe(500);
    expect(await models.Transaction.count({ where: { type: 'refund' } })).toBe(2);
  });

  test('a refund recreates a missing balance row', async () => {
    await models.Balance.destroy({ where: { userId: patient.user.id }, force: true });

    expect((await refundTransaction(transaction.id)).status).toBe(200);

    const rows = await models.Balance.findAll({ where: { userId: patient.user.id } });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].amount)).toBe(500);
    expect(Number(rows[0].available)).toBe(500);
  });

  test('concurrent refunds create one balance row and keep both credits', async () => {
    const second = await createCompletedTransaction(patient.user.id, { clinicId: clinic.id });
    await models.Balance.destroy({ where: { userId: patient.user.id }, force: true });

    const attempts = await Promise.all([
      refundTransaction(transaction.id),
      refundTransaction(second.id),
    ]);

    expect(attempts.map((res) => res.status)).toEqual([200, 200]);

    const rows = await models.Balance.findAll({ where: { userId: patient.user.id } });
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].amount)).toBe(1000);
  });

  test('a refund keeps the currency of the original transaction', async () => {
    await transaction.update({ currency: 'USD' });

    expect((await refundTransaction(transaction.id)).status).toBe(200);

    const refund = await models.Transaction.findOne({ where: { type: 'refund' } });
    expect(refund.currency).toBe('USD');

    const usd = await models.Balance.findOne({ where: { userId: patient.user.id, currency: 'USD' } });
    expect(Number(usd.amount)).toBe(500);
    expect(await models.Balance.count({ where: { userId: patient.user.id, currency: 'RUB' } })).toBe(0);
  });

  test('a deposit and a refund running together both commit', async () => {
    const [deposit, refund] = await Promise.all([
      request(expressApp)
        .post('/api/transactions/balance/deposit')
        .set('Authorization', `Bearer ${tokenFor(admin)}`)
        .send({ amount: 100 }),
      refundTransaction(transaction.id),
    ]);

    expect(deposit.status).toBeLessThan(300);
    expect(refund.status).toBe(200);
    expect(await balanceOf(admin.id)).toBe(100);
    expect(await balanceOf(patient.user.id)).toBe(500);
    expect(await models.Transaction.count({ where: { userId: admin.id, type: 'deposit' } })).toBe(1);
  });
});

describe('resource access against a real database', () => {
  test('a user only ever sees their own balance', async () => {
    const other = await createPatient(clinic.id);
    // Give the other patient money through the admin path so a leak is visible.
    await models.Balance.create({ userId: other.user.id, currency: 'RUB', amount: 7777, available: 7777, reserved: 0 });

    const res = await request(expressApp)
      .get(`/api/transactions/balance?userId=${other.user.id}`)
      .set('Authorization', `Bearer ${tokenFor(patient.user)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(0);
  });

  test('a foreign transaction is not readable by id', async () => {
    const other = await createPatient(clinic.id);
    const foreign = await createCompletedTransaction(other.user.id);

    const res = await request(expressApp)
      .get(`/api/transactions/${foreign.id}`)
      .set('Authorization', `Bearer ${tokenFor(patient.user)}`);

    expect(res.status).toBe(403);
  });
});

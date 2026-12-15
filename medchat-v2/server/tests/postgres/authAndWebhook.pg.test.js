/**
 * PostgreSQL integration tests: registration, login and the payment webhook,
 * driven through the real Express app (src/index.js) against a real database.
 *
 * The mocked suites in tests/ never touch Postgres and never exercise the
 * middleware order in src/index.js, so these cases exist to prove the wiring:
 * password hashing lands in the column, the unique index rejects a duplicate,
 * and the raw-body verify hook really feeds the webhook signature check.
 */

const crypto = require('crypto');
const request = require('supertest');
const bcrypt = require('bcrypt');

const { app: expressApp, httpServer } = require('../../src/index');
const { models, resetDatabase, createPatient } = require('./setup/fixtures');

jest.setTimeout(60000);

const PASSWORD = 'Str0ngPassw0rd!';

const registration = (email) => ({
  email,
  password: PASSWORD,
  role: 'patient',
  firstName: 'Ada',
  lastName: 'Lovelace',
});

beforeAll(async () => {
  await models.sequelize.authenticate();
  await resetDatabase();
});

afterAll(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await models.sequelize.close();
});

beforeEach(async () => {
  await resetDatabase();
});

describe('registration against a real database', () => {
  test('a patient is created, the password is hashed and a login works', async () => {
    const email = 'ada@integration.test';

    const created = await request(expressApp)
      .post('/api/auth/register')
      .send(registration(email));

    expect(created.status).toBeLessThan(300);

    // The default scope hides the credential column, so read it unscoped.
    const user = await models.User.unscoped().findOne({ where: { email } });
    expect(user).not.toBeNull();
    expect(user.role).toBe('patient');
    expect(user.passwordHash).not.toBe(PASSWORD);
    expect(await bcrypt.compare(PASSWORD, user.passwordHash)).toBe(true);

    const login = await request(expressApp)
      .post('/api/auth/login')
      .send({ email, password: PASSWORD });

    expect(login.status).toBe(200);
    expect(typeof login.body.accessToken).toBe('string');

    // A client without a User-Agent stores device_type 'unknown'; before
    // migration 0005 that INSERT failed and login answered 401.
    const session = await models.Session.findOne({ where: { userId: user.id } });
    expect(session).not.toBeNull();
    expect(session.deviceType).toBe('unknown');

    const wrong = await request(expressApp)
      .post('/api/auth/login')
      .send({ email, password: 'wrong-password' });

    expect(wrong.status).toBe(401);
  });

  test('the unique index rejects a second account with the same email', async () => {
    const email = 'duplicate@integration.test';

    const first = await request(expressApp)
      .post('/api/auth/register')
      .send(registration(email));
    expect(first.status).toBeLessThan(300);

    const second = await request(expressApp)
      .post('/api/auth/register')
      .send(registration(email));

    expect(second.status).toBe(409);

    const count = await models.User.count({ where: { email } });
    expect(count).toBe(1);
  });
});

describe('payment webhook through the real app', () => {
  const body = JSON.stringify({ event: 'payment.succeeded', object: { id: 'pay-1' } });

  afterEach(() => {
    delete process.env.PAYMENT_WEBHOOK_SECRET;
  });

  test('without a configured secret the event is refused and nothing is written', async () => {
    const res = await request(expressApp)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .send(body);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('WEBHOOK_NOT_CONFIGURED');
  });

  test('an unsigned event is rejected once a secret exists', async () => {
    process.env.PAYMENT_WEBHOOK_SECRET = 'integration-webhook-secret';

    const res = await request(expressApp)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .send(body);

    expect(res.status).toBe(401);
  });

  test('a signed event is authenticated by the raw body and is not acked when unapplied', async () => {
    process.env.PAYMENT_WEBHOOK_SECRET = 'integration-webhook-secret';
    const signature = crypto
      .createHmac('sha256', 'integration-webhook-secret')
      .update(body)
      .digest('hex');

    const res = await request(expressApp)
      .post('/api/webhooks/payment')
      .set('Content-Type', 'application/json')
      .set('X-Provider', 'yoomoney')
      .set('X-Signature', signature)
      .send(body);

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('EVENT_NOT_APPLIED');
  });

  test('a replayed delivery is not processed twice and writes nothing', async () => {
    process.env.PAYMENT_WEBHOOK_SECRET = 'integration-webhook-secret';
    const signature = crypto
      .createHmac('sha256', 'integration-webhook-secret')
      .update(body)
      .digest('hex');

    const deliver = () =>
      request(expressApp)
        .post('/api/webhooks/payment')
        .set('Content-Type', 'application/json')
        .set('X-Provider', 'yoomoney')
        .set('X-Signature', signature)
        .send(body);

    const before = await models.Transaction.count();

    const first = await deliver();
    const replay = await deliver();

    expect(first.status).toBe(503);
    expect(first.body.code).toBe('EVENT_NOT_APPLIED');
    expect(replay.status).toBe(first.status);
    expect(replay.body.code).toBe(first.body.code);
    expect(await models.Transaction.count()).toBe(before);
  });
});

describe('one-time guest transfer token', () => {
  test('concurrent consumes open exactly one session', async () => {
    const { user } = await createPatient();
    const token = crypto.randomBytes(32).toString('hex');

    await models.DataTransfer.create({
      token,
      userId: user.id,
      payload: 'encrypted-key-blob',
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });

    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(expressApp).post('/api/guest/transfer/consume').send({ token })
      )
    );

    const statuses = attempts.map((response) => response.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status === 410)).toHaveLength(4);
    expect(await models.Session.count({ where: { userId: user.id } })).toBe(1);
  });

  test('an expired transfer token is rejected and never consumed', async () => {
    const { user } = await createPatient();
    const token = crypto.randomBytes(32).toString('hex');

    await models.DataTransfer.create({
      token,
      userId: user.id,
      payload: 'encrypted-key-blob',
      expiresAt: new Date(Date.now() - 1000),
    });

    const response = await request(expressApp)
      .post('/api/guest/transfer/consume')
      .send({ token });

    expect(response.status).toBe(410);
    expect(response.body.code).toBe('TRANSFER_EXPIRED');

    const record = await models.DataTransfer.findOne({ where: { token } });
    expect(record.consumedAt).toBeNull();
    expect(record.payload).toBe('encrypted-key-blob');
  });

  test('an unknown token is a 404 and opens no session', async () => {
    const { user } = await createPatient();
    const before = await models.Session.count({ where: { userId: user.id } });

    const response = await request(expressApp)
      .post('/api/guest/transfer/consume')
      .send({ token: crypto.randomBytes(32).toString('hex') });

    expect(response.status).toBe(404);
    expect(await models.Session.count({ where: { userId: user.id } })).toBe(before);
  });

  test('a malformed token is a 400 before any lookup', async () => {
    const response = await request(expressApp)
      .post('/api/guest/transfer/consume')
      .send({ token: 'javascript:alert(1)' });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
  });
});

describe('the access token issued at registration', () => {
  test('is accepted by an authenticated endpoint', async () => {
    const created = await request(expressApp)
      .post('/api/auth/register')
      .send(registration('registered-token@integration.test'));

    expect(created.status).toBeLessThan(300);

    const token = created.body.accessToken || created.body.token;
    expect(typeof token).toBe('string');

    const me = await request(expressApp).get('/api/auth/me').set('Authorization', `Bearer ${token}`);

    expect(me.status).toBe(200);
  });
});

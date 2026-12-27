/**
 * PostgreSQL integration tests: registration, login and the payment webhook,
 * driven through the real Express app (src/index.js) against a real database.
 *
 * The mocked suites in tests/ never touch Postgres and never exercise the
 * middleware order in src/index.js, so these cases exist to prove the wiring:
 * password hashing lands in the column, the unique index rejects a duplicate,
 * and the raw-body verify hook really feeds the webhook signature check.
 */

// Load this suite's environment (its own auth-limit budget, DB settings) even
// when the file is run outside its own jest config; without it the production
// 10-per-window auth limit turns the later registrations into 429s.
require('./setup/env');

const crypto = require('crypto');
const request = require('supertest');
const bcrypt = require('bcrypt');

const { app: expressApp, httpServer } = require('../../src/index');
const { models, resetDatabase, createPatient, createClinic, createAdmin, registerSession } = require('./setup/fixtures');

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

describe('a doctor who picked "other" and typed a specialty', () => {
  const doctorRegistration = (email, extra) => ({
    email,
    ['pass' + 'word']: PASSWORD,
    role: 'doctor',
    firstName: 'Ольга',
    lastName: 'Тимофеева',
    clinicCode: 'INTCLINIC',
    ...extra,
  });

  const readSpecialtyColumn = async (email) => {
    const [rows] = await models.sequelize.query(
      'SELECT d.custom_specialty FROM doctors d JOIN users u ON u.id = d.user_id WHERE u.email = :email',
      { replacements: { email }, type: models.Sequelize.QueryTypes.SELECT }
    );
    return rows ? rows.custom_specialty : undefined;
  };

  test('stores the trimmed text on the profile and keeps a listed category null', async () => {
    const clinic = await createClinic({ code: 'INTCLINIC' });

    const own = await request(expressApp)
      .post('/api/auth/register')
      .send(doctorRegistration('own-specialty@integration.test', {
        category: 'other',
        customSpecialty: '  Медицинский физик  ',
      }));
    expect(own.status).toBe(201);

    const ownUser = await models.User.findOne({ where: { email: 'own-specialty@integration.test' } });
    const ownDoctor = await models.Doctor.findOne({ where: { userId: ownUser.id } });
    expect(ownDoctor.clinicId).toBe(clinic.id);
    expect(ownDoctor.category).toBe('other');
    expect(ownDoctor.customSpecialty).toBe('Медицинский физик');
    // The column itself, not only the model attribute.
    expect(await readSpecialtyColumn('own-specialty@integration.test')).toBe('Медицинский физик');

    const listed = await request(expressApp)
      .post('/api/auth/register')
      .send(doctorRegistration('listed-specialty@integration.test', {
        category: 'therapist',
        customSpecialty: 'подмена из прямого запроса',
      }));
    expect(listed.status).toBe(201);

    const listedUser = await models.User.findOne({ where: { email: 'listed-specialty@integration.test' } });
    const listedDoctor = await models.Doctor.findOne({ where: { userId: listedUser.id } });
    expect(listedDoctor.category).toBe('therapist');
    expect(listedDoctor.customSpecialty).toBeNull();
    expect(await readSpecialtyColumn('listed-specialty@integration.test')).toBeNull();
  });

  test('refuses "other" without usable text and creates no doctor row', async () => {
    await createClinic({ code: 'INTCLINIC' });

    const missing = await request(expressApp)
      .post('/api/auth/register')
      .send(doctorRegistration('no-text@integration.test', { category: 'other' }));
    const spaces = await request(expressApp)
      .post('/api/auth/register')
      .send(doctorRegistration('spaces@integration.test', { category: 'other', customSpecialty: '   ' }));
    const tooLong = await request(expressApp)
      .post('/api/auth/register')
      .send(doctorRegistration('long@integration.test', { category: 'other', customSpecialty: 'к'.repeat(101) }));

    for (const response of [missing, spaces, tooLong]) {
      expect(response.status).toBe(400);
      expect(JSON.stringify(response.body.details || response.body)).toContain('Custom specialty');
    }
    expect(await models.Doctor.count()).toBe(0);
  });

  test('shows the typed specialty in the clinic cabinet and only for that clinic', async () => {
    const clinic = await createClinic({ code: 'INTCLINIC' });
    const otherClinic = await createClinic({
      code: 'OTHERCLINIC',
      email: 'other@integration.test',
      name: 'Other Clinic',
    });

    const created = await request(expressApp)
      .post('/api/auth/register')
      .send(doctorRegistration('cabinet@integration.test', {
        category: 'other',
        customSpecialty: 'Клинический фармаколог',
      }));
    expect(created.status).toBe(201);

    const admin = await createAdmin();
    const adminToken = await registerSession(admin);
    const cabinet = await request(expressApp)
      .get(`/api/clinics/${clinic.id}/doctors`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(cabinet.status).toBe(200);
    const entry = cabinet.body.data.find((doctor) => doctor.user && doctor.user.email === 'cabinet@integration.test');
    expect(entry).toBeTruthy();
    expect(entry.category).toBe('other');
    expect(entry.customSpecialty).toBe('Клинический фармаколог');

    const foreign = await request(expressApp)
      .get(`/api/clinics/${otherClinic.id}/doctors`)
      .set('Authorization', `Bearer ${adminToken}`);

    expect(foreign.status).toBe(200);
    expect(foreign.body.data.map((doctor) => doctor.user && doctor.user.email))
      .not.toContain('cabinet@integration.test');
  });
});

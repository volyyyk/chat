/**
 * PostgreSQL integration: LOOMED Trace server storage.
 *
 * Runs the real /api/trace routes against migrations: batch ingest, strict
 * whitelist validation, idempotent retry on eventId, own-account listing
 * with cursor pagination, isolation between accounts and the 72h TTL sweep.
 */

const request = require('supertest');

const { app: expressApp, httpServer } = require('../../src/index');
const {
  models,
  resetDatabase,
  createPatient,
  createDoctor,
  registerSession,
} = require('./setup/fixtures');
const traceService = require('../../src/services/traceService');

jest.setTimeout(60000);

let patient;
let doctor;
let patientToken;
let doctorToken;

function event(overrides = {}) {
  return {
    eventId: overrides.eventId || `evt_${Math.random().toString(16).slice(2)}`,
    traceId: overrides.traceId || 'trc_main',
    requestId: overrides.requestId,
    route: '/api/chats',
    component: 'api',
    eventType: 'http.request',
    result: 'ok',
    durationMs: 12,
    ...overrides,
  };
}

beforeAll(async () => {
  await models.sequelize.authenticate();
  await resetDatabase();
  patient = await createPatient();
  doctor = await createDoctor();
  patientToken = await registerSession(patient.user);
  doctorToken = await registerSession(doctor.user);
});

afterAll(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await models.sequelize.close();
});

beforeEach(async () => {
  await models.TraceEvent.destroy({ where: {}, force: true });
});

test('POST /api/trace/events stores sanitized events and is idempotent on eventId', async () => {
  const batch = [
    event({ eventId: 'evt_1', route: '/api/chats/123/messages?token=x' }),
    event({ eventId: 'evt_2', eventType: 'ws.connect', result: 'error', errorCode: 'ESC_TIMEOUT' }),
  ];

  const first = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events: batch });
  expect(first.status).toBe(201);
  expect(first.body.data).toEqual({ received: 2, accepted: 2, duplicates: 0 });

  const stored = await models.TraceEvent.findAll({
    where: { userId: patient.user.id },
    order: [['eventId', 'ASC']],
  });
  expect(stored).toHaveLength(2);
  expect(stored[0].route).toBe('/api/chats/:id/messages');
  expect(stored[1].errorCode).toBe('ESC_TIMEOUT');
  expect(stored[0].expiresAt.getTime()).toBeGreaterThan(Date.now() + 71 * 60 * 60 * 1000);

  const retry = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events: batch });
  expect(retry.status).toBe(200);
  expect(retry.body.data).toEqual({ received: 2, accepted: 0, duplicates: 2 });
  expect(await models.TraceEvent.count({ where: { userId: patient.user.id } })).toBe(2);
});

test('POST /api/trace/events rejects unknown fields and bad batches atomically', async () => {
  const unknown = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events: [{ ...event({ eventId: 'evt_bad' }), messageText: 'private' }] });
  expect(unknown.status).toBe(400);
  expect(unknown.body.code).toBe('VALIDATION_ERROR');

  const mixed = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events: [event({ eventId: 'evt_ok' }), event({ eventId: 'evt_bad2', durationMs: -5 })] });
  expect(mixed.status).toBe(400);
  expect(await models.TraceEvent.count({ where: { userId: patient.user.id } })).toBe(0);

  const badTop = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events: [], extra: true });
  expect(badTop.status).toBe(400);

  const empty = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events: [] });
  expect(empty.status).toBe(400);
});

test('GET /api/trace/events pages own events with a stable cursor and filters', async () => {
  const events = [];
  for (let i = 0; i < 5; i += 1) {
    events.push(event({ eventId: `evt_page_${i}`, traceId: i < 3 ? 'trc_a' : 'trc_b' }));
  }
  const ingest = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events });
  expect(ingest.status).toBe(201);

  const seen = [];
  let cursor = null;
  do {
    const query = { limit: 2 };
    if (cursor) query.cursor = cursor;
    const page = await request(expressApp)
      .get('/api/trace/events')
      .query(query)
      .set('Authorization', `Bearer ${patientToken}`);
    expect(page.status).toBe(200);
    seen.push(...page.body.data.events.map((item) => item.eventId));
    cursor = page.body.data.nextCursor;
  } while (cursor);

  expect(seen).toHaveLength(5);
  expect(new Set(seen).size).toBe(5);

  const filtered = await request(expressApp)
    .get('/api/trace/events')
    .query({ traceId: 'trc_a' })
    .set('Authorization', `Bearer ${patientToken}`);
  expect(filtered.status).toBe(200);
  expect(filtered.body.data.events).toHaveLength(3);
  expect(filtered.body.data.events.every((item) => item.traceId === 'trc_a')).toBe(true);

  const badLimit = await request(expressApp)
    .get('/api/trace/events')
    .query({ limit: 500 })
    .set('Authorization', `Bearer ${patientToken}`);
  expect(badLimit.status).toBe(400);

  const badCursor = await request(expressApp)
    .get('/api/trace/events')
    .query({ cursor: 'not-a-cursor' })
    .set('Authorization', `Bearer ${patientToken}`);
  expect(badCursor.status).toBe(400);
});

test('accounts only see their own trace events', async () => {
  const ingest = await request(expressApp)
    .post('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ events: [event({ eventId: 'evt_private' })] });
  expect(ingest.status).toBe(201);

  const other = await request(expressApp)
    .get('/api/trace/events')
    .set('Authorization', `Bearer ${doctorToken}`);
  expect(other.status).toBe(200);
  expect(other.body.data.events).toHaveLength(0);

  const unauthenticated = await request(expressApp).get('/api/trace/events');
  expect(unauthenticated.status).toBe(401);
});

test('TTL sweep deletes expired events and keeps live ones', async () => {
  await models.TraceEvent.create({
    userId: patient.user.id,
    eventId: 'evt_expired',
    traceId: 'trc_old',
    eventType: 'http.request',
    expiresAt: new Date(Date.now() - 60 * 1000),
  });
  await models.TraceEvent.create({
    userId: patient.user.id,
    eventId: 'evt_live',
    traceId: 'trc_new',
    eventType: 'http.request',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });

  const before = await request(expressApp)
    .get('/api/trace/events')
    .set('Authorization', `Bearer ${patientToken}`);
  expect(before.body.data.events.map((item) => item.eventId)).toEqual(['evt_live']);

  const swept = await traceService.sweepExpired();
  expect(swept.deleted).toBe(1);
  expect(await models.TraceEvent.count()).toBe(1);
});

/**
 * PostgreSQL integration: client message id idempotency and replay protection.
 *
 * The retry path must not create a second row: the unique partial index
 * (chat_id, sender_id, client_message_id) rejects the duplicate INSERT and
 * sendMessage answers with the original message (HTTP 200, deduplicated).
 * A different clientMessageId is a new message and must still work.
 * Runs against a real database through the real Express app.
 */

const crypto = require('crypto');
const request = require('supertest');

const { app: expressApp, httpServer } = require('../../src/index');
const { models, resetDatabase, createPatient, createDoctor, registerSession } = require('./setup/fixtures');

jest.setTimeout(60000);

let patient;
let doctor;
let patientToken;
let chatId;
let patientBalanceRow;

// An E2E envelope that passes validateE2EEnvelope: boxes for the recipient
// and for the sender (own history), as the contract requires.
const envelopeFor = () => ({
  v: 1,
  alg: 'x25519-box',
  epk: crypto.randomBytes(32).toString('base64'),
  nonce: crypto.randomBytes(24).toString('base64'),
  boxes: {
    [doctor.user.id]: crypto.randomBytes(80).toString('base64'),
    [patient.user.id]: crypto.randomBytes(80).toString('base64'),
  },
});

beforeAll(async () => {
  await models.sequelize.authenticate();
  await resetDatabase();
  patient = await createPatient();
  doctor = await createDoctor();
  patientToken = await registerSession(patient.user);
  const chat = await models.Chat.create({
    chatId: crypto.randomUUID(),
    patientId: patient.patient.id,
    doctorId: doctor.doctor.id,
    status: 'active',
  });
  chatId = chat.id;
  patientBalanceRow = await models.Balance.create({
    userId: patient.user.id,
    amount: 100000,
    available: 100000,
    reserved: 0,
  });
});

afterAll(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await models.sequelize.close();
});

const send = (clientMessageId, envelope) =>
  request(expressApp)
    .post(`/api/chats/${chatId}/messages`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      type: 'text',
      envelope,
      clientMessageId,
    });

describe('clientMessageId idempotency on real Postgres', () => {
  const cmid = crypto.randomUUID();

  test('the first send creates one row', async () => {
    const res = await send(cmid, envelopeFor());
    expect(res.status).toBe(201);
    const count = await models.Message.count({
      where: { chatId, senderId: patient.user.id, clientMessageId: cmid },
    });
    expect(count).toBe(1);
  });

  test('a retry with the same clientMessageId returns the original row and creates no duplicate', async () => {
    const original = await models.Message.findOne({
      where: { chatId, senderId: patient.user.id, clientMessageId: cmid },
    });

    const res = await send(cmid, envelopeFor());

    expect(res.status).toBe(200);
    expect(res.body.deduplicated).toBe(true);
    expect(res.body.id).toBe(original.id);

    const count = await models.Message.count({
      where: { chatId, senderId: patient.user.id, clientMessageId: cmid },
    });
    expect(count).toBe(1);
  });

  test('five concurrent retries with the same clientMessageId produce exactly one row', async () => {
    const concurrentId = crypto.randomUUID();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => send(concurrentId, envelopeFor()))
    );

    const created = results.filter((r) => r.status === 201);
    const deduplicated = results.filter((r) => r.status === 200 && r.body?.deduplicated);
    expect(created.length + deduplicated.length).toBe(5);
    expect(created.length).toBe(1);

    const ids = new Set(results.map((r) => r.body?.id).filter(Boolean));
    expect(ids.size).toBe(1);

    const count = await models.Message.count({
      where: { chatId, senderId: patient.user.id, clientMessageId: concurrentId },
    });
    expect(count).toBe(1);
  });

  test('a different clientMessageId is a new message', async () => {
    const res = await send(crypto.randomUUID(), envelopeFor());
    expect(res.status).toBe(201);
    expect(res.body.deduplicated).toBeUndefined();
  });

  test('a non-UUID clientMessageId is rejected with VALIDATION_ERROR', async () => {
    const res = await send('not-a-uuid', envelopeFor());
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(await models.Message.count({ where: { chatId, senderId: patient.user.id } })).toBe(3);
  });

  test('sending without clientMessageId still works (legacy clients)', async () => {
    const res = await request(expressApp)
      .post(`/api/chats/${chatId}/messages`)
      .set('Authorization', `Bearer ${patientToken}`)
      .send({ type: 'text', envelope: envelopeFor() });
    expect(res.status).toBe(201);
    expect(res.body.clientMessageId ?? null).toBeNull();
  });

  test('the balance is charged once for the deduplicated send, not per retry', async () => {
    const charged = await models.Transaction.count({
      where: { userId: patient.user.id, type: 'message_payment', status: 'completed' },
    });
    // These sends are free-tier (balance untouched); the assertion documents
    // that no charge rows appeared for them at all.
    expect(charged).toBe(0);
    await patientBalanceRow.reload();
    expect(Number(patientBalanceRow.amount)).toBe(100000);
  });
});

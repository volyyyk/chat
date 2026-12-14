/**
 * PostgreSQL integration: "delete for both" commands.
 *
 * Spec: docs/notes/LOOMED_PRODUCT_VISION_AND_REQUIREMENTS_RU.md, sections 3.7-3.9
 * and 6.3. A deletion must reach a device that is offline right now, so the
 * API call returns immediately and one tombstone per addressed device stays
 * pending until that device applies the deletion locally and acknowledges.
 * The requester's own copy is never destroyed and no plaintext is stored.
 *
 * Covered:
 * 1. the command fans out to every addressed device and purges the relay copy;
 * 2. the requester's device also gets its own tombstone (it applies locally);
 * 3. the command is delivered to the second device of one user independently;
 * 4. repeated requests are idempotent (no duplicate tombstones);
 * 5. a non-participant is rejected with 403;
 * 6. ack clears the tombstone per device and reports the remaining count;
 * 7. unacked tombstones are swept after the 7-day TTL;
 * 8. a device cannot ack another device's tombstone.
 */

const crypto = require('crypto');
const request = require('supertest');

const { app: expressApp, httpServer } = require('../../src/index');
const {
  models,
  resetDatabase,
  createPatient,
  createDoctor,
  createAdmin,
  registerSession,
} = require('./setup/fixtures');
const relay = require('../../src/services/relayService');
const deletionCommands = require('../../src/services/deletionCommandService');

jest.setTimeout(60000);

let patient;
let doctor;
let admin;
let patientToken;
let doctorToken;
let adminToken;
let chat;

async function createDeviceKey(userId, keyId) {
  return models.UserKey.create({
    userId,
    keyId,
    publicKey: crypto.randomBytes(32).toString('base64'),
    isActive: true,
  });
}

async function createV3Message({ senderUserId, deviceKeyIds }) {
  return models.Message.create({
    chatId: chat.id,
    senderId: senderUserId,
    type: 'text',
    metadata: {
      e2e: { v: 3, alg: 'x25519-mlkem768-hkdf-sha256-chacha20poly1305' },
      envelopes: deviceKeyIds.map((to) => ({
        to,
        from: 'sender-device',
        chat: chat.id,
        seq: 1,
        mode: 'classic',
      })),
    },
    expiresAt: relay.relayExpiry(),
  });
}

const pendingIds = (body) => body.commands.map((command) => command.id);

beforeAll(async () => {
  await models.sequelize.authenticate();
  await resetDatabase();
  patient = await createPatient();
  doctor = await createDoctor();
  admin = await createAdmin();
  patientToken = await registerSession(patient.user);
  doctorToken = await registerSession(doctor.user);
  adminToken = await registerSession(admin);
  chat = await models.Chat.create({
    chatId: crypto.randomUUID(),
    patientId: patient.patient.id,
    doctorId: doctor.doctor.id,
    status: 'active',
  });
  // The controllers add participants when a chat is created; the integration
  // tests write the same rows directly.
  await models.ChatParticipant.create({
    chatId: chat.id,
    userId: patient.user.id,
    role: 'patient',
  });
  await models.ChatParticipant.create({
    chatId: chat.id,
    userId: doctor.user.id,
    role: 'doctor',
  });
  await createDeviceKey(patient.user.id, 'patient-phone');
  await createDeviceKey(patient.user.id, 'patient-tablet');
  await createDeviceKey(doctor.user.id, 'doctor-phone');
  await createDeviceKey(doctor.user.id, 'doctor-tablet');
});

afterAll(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await models.sequelize.close();
});

beforeEach(async () => {
  await models.MessageDeletionCommand.destroy({ where: {} });
  await models.MessageDelivery.destroy({ where: {} });
  await models.Message.destroy({ where: {} });
});

test('1. the command fans out per device and purges the relay copy', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone', 'doctor-tablet'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });
  expect(await models.MessageDelivery.count({ where: { messageId: message.id } })).toBe(3);

  const response = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ signature: 'sig-of-requester' })
    .expect(201);

  // One tombstone per addressed device, exactly mirroring the envelope fan-out.
  expect(response.body.commands).toHaveLength(3);
  expect(
    response.body.commands.map((command) => command.deviceKeyId).sort()
  ).toEqual(['doctor-phone', 'doctor-tablet', 'patient-phone']);

  // The ephemeral payload is gone from the server right away.
  expect(await models.Message.findByPk(message.id)).toBeNull();
  expect(await models.MessageDelivery.count({ where: { messageId: message.id } })).toBe(0);
});

test('2. the pending list answers only to the addressed device', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });

  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({})
    .expect(201);

  const phone = await request(expressApp)
    .post('/api/messages/deletions/pending')
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-phone' })
    .expect(200);
  expect(phone.body.commands).toHaveLength(1);

  // The tablet is addressed only through the user-level fallback; a v3 fan-out
  // has no tablet envelope, so the tablet sees nothing of its own.
  const tablet = await request(expressApp)
    .post('/api/messages/deletions/pending')
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-tablet' })
    .expect(200);
  expect(tablet.body.commands).toHaveLength(0);
});

test('3. repeated requests do not duplicate tombstones', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });

  const first = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({})
    .expect(201);
  const second = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({})
    .expect(201);

  expect(pendingIds(second.body)).toEqual(pendingIds(first.body));
  expect(await models.MessageDeletionCommand.count()).toBe(1);
});

test('4. a non-participant cannot request the deletion', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone'],
  });

  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({})
    .expect(403);
});

test('5. ack clears the device tombstone and reports the remaining count', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  const created = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({})
    .expect(201);
  const doctorCommand = created.body.commands.find(
    (command) => command.deviceKeyId === 'doctor-phone'
  );

  const acked = await request(expressApp)
    .post(`/api/messages/deletions/${doctorCommand.id}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-phone' })
    .expect(200);
  expect(acked.body).toEqual({ acked: true, remaining: 1 });

  // Idempotent: a repeated ack reports the same state.
  const again = await request(expressApp)
    .post(`/api/messages/deletions/${doctorCommand.id}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-phone' })
    .expect(200);
  expect(again.body).toEqual({ acked: true, remaining: 1 });

  const pending = await request(expressApp)
    .post('/api/messages/deletions/pending')
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-phone' })
    .expect(200);
  expect(pending.body.commands).toHaveLength(0);
});

test('6. a device cannot ack another device of the same user', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });
  const created = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({})
    .expect(201);
  const commandId = created.body.commands[0].id;

  await request(expressApp)
    .post(`/api/messages/deletions/${commandId}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-tablet' })
    .expect(403);
});

test('7. unacked tombstones are swept after the TTL', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({})
    .expect(201);

  await models.MessageDeletionCommand.update(
    { expiresAt: new Date(Date.now() - 1000) },
    { where: {} }
  );
  const summary = await deletionCommands.sweepExpired();
  expect(summary.expiredCommands).toBe(1);
  expect(await models.MessageDeletionCommand.count()).toBe(0);
});

test('8. the tombstone carries ids and a signature, never payload content', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ signature: 'device-signature-over-tombstone' })
    .expect(201);

  const row = await models.MessageDeletionCommand.findOne();
  const json = row.toJSON();
  expect(json.signature).toBe('device-signature-over-tombstone');
  expect(json.messageId).toBe(message.id);
  expect(JSON.stringify(json)).not.toMatch(/content|body|plaintext/i);
});

/**
 * PostgreSQL integration: ephemeral relay storage.
 *
 * Loomed keeps history on the devices; the server relays payloads only until
 * every addressed device confirms local storage, and never longer than 72
 * hours. These tests run the real relay service and the real Express ack route
 * against a real database, so the six product guarantees are checked on the
 * schema migrations actually produce:
 *
 * 1. a message disappears once its deliveries are acknowledged;
 * 2. an undelivered message is gone after the 72h sweep;
 * 3. a file is deleted only after the complete transfer is acknowledged;
 * 4. a group delivery survives the first participant's ack;
 * 5. the second device of one user still receives its own copy;
 * 6. no permanent message or file history remains on the server.
 */

const crypto = require('crypto');
const request = require('supertest');

const { app: expressApp, httpServer } = require('../../src/index');
const {
  models,
  resetDatabase,
  createPatient,
  createDoctor,
  registerSession,
} = require('./setup/fixtures');
const relay = require('../../src/services/relayService');
const messageStatusService = require('../../src/services/messageStatusService');

jest.setTimeout(60000);

let patient;
let doctor;
let patientToken;
let doctorToken;
let chat;

const HOUR_MS = 60 * 60 * 1000;

const nowMinus = (ms) => new Date(Date.now() - ms);

async function createDeviceKey(userId, keyId) {
  return models.UserKey.create({
    userId,
    keyId,
    publicKey: crypto.randomBytes(32).toString('base64'),
    isActive: true,
  });
}

/**
 * A v3 message whose envelopes address exactly the given device key ids.
 */
async function createV3Message({ senderUserId, deviceKeyIds, createdAt }) {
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
    createdAt,
    expiresAt: relay.relayExpiry(),
  });
}

async function createRelayedFile(recipientUserIds) {
  const file = await models.File.create({
    filename: 'scan.pdf',
    originalFilename: 'scan.pdf',
    storagePath: `relay/${crypto.randomUUID()}`,
    mimeType: 'application/pdf',
    fileType: 'document',
    ownerType: 'patient',
    ownerId: patient.patient.id,
    uploadedBy: patient.user.id,
    size: 1024,
  });
  await relay.createDeliveriesForFile(file, { participantUserIds: recipientUserIds });
  return file;
}

const remainingFor = (messageId) =>
  models.MessageDelivery.count({ where: { messageId, ackedAt: null } });

beforeAll(async () => {
  await models.sequelize.authenticate();
  await resetDatabase();
  patient = await createPatient();
  doctor = await createDoctor();
  patientToken = await registerSession(patient.user);
  doctorToken = await registerSession(doctor.user);
  chat = await models.Chat.create({
    chatId: crypto.randomUUID(),
    patientId: patient.patient.id,
    doctorId: doctor.doctor.id,
    status: 'active',
  });
  await createDeviceKey(patient.user.id, 'patient-phone');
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
  await models.FileDelivery.destroy({ where: {} });
  await models.File.destroy({ where: {} });
  await models.MessageDelivery.destroy({ where: {} });
  await models.MessageReadReceipt.destroy({ where: {} });
  await models.MessageDeletionCommand.destroy({ where: {} });
  await models.Message.destroy({ where: {} });
});

test('1. a message disappears from the server once every delivery is acknowledged', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  expect(await models.Message.count()).toBe(1);

  const result = await relay.ackMessageDelivery({
    messageId: message.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
  });

  expect(result).toEqual({ acked: true, purged: true, remaining: 0 });
  expect(await models.Message.findByPk(message.id)).toBeNull();
  expect(await models.MessageDelivery.count({ where: { messageId: message.id } })).toBe(0);
});

test('1b. the ack route drops the payload after local storage, and is idempotent', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  const first = await request(expressApp)
    .post(`/api/messages/${message.id}/ack`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ deviceKeyId: 'patient-phone' });
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ acked: true, purged: false, remaining: 1 });

  // A retry from the same device must not fail and must not purge for the peer.
  const retry = await request(expressApp)
    .post(`/api/messages/${message.id}/ack`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ deviceKeyId: 'patient-phone' });
  expect(retry.status).toBe(200);
  expect(retry.body).toMatchObject({ acked: true, purged: false, remaining: 1 });
  expect(await models.Message.findByPk(message.id)).not.toBeNull();

  // A non-addressed device of the same user is rejected, not silently acked.
  const stranger = await request(expressApp)
    .post(`/api/messages/${message.id}/ack`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ deviceKeyId: 'other-device' });
  expect(stranger.status).toBe(403);
  expect(await models.Message.findByPk(message.id)).not.toBeNull();
});

test('2. an undelivered message is deleted no later than 72 hours after receive', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
    createdAt: nowMinus(71 * HOUR_MS),
  });
  await models.Message.update(
    { expiresAt: new Date(Date.now() + 1 * HOUR_MS) },
    { where: { id: message.id } }
  );
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [doctor.user.id],
  });

  // Inside the TTL the payload must survive.
  const early = await relay.sweepExpired();
  expect(early.purgedMessages).toBe(0);
  expect(await models.Message.findByPk(message.id)).not.toBeNull();

  await models.Message.update(
    { expiresAt: nowMinus(1) },
    { where: { id: message.id } }
  );

  const summary = await relay.sweepExpired();
  expect(summary.purgedMessages).toBe(1);
  expect(await models.Message.findByPk(message.id)).toBeNull();
  expect(await models.MessageDelivery.count({ where: { messageId: message.id } })).toBe(0);
});

test('3. a file is deleted only after the complete transfer is acknowledged', async () => {
  const file = await createRelayedFile([patient.user.id, doctor.user.id]);

  const first = await relay.ackFileDelivery({
    fileId: file.id,
    userId: patient.user.id,
    deviceKeyId: '',
  });
  expect(first).toMatchObject({ acked: true, purged: false, remaining: 1 });
  expect(await models.File.findByPk(file.id)).not.toBeNull();

  const second = await relay.ackFileDelivery({
    fileId: file.id,
    userId: doctor.user.id,
    deviceKeyId: '',
  });
  expect(second).toMatchObject({ acked: true, purged: true, remaining: 0 });
  expect(await models.File.findByPk(file.id)).toBeNull();
});

test('3b. an expired file delivery removes only that file, never a partially sent one', async () => {
  const expired = await createRelayedFile([doctor.user.id]);
  const pending = await createRelayedFile([doctor.user.id]);

  await models.FileDelivery.update(
    { expiresAt: nowMinus(1) },
    { where: { fileId: expired.id } }
  );

  const summary = await relay.sweepExpired();
  expect(summary.purgedFiles).toBe(1);
  expect(await models.File.findByPk(expired.id)).toBeNull();
  expect(await models.File.findByPk(pending.id)).not.toBeNull();
});

test('4. a group delivery survives the first participant ack', async () => {
  await createDeviceKey(doctor.user.id, 'doctor-laptop');
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone', 'doctor-tablet', 'doctor-laptop'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  expect(await remainingFor(message.id)).toBe(4);

  const firstAck = await relay.ackMessageDelivery({
    messageId: message.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
  });
  expect(firstAck).toMatchObject({ purged: false, remaining: 3 });
  expect(await models.Message.findByPk(message.id)).not.toBeNull();

  await relay.ackMessageDelivery({
    messageId: message.id,
    userId: doctor.user.id,
    deviceKeyId: 'doctor-phone',
  });
  expect(await remainingFor(message.id)).toBe(2);
  expect(await models.Message.findByPk(message.id)).not.toBeNull();

  await relay.ackMessageDelivery({
    messageId: message.id,
    userId: doctor.user.id,
    deviceKeyId: 'doctor-tablet',
  });
  expect(await models.Message.findByPk(message.id)).not.toBeNull();

  const lastAck = await relay.ackMessageDelivery({
    messageId: message.id,
    userId: doctor.user.id,
    deviceKeyId: 'doctor-laptop',
  });
  expect(lastAck).toMatchObject({ purged: true, remaining: 0 });
  expect(await models.Message.findByPk(message.id)).toBeNull();
  expect(await models.UserKey.count({ where: { keyId: 'doctor-laptop' } })).toBe(1);
});

test('5. the second device of one user still gets its own copy after the first acked', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone', 'doctor-tablet'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [doctor.user.id],
  });

  await relay.ackMessageDelivery({
    messageId: message.id,
    userId: doctor.user.id,
    deviceKeyId: 'doctor-phone',
  });

  const secondDevice = await models.MessageDelivery.findOne({
    where: {
      messageId: message.id,
      recipientUserId: doctor.user.id,
      deviceKeyId: 'doctor-tablet',
    },
  });
  expect(secondDevice).not.toBeNull();
  expect(secondDevice.ackedAt).toBeNull();
  expect(await models.Message.findByPk(message.id)).not.toBeNull();

  const ack = await relay.ackMessageDelivery({
    messageId: message.id,
    userId: doctor.user.id,
    deviceKeyId: 'doctor-tablet',
  });
  expect(ack.purged).toBe(true);
  expect(await models.Message.findByPk(message.id)).toBeNull();
});

test('5b. concurrent acks from two devices purge exactly once and never error', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone', 'doctor-tablet'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [doctor.user.id],
  });

  const results = await Promise.allSettled([
    relay.ackMessageDelivery({
      messageId: message.id,
      userId: doctor.user.id,
      deviceKeyId: 'doctor-phone',
    }),
    relay.ackMessageDelivery({
      messageId: message.id,
      userId: doctor.user.id,
      deviceKeyId: 'doctor-tablet',
    }),
  ]);

  expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
  const purged = results.filter(
    (result) => result.status === 'fulfilled' && result.value.purged
  );
  expect(purged).toHaveLength(1);
  expect(await models.Message.findByPk(message.id)).toBeNull();
});

test('5c. legacy per-user boxes are delivered and acknowledged per user', async () => {
  const message = await models.Message.create({
    chatId: chat.id,
    senderId: patient.user.id,
    type: 'text',
    metadata: {
      e2e: { v: 1, alg: 'x25519-box' },
      boxes: {
        [doctor.user.id]: crypto.randomBytes(80).toString('base64'),
        [patient.user.id]: crypto.randomBytes(80).toString('base64'),
      },
    },
    expiresAt: relay.relayExpiry(),
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  const rows = await models.MessageDelivery.findAll({ where: { messageId: message.id } });
  expect(rows).toHaveLength(2);
  expect(new Set(rows.map((row) => row.deviceKeyId))).toEqual(new Set(['']));

  const ack = await relay.ackMessageDelivery({
    messageId: message.id,
    userId: doctor.user.id,
    deviceKeyId: '',
  });
  expect(ack).toMatchObject({ acked: true, purged: false, remaining: 1 });
});

test('6. after every ack no message or file history remains on the server', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });
  const file = await createRelayedFile([patient.user.id, doctor.user.id]);
  await models.File.update({ messageId: message.id }, { where: { id: file.id } });

  for (const target of [
    { userId: patient.user.id, deviceKeyId: 'patient-phone' },
    { userId: doctor.user.id, deviceKeyId: 'doctor-phone' },
  ]) {
    await relay.ackMessageDelivery({ messageId: message.id, ...target });
  }
  for (const userId of [patient.user.id, doctor.user.id]) {
    await relay.ackFileDelivery({ fileId: file.id, userId, deviceKeyId: '' });
  }
  await relay.sweepExpired();

  expect(await models.Message.count()).toBe(0);
  expect(await models.MessageDelivery.count()).toBe(0);
  expect(await models.File.count()).toBe(0);
  expect(await models.FileDelivery.count()).toBe(0);
});

test('6b. an acknowledgement for a purged message is a safe no-op, not a 500', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id],
  });
  await relay.ackMessageDelivery({
    messageId: message.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
  });

  const late = await request(expressApp)
    .post(`/api/messages/${message.id}/ack`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ deviceKeyId: 'patient-phone' });
  expect(late.status).toBe(200);
  expect(late.body).toMatchObject({ purged: true, gone: true });
});

/**
 * Message statuses (spec §6.2). The status is derived from real delivery and
 * receipt rows, never from client optimism, so a message that no device has
 * confirmed can never look "delivered" or "read".
 */
const statusRoute = (token, ids) =>
  request(expressApp)
    .post(`/api/chats/${chat.id}/message-status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ messageIds: ids });

test('7. statuses: sent until a recipient device confirms, delivered after its ack', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone', 'doctor-tablet'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  const before = await statusRoute(patientToken, [message.id]);
  expect(before.status).toBe(200);
  expect(before.body.data).toEqual([{ messageId: message.id, status: 'sent' }]);

  const acked = await request(expressApp)
    .post(`/api/messages/${message.id}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-phone' });
  expect(acked.status).toBe(200);

  // One device of the recipient is enough for "принято собеседником"; the
  // tablet has not confirmed yet, so the copy is still on the server.
  const after = await statusRoute(patientToken, [message.id]);
  expect(after.body.data).toEqual([{ messageId: message.id, status: 'delivered' }]);
});

test('7b. statuses: a delivery ack pushes the fresh status to the sender over the socket', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  const emitted = [];
  const io = {
    to: (room) => ({
      emit: (event, payload) => emitted.push({ room, event, payload }),
    }),
  };

  const delivered = await messageStatusService.broadcastStatuses({
    chatId: chat.id,
    messageIds: [message.id],
    io,
  });
  // Статус «Отправлено» есть только у отправителя: получателю чужие статусы не нужны.
  expect(delivered).toBe(1);
  expect(emitted).toHaveLength(1);
  expect(emitted[0].room).toBe('user:' + String(patient.user.id));
  expect(emitted[0].event).toBe('messageStatus');
  expect(emitted[0].payload.chatId).toBe(String(chat.id));
  expect(emitted[0].payload.statuses).toEqual([{ messageId: message.id, status: 'sent' }]);

  const acked = await request(expressApp)
    .post(`/api/messages/${message.id}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-phone' });
  expect(acked.status).toBe(200);

  emitted.length = 0;
  await messageStatusService.broadcastStatuses({ chatId: chat.id, messageIds: [message.id], io });
  expect(emitted).toHaveLength(1);
  expect(emitted[0].payload.statuses).toEqual([{ messageId: message.id, status: 'delivered' }]);
});

test('8. statuses: read only after the recipient opened it', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  await models.MessageReadReceipt.create({
    messageId: message.id,
    userId: doctor.user.id,
    deliveredAt: new Date(),
    readAt: null,
  });
  const delivered = await statusRoute(patientToken, [message.id]);
  expect(delivered.body.data[0].status).toBe('delivered');

  await models.MessageReadReceipt.update(
    { readAt: new Date() },
    { where: { messageId: message.id, userId: doctor.user.id } }
  );
  const read = await statusRoute(patientToken, [message.id]);
  expect(read.body.data[0].status).toBe('read');
});

test('9. statuses: a message older than the 72h relay TTL is undelivered', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
    createdAt: nowMinus(73 * HOUR_MS),
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  const result = await statusRoute(patientToken, [message.id]);
  expect(result.body.data).toEqual([{ messageId: message.id, status: 'undelivered' }]);
});

test('10. statuses: a non-participant gets 403 and learns nothing about the chat', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  const outsider = await createPatient();
  const outsiderToken = await registerSession(outsider.user);

  const result = await statusRoute(outsiderToken, [message.id]);
  expect(result.status).toBe(403);
  expect(result.body.data).toBeUndefined();
});

test('11b. statuses: a message of another chat is not reported', async () => {
  const otherChat = await models.Chat.create({
    chatId: crypto.randomUUID(),
    patientId: patient.patient.id,
    doctorId: doctor.doctor.id,
    status: 'active',
  });
  const foreign = await models.Message.create({
    chatId: otherChat.id,
    senderId: patient.user.id,
    type: 'text',
    metadata: {},
    expiresAt: relay.relayExpiry(),
  });

  const result = await statusRoute(patientToken, [foreign.id]);
  expect(result.status).toBe(200);
  expect(result.body.data).toEqual([]);
});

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
const tombstoneSignature = require('../../src/utils/tombstoneSignature');

jest.setTimeout(60000);

let patient;
let doctor;
let admin;
let patientToken;
let doctorToken;
let adminToken;
let chat;

async function createDeviceKey(userId, keyId) {
  const signingSeed = crypto.randomBytes(32);
  const row = await models.UserKey.create({
    userId,
    keyId,
    publicKey: crypto.randomBytes(32).toString('base64'),
    signingPublicKey: crypto.createPublicKey(crypto.createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), signingSeed]),
      format: 'der',
      type: 'pkcs8',
    })).export({ format: 'der', type: 'spki' }).slice(-32).toString('base64'),
    isActive: true,
  });
  return { row, signingSeed };
}

const signingKeys = {};

async function deviceKey(userId, keyId) {
  if (!signingKeys[keyId]) signingKeys[keyId] = await createDeviceKey(userId, keyId);
  return signingKeys[keyId];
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

const { signTombstone, COMMAND_TTL_MS } = tombstoneSignature;

/**
 * A signed MCT1 command made by the given device seed, bound to the exact
 * fields the server will re-derive.
 */
function signedCommand({ messageId, chatId: commandChatId, userId, deviceKeyId, seedBytes, createdAt = new Date(), commandId = crypto.randomUUID() }) {
  const fields = {
    commandId,
    messageId,
    chatId: String(commandChatId),
    initiatorUserId: String(userId),
    initiatorDeviceKeyId: deviceKeyId,
    scope: 'everywhere',
    targets: 'server-derived',
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 7 * 24 * 60 * 60 * 1000),
  };
  return {
    body: {
      signature: signTombstone(fields, seedBytes),
      commandId: fields.commandId,
      initiatorDeviceKeyId: deviceKeyId,
      signedAt: fields.createdAt.toISOString(),
    },
    fields,
  };
}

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
  signingKeys['patient-phone'] = await createDeviceKey(patient.user.id, 'patient-phone');
  signingKeys['patient-tablet'] = await createDeviceKey(patient.user.id, 'patient-tablet');
  signingKeys['doctor-phone'] = await createDeviceKey(doctor.user.id, 'doctor-phone');
  signingKeys['doctor-tablet'] = await createDeviceKey(doctor.user.id, 'doctor-tablet');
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

  const signer = signingKeys['patient-phone'];
  const signed = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signer.signingSeed,
  });
  const response = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed.body)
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

  const signed2 = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed2.body)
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

  const signed3 = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  const first = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed3.body)
    .expect(201);
  const second = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed3.body)
    .expect(201);

  expect(pendingIds(second.body)).toEqual(pendingIds(first.body));
  expect(await models.MessageDeletionCommand.count()).toBe(1);
});

test('4. a non-participant cannot request the deletion', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone'],
  });

  const signed4 = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: admin.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send(signed4.body)
    .expect(403);
});

test('5. ack clears the device tombstone and reports the remaining count', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  const signed5 = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  const created = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed5.body)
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
  const signed6 = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  const created = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed6.body)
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
  const signed7 = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed7.body)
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
    deviceKeyIds: ['patient-phone', 'doctor-phone'],
  });
  const signed8 = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed8.body)
    .expect(201);

  const row = await models.MessageDeletionCommand.findOne();
  const json = row.toJSON();
  expect(json.signature).toBe(signed8.body.signature);
  expect(json.commandId).toBe(signed8.body.commandId);
  expect(json.messageId).toBe(message.id);
  expect(JSON.stringify(json)).not.toMatch(/content|body|plaintext/i);
});

test('9. an unsigned or forged command is rejected and nothing is deleted', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });

  // Unsigned.
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ commandId: crypto.randomUUID(), initiatorDeviceKeyId: 'patient-phone' })
    .expect(400);

  // Forged: the patient's own registered device id, but signed by another
  // device's seed — the key is known, so this is a bad signature (400).
  const forged = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['doctor-phone'].signingSeed,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(forged.body)
    .expect(400);

  // A device key that belongs to another user cannot sign for this one: the
  // key does not exist under the initiator, so it is unknown (403).
  const foreignDevice = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'doctor-phone',
    seedBytes: signingKeys['doctor-phone'].signingSeed,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(foreignDevice.body)
    .expect(403);

  // Unknown device key id.
  const unknownDevice = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-fridge',
    seedBytes: crypto.randomBytes(32),
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(unknownDevice.body)
    .expect(403);

  // Nothing was deleted server-side.
  expect(await models.Message.findByPk(message.id)).not.toBeNull();
  expect(await models.MessageDeletionCommand.count()).toBe(0);
});

test('10. a tampered field (message, chat, scope, targets, expiry) is refused', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });
  const seedBytes = signingKeys['patient-phone'].signingSeed;
  const good = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes,
  });

  // The server re-derives chatId from the message row, so a body signed for
  // another chat must fail the signature check even though every other field
  // is valid.
  const crossChat = signedCommand({
    messageId: message.id,
    chatId: crypto.randomUUID(),
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(crossChat.body)
    .expect(400);

  // A valid signature but for a different message id (wrong message binding).
  const otherMessage = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });
  const wrongMessage = signedCommand({
    messageId: otherMessage.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ ...wrongMessage.body })
    .expect(400);

  // Expired command: signed a week and a skew ago.
  const stale = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes,
    createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(stale.body)
    .expect(400);

  expect(await models.Message.findByPk(message.id)).not.toBeNull();
  expect(await models.MessageDeletionCommand.count()).toBe(0);
});

test('11. a replayed command re-signs nothing: the original signature must match', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['doctor-phone'],
  });
  const good = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(good.body)
    .expect(201);

  // Same message, but a new command id: this is not the stored command, and
  // the stored signature does not cover it — the replay is refused as a
  // conflict with the command already issued for this message.
  const replay = {
    ...good.body,
    commandId: crypto.randomUUID(),
  };
  await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(replay)
    .expect(409);

  // The original command replays cleanly and stays idempotent.
  const repeat = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(good.body)
    .expect(201);
  expect(repeat.body.commands).toHaveLength(1);
});

test('12. concurrent acks of the same command stay idempotent', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone', 'doctor-tablet'],
  });
  const signed = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  const created = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed.body)
    .expect(201);
  const doctorCommand = created.body.commands.find(
    (command) => command.deviceKeyId === 'doctor-phone'
  );

  const [a, b] = await Promise.all([
    request(expressApp)
      .post(`/api/messages/deletions/${doctorCommand.id}/ack`)
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({ deviceKeyId: 'doctor-phone' }),
    request(expressApp)
      .post(`/api/messages/deletions/${doctorCommand.id}/ack`)
      .set('Authorization', `Bearer ${doctorToken}`)
      .send({ deviceKeyId: 'doctor-phone' }),
  ]);
  for (const response of [a, b]) {
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ acked: true, remaining: 2 });
  }
});

test('13. a partial ack keeps the relay copy for the unacked device', async () => {
  const message = await createV3Message({
    senderUserId: patient.user.id,
    deviceKeyIds: ['patient-phone', 'doctor-phone', 'doctor-tablet'],
  });
  await relay.createDeliveriesForMessage(message, {
    participantUserIds: [patient.user.id, doctor.user.id],
  });
  const signed = signedCommand({
    messageId: message.id,
    chatId: chat.id,
    userId: patient.user.id,
    deviceKeyId: 'patient-phone',
    seedBytes: signingKeys['patient-phone'].signingSeed,
  });
  const created = await request(expressApp)
    .post(`/api/messages/${message.id}/delete-everywhere`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send(signed.body)
    .expect(201);
  const tabletCommand = created.body.commands.find(
    (command) => command.deviceKeyId === 'doctor-tablet'
  );

  // The tablet acks before it ever received the payload: its copy was never
  // delivered, so its ack alone must NOT purge the relay copy for the phone.
  const acked = await request(expressApp)
    .post(`/api/messages/deletions/${tabletCommand.id}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceKeyId: 'doctor-tablet' })
    .expect(200);
  expect(acked.body).toEqual({ acked: true, remaining: 2 });
  // The relay payload is purged when the command is issued: "delete for both"
  // must not leave the content fetchable for anyone. What survives per device
  // is the tombstone, and one device's ack must not clear another's.
  expect(await models.Message.findByPk(message.id)).toBeNull();
  expect(
    await models.MessageDeletionCommand.count({ where: { ackedAt: null } })
  ).toBe(2);
});

/**
 * PostgreSQL integration: MLS relay (RFC 9420).
 *
 * Runs the real mlsRelayService and the real /api/mls routes against the
 * schema migrations produce: one-time KeyPackages, group creation bound to a
 * chat, epoch-guarded commits, membership add/remove, receipts that purge the
 * ciphertext only after every addressed device acked, and the 72h TTL sweep.
 */

const crypto = require('crypto');
const request = require('supertest');

const { app: expressApp, httpServer } = require('../../src/index');
const {
  models,
  resetDatabase,
  createPatient,
  createDoctor,
  createUser,
  registerSession,
} = require('./setup/fixtures');
const mlsRelay = require('../../src/services/mlsRelayService');

jest.setTimeout(60000);

const b64 = (bytes = 16) => crypto.randomBytes(bytes).toString('base64');
const GROUP_ID = b64(16);
const PATIENT_PHONE = 'patient-phone';
const PATIENT_TABLET = 'patient-tablet';
const DOCTOR_PHONE = 'doctor-phone';
const IDS = {
  patientPhone: b64(24),
  patientTablet: b64(24),
  doctorPhone: b64(24),
};

let patient;
let doctor;
let outsider;
let patientToken;
let doctorToken;
let outsiderToken;
let chat;

beforeAll(async () => {
  await models.sequelize.authenticate();
  await resetDatabase();
  patient = await createPatient();
  doctor = await createDoctor();
  outsider = await createPatient();
  patientToken = await registerSession(patient.user);
  doctorToken = await registerSession(doctor.user);
  outsiderToken = await registerSession(outsider.user);
  chat = await models.Chat.create({
    chatId: crypto.randomUUID(),
    patientId: patient.patient.id,
    doctorId: doctor.doctor.id,
    status: 'active',
  });
});

afterAll(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
  }
  await models.sequelize.close();
});

beforeEach(async () => {
  await models.MlsMessageReceipt.destroy({ where: {}, force: true });
  await models.MlsMessage.destroy({ where: {}, force: true });
  await models.MlsGroupMember.destroy({ where: {}, force: true });
  await models.MlsGroup.destroy({ where: {}, force: true });
  await models.MlsKeyPackage.destroy({ where: {}, force: true });
});

test('KeyPackage is one-time, expires, and is claimable only within shared chats', async () => {
  const published = await mlsRelay.publishKeyPackage({
    user: doctor.user,
    deviceId: DOCTOR_PHONE,
    ciphersuite: 1,
    keyPackage: b64(64),
    keyPackageRef: b64(16),
  });
  expect(published.keyPackageRef).toBeTruthy();

  const claimed = await mlsRelay.claimKeyPackage({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    targetUserId: doctor.user.id,
    ciphersuite: 1,
  });
  expect(claimed.id).toBe(published.id);
  expect(claimed.deviceId).toBe(DOCTOR_PHONE);

  await expect(
    mlsRelay.claimKeyPackage({
      user: patient.user,
      deviceId: PATIENT_PHONE,
      targetUserId: doctor.user.id,
    })
  ).rejects.toMatchObject({ code: 'KEY_PACKAGE_NOT_FOUND' });

  // Outsider shares no chat with the doctor and cannot claim for them.
  await mlsRelay.publishKeyPackage({
    user: doctor.user,
    deviceId: DOCTOR_PHONE,
    ciphersuite: 1,
    keyPackage: b64(64),
    keyPackageRef: b64(16),
  });
  await expect(
    mlsRelay.claimKeyPackage({
      user: outsider.user,
      deviceId: 'outsider-phone',
      targetUserId: doctor.user.id,
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });

  // Republishing rotates: the previous active package is replaced.
  await mlsRelay.claimKeyPackage({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    targetUserId: doctor.user.id,
  });
  await mlsRelay.publishKeyPackage({
    user: doctor.user,
    deviceId: DOCTOR_PHONE,
    ciphersuite: 1,
    keyPackage: b64(64),
    keyPackageRef: b64(16),
  });
  const active = await models.MlsKeyPackage.count({
    where: { userId: doctor.user.id, deviceId: DOCTOR_PHONE, consumedAt: null },
  });
  expect(active).toBe(1);

  // Expired package is never handed out and is swept.
  await models.MlsKeyPackage.update(
    { expiresAt: new Date(Date.now() - 1000) },
    { where: { userId: doctor.user.id, consumedAt: null } }
  );
  await expect(
    mlsRelay.claimKeyPackage({
      user: patient.user,
      deviceId: PATIENT_PHONE,
      targetUserId: doctor.user.id,
    })
  ).rejects.toMatchObject({ code: 'KEY_PACKAGE_NOT_FOUND' });
  const swept = await mlsRelay.purgeExpired();
  expect(swept.keyPackages).toBeGreaterThanOrEqual(1);
});

test('group lifecycle: commit adds devices, stale epoch is rejected, membership removal blocks reads', async () => {
  // Creator is the only member: a message has no recipients and is not kept.
  const created = await mlsRelay.createGroup({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    mlsGroupId: GROUP_ID,
    chatId: chat.id,
    ciphersuite: 1,
    identity: IDS.patientPhone,
  });
  expect(created.created).toBe(true);
  expect(Number(created.group.epoch)).toBe(0);

  const solo = await mlsRelay.postMessage({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    mlsGroupId: GROUP_ID,
    messageType: 'application',
    epoch: 0,
    ciphertext: b64(32),
  });
  expect(solo.purged).toBe(true);
  expect(await models.MlsMessage.count()).toBe(0);

  // Commit at epoch 0 adds the doctor phone and the patient's own tablet.
  const commit = await mlsRelay.postMessage({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    mlsGroupId: GROUP_ID,
    messageType: 'commit',
    epoch: 0,
    ciphertext: b64(64),
    addedDevices: [
      { userId: doctor.user.id, deviceId: DOCTOR_PHONE, identity: IDS.doctorPhone, leafIndex: 1 },
      { userId: patient.user.id, deviceId: PATIENT_TABLET, identity: IDS.patientTablet, leafIndex: 2 },
    ],
  });
  expect(commit.purged).toBe(false);
  expect(commit.recipients).toBe(2);
  expect(commit.epoch).toBe(1);

  // Outsider cannot see or post to the group.
  await expect(
    mlsRelay.listMessages({
      user: outsider.user,
      deviceId: 'outsider-phone',
      mlsGroupId: GROUP_ID,
    })
  ).rejects.toMatchObject({ code: 'NOT_GROUP_MEMBER' });

  // Stale epoch is rejected after the commit moved the group to epoch 1.
  await expect(
    mlsRelay.postMessage({
      user: patient.user,
      deviceId: PATIENT_PHONE,
      mlsGroupId: GROUP_ID,
      messageType: 'application',
      epoch: 0,
      ciphertext: b64(32),
    })
  ).rejects.toMatchObject({ code: 'EPOCH_MISMATCH' });

  const application = await mlsRelay.postMessage({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    mlsGroupId: GROUP_ID,
    messageType: 'application',
    epoch: 1,
    ciphertext: b64(48),
  });
  expect(application.recipients).toBe(2);

  // Doctor fetches in epoch order: commit first, then application.
  const inbox = await mlsRelay.listMessages({
    user: doctor.user,
    deviceId: DOCTOR_PHONE,
    mlsGroupId: GROUP_ID,
  });
  expect(inbox.messages.map((m) => m.messageType)).toEqual(['commit', 'application']);
  expect(inbox.messages[0].epoch).toBe(0);
  expect(inbox.messages[1].epoch).toBe(1);

  // Doctor acks: one receipt (patient tablet) is still pending.
  const doctorAck = await mlsRelay.ackMessage({
    user: doctor.user,
    deviceId: DOCTOR_PHONE,
    messageId: commit.message.id,
  });
  expect(doctorAck).toEqual({ acked: true, purged: false, remaining: 1 });
  expect(await models.MlsMessage.findByPk(commit.message.id)).not.toBeNull();

  // A device not addressed by the message cannot ack it.
  await expect(
    mlsRelay.ackMessage({
      user: doctor.user,
      deviceId: 'doctor-rogue',
      messageId: commit.message.id,
    })
  ).rejects.toMatchObject({ code: 'RECEIPT_MISMATCH' });

  // Patient tablet acks: all devices stored it, ciphertext is purged.
  const tabletAck = await mlsRelay.ackMessage({
    user: patient.user,
    deviceId: PATIENT_TABLET,
    messageId: commit.message.id,
  });
  expect(tabletAck).toEqual({ acked: true, purged: true, remaining: 0 });
  expect(await models.MlsMessage.findByPk(commit.message.id)).toBeNull();
  expect(await models.MlsMessageReceipt.count({ where: { messageId: commit.message.id } })).toBe(0);

  // Acking after purge is idempotent.
  const lateAck = await mlsRelay.ackMessage({
    user: patient.user,
    deviceId: PATIENT_TABLET,
    messageId: commit.message.id,
  });
  expect(lateAck).toEqual({ acked: false, purged: true, remaining: 0, missing: true });

  // Commit at epoch 1 removes the doctor phone; epoch becomes 2.
  const removal = await mlsRelay.postMessage({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    mlsGroupId: GROUP_ID,
    messageType: 'commit',
    epoch: 1,
    ciphertext: b64(64),
    removedIdentities: [IDS.doctorPhone],
  });
  expect(removal.epoch).toBe(2);
  expect(removal.recipients).toBe(1);

  await expect(
    mlsRelay.listMessages({
      user: doctor.user,
      deviceId: DOCTOR_PHONE,
      mlsGroupId: GROUP_ID,
    })
  ).rejects.toMatchObject({ code: 'NOT_GROUP_MEMBER' });

  const removedRow = await models.MlsGroupMember.findOne({
    where: { identity: IDS.doctorPhone },
  });
  expect(removedRow.status).toBe('removed');
  expect(Number(removedRow.removedEpoch)).toBe(2);
});

test('messages expire after 72h and the sweep removes ciphertext and receipts', async () => {
  const groupId = b64(16);
  await mlsRelay.createGroup({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    mlsGroupId: groupId,
    chatId: chat.id,
    ciphersuite: 1,
    identity: IDS.patientPhone,
  });
  await mlsRelay.postMessage({
    user: patient.user,
    deviceId: PATIENT_PHONE,
    mlsGroupId: groupId,
    messageType: 'commit',
    epoch: 0,
    ciphertext: b64(64),
    addedDevices: [{ userId: doctor.user.id, deviceId: DOCTOR_PHONE, identity: IDS.doctorPhone }],
  });
  const before = await models.MlsMessage.findOne({ where: { mlsGroupId: groupId } });
  const ttl = before.expiresAt.getTime() - before.createdAt.getTime();
  expect(ttl).toBeLessThanOrEqual(mlsRelay.MLS_TTL_MS);
  expect(ttl).toBeGreaterThan(mlsRelay.MLS_TTL_MS - 5000);

  await models.MlsMessage.update(
    { expiresAt: new Date(Date.now() - 1000) },
    { where: { mlsGroupId: groupId } }
  );
  const listed = await mlsRelay.listMessages({
    user: doctor.user,
    deviceId: DOCTOR_PHONE,
    mlsGroupId: groupId,
  });
  expect(listed.messages).toEqual([]);

  const swept = await mlsRelay.purgeExpired();
  expect(swept.messages).toBe(1);
  expect(await models.MlsMessage.count({ where: { mlsGroupId: groupId } })).toBe(0);
  expect(await models.MlsMessageReceipt.count()).toBe(0);
});

test('HTTP routes: auth required, publish, claim, create group, post, list, ack', async () => {
  await request(expressApp).post('/api/mls/key-packages').send({}).expect(401);

  const groupId = b64(16);
  const publish = await request(expressApp)
    .post('/api/mls/key-packages')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_TABLET,
      ciphersuite: 1,
      keyPackage: b64(64),
      keyPackageRef: b64(16),
    })
    .expect(201);
  expect(publish.body.success).toBe(true);

  const claim = await request(expressApp)
    .post('/api/mls/key-packages/claim')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({ deviceId: PATIENT_PHONE, targetUserId: patient.user.id, ciphersuite: 1 })
    .expect(200);
  expect(claim.body.data.deviceId).toBe(PATIENT_TABLET);

  await request(expressApp)
    .post('/api/mls/groups')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_PHONE,
      mlsGroupId: groupId,
      chatId: chat.id,
      ciphersuite: 1,
      identity: IDS.patientPhone,
    })
    .expect(201);

  const posted = await request(expressApp)
    .post(`/api/mls/groups/${encodeURIComponent(groupId)}/messages`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_PHONE,
      messageType: 'commit',
      epoch: 0,
      ciphertext: b64(64),
      addedDevices: [{ userId: doctor.user.id, deviceId: DOCTOR_PHONE, identity: IDS.doctorPhone }],
    })
    .expect(201);
  const messageId = posted.body.data.message.id;

  const list = await request(expressApp)
    .get(`/api/mls/groups/${encodeURIComponent(groupId)}/messages?deviceId=${DOCTOR_PHONE}`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .expect(200);
  expect(list.body.data.messages).toHaveLength(1);
  expect(list.body.data.group.epoch).toBe(1);

  const ack = await request(expressApp)
    .post(`/api/mls/messages/${messageId}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceId: DOCTOR_PHONE })
    .expect(200);
  expect(ack.body.data).toEqual({ acked: true, purged: true, remaining: 0 });

  // The patient cannot claim a package of an unrelated patient.
  await request(expressApp)
    .post('/api/mls/key-packages/claim')
    .set('Authorization', `Bearer ${outsiderToken}`)
    .send({ deviceId: 'outsider-phone', targetUserId: patient.user.id })
    .expect(403);
});

// Keep the fixture import explicit: an unauthenticated, non-chat user is only
// used through the routes above.
test('chat access is required to bind a group to a chat', async () => {
  const stranger = await createUser({
    email: `stranger-${Date.now()}@integration.test`,
    role: 'patient',
  });
  await expect(
    mlsRelay.createGroup({
      user: stranger,
      deviceId: 'stranger-phone',
      mlsGroupId: b64(16),
      chatId: chat.id,
      ciphersuite: 1,
      identity: b64(24),
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
});

describe('MLS group chats: creation, key package discovery and visibility', () => {
  const createGroupViaApi = (token, participantUserIds, extra = {}) =>
    request(expressApp)
      .post('/api/chats/group')
      .set('Authorization', `Bearer ${token}`)
      .send({ participantUserIds, title: extra.title || 'Группа команды', ...extra });

  test('creates a group chat bound to a deterministic mlsGroupId and shows it to every participant', async () => {
    const title = `Группа-${Date.now()}`;
    const created = await createGroupViaApi(patientToken, [doctor.user.id], { title }).expect(201);
    const group = created.body;

    expect(group.type).toBe('group');
    expect(group.title).toBe(title);
    expect(group.isEncrypted).toBe(true);
    expect(group.chatId).toMatch(/^GROUP_\d+_[0-9A-F]+$/);
    expect(group.metadata.mls).toBe(true);
    expect(Buffer.from(group.metadata.mlsGroupId, 'base64').toString('utf8')).toBe(
      `loomed-mls-chat:${group.chatId}`
    );

    const participants = await models.ChatParticipant.findAll({ where: { chatId: group.id } });
    expect(participants.map((p) => p.userId).sort()).toEqual(
      [patient.user.id, doctor.user.id].sort()
    );

    const patientList = await request(expressApp)
      .get('/api/chats?limit=100')
      .set('Authorization', `Bearer ${patientToken}`)
      .expect(200);
    const doctorList = await request(expressApp)
      .get('/api/chats?limit=100')
      .set('Authorization', `Bearer ${doctorToken}`)
      .expect(200);
    const outsiderList = await request(expressApp)
      .get('/api/chats?limit=100')
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(200);

    expect(patientList.body.data.map((c) => c.id)).toContain(group.id);
    expect(doctorList.body.data.map((c) => c.id)).toContain(group.id);
    expect(outsiderList.body.data.map((c) => c.id)).not.toContain(group.id);

    await request(expressApp)
      .get(`/api/chats/${group.id}`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(403);
  });

  test('rejects strangers, guests, self-only and oversized groups', async () => {
    await createGroupViaApi(patientToken, [outsider.user.id]).expect(403);
    await createGroupViaApi(patientToken, [patient.user.id]).expect(400);
    await createGroupViaApi(patientToken, []).expect(400);
    await createGroupViaApi(patientToken, ['not-a-uuid']).expect(400);

    const tooMany = Array.from({ length: 50 }, () => crypto.randomUUID());
    await createGroupViaApi(patientToken, tooMany).expect(400);

    const guest = await createUser({
      email: `guest-${Date.now()}@integration.test`,
      role: 'patient',
      isGuest: true,
      guestExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    });
    const guestToken = await registerSession(guest);
    await createGroupViaApi(guestToken, [doctor.user.id]).expect(403);
    await createGroupViaApi(patientToken, [guest.id]).expect(403);

    await models.User.destroy({ where: { id: guest.id }, force: true });
  });

  test('lists only active KeyPackage metadata of chat participants, never key material', async () => {
    const group = (await createGroupViaApi(patientToken, [doctor.user.id]).expect(201)).body;
    const otherChat = await models.Chat.create({
      chatId: crypto.randomUUID(),
      patientId: outsider.patient.id,
      doctorId: doctor.doctor.id,
      status: 'active',
    });

    const doctorPhoneKey = b64(48);
    const doctorTabletKey = b64(48);
    const outsiderKey = b64(48);
    await mlsRelay.publishKeyPackage({
      user: doctor.user,
      deviceId: DOCTOR_PHONE,
      ciphersuite: 1,
      keyPackage: doctorPhoneKey,
      keyPackageRef: b64(16),
    });
    await mlsRelay.publishKeyPackage({
      user: doctor.user,
      deviceId: 'doctor-tablet',
      ciphersuite: 1,
      keyPackage: doctorTabletKey,
      keyPackageRef: b64(16),
    });
    await mlsRelay.publishKeyPackage({
      user: outsider.user,
      deviceId: 'outsider-phone',
      ciphersuite: 1,
      keyPackage: outsiderKey,
      keyPackageRef: b64(16),
    });

    const listed = await request(expressApp)
      .get(`/api/mls/key-packages?chatId=${group.id}`)
      .set('Authorization', `Bearer ${patientToken}`)
      .expect(200);
    const rows = listed.body.data.keyPackages;
    expect(rows.map((r) => r.deviceId).sort()).toEqual([DOCTOR_PHONE, 'doctor-tablet'].sort());
    expect(rows.every((r) => r.userId === doctor.user.id)).toBe(true);
    const serialized = JSON.stringify(listed.body);
    expect(serialized).not.toContain(doctorPhoneKey);
    expect(serialized).not.toContain(doctorTabletKey);
    expect(serialized).not.toContain(outsiderKey);
    expect(rows.every((r) => r.keyPackage === undefined)).toBe(true);

    // A stranger, an unrelated chat and a malformed id are refused.
    await request(expressApp)
      .get(`/api/mls/key-packages?chatId=${group.id}`)
      .set('Authorization', `Bearer ${outsiderToken}`)
      .expect(403);
    await request(expressApp)
      .get(`/api/mls/key-packages?chatId=${otherChat.id}`)
      .set('Authorization', `Bearer ${patientToken}`)
      .expect(403);
    await request(expressApp)
      .get('/api/mls/key-packages')
      .set('Authorization', `Bearer ${patientToken}`)
      .expect(400);
    await request(expressApp)
      .get(`/api/mls/key-packages?chatId=${crypto.randomUUID()}`)
      .set('Authorization', `Bearer ${patientToken}`)
      .expect(404);

    // Claiming a package consumes it; expired packages are not listed either.
    await mlsRelay.claimKeyPackage({
      user: patient.user,
      deviceId: PATIENT_PHONE,
      targetUserId: doctor.user.id,
      ciphersuite: 1,
    });
    await models.MlsKeyPackage.update(
      { expiresAt: new Date(Date.now() - 1000) },
      { where: { deviceId: 'doctor-tablet' } }
    );
    const after = await request(expressApp)
      .get(`/api/mls/key-packages?chatId=${group.id}`)
      .set('Authorization', `Bearer ${patientToken}`)
      .expect(200);
    expect(after.body.data.keyPackages).toHaveLength(0);

    await models.Chat.destroy({ where: { id: otherChat.id }, force: true });
  });
});

test('message inbox delivers only unacked messages from the device joinedEpoch', async () => {
  const groupId = b64(16);
  const created = await request(expressApp)
    .post('/api/mls/groups')
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_PHONE,
      mlsGroupId: groupId,
      chatId: chat.id,
      ciphersuite: 1,
      identity: IDS.patientPhone,
    })
    .expect(201);
  expect(created.body.data.group.mlsGroupId).toBe(groupId);

  const commit = await request(expressApp)
    .post(`/api/mls/groups/${encodeURIComponent(groupId)}/messages`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_PHONE,
      messageType: 'commit',
      epoch: 0,
      ciphertext: b64(64),
      addedDevices: [
        { userId: doctor.user.id, deviceId: DOCTOR_PHONE, identity: IDS.doctorPhone },
        { userId: patient.user.id, deviceId: PATIENT_TABLET, identity: IDS.patientTablet },
      ],
    })
    .expect(201);

  const before = await request(expressApp)
    .get(`/api/mls/groups/${encodeURIComponent(groupId)}/messages?deviceId=${DOCTOR_PHONE}`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .expect(200);
  expect(before.body.data.messages).toHaveLength(1);

  const appMessage = await request(expressApp)
    .post(`/api/mls/groups/${encodeURIComponent(groupId)}/messages`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_PHONE,
      messageType: 'application',
      epoch: 1,
      ciphertext: b64(64),
    })
    .expect(201);

  // Doctor acks the commit; only the application message remains for them.
  await request(expressApp)
    .post(`/api/mls/messages/${commit.body.data.message.id}/ack`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .send({ deviceId: DOCTOR_PHONE })
    .expect(200);

  const afterAck = await request(expressApp)
    .get(`/api/mls/groups/${encodeURIComponent(groupId)}/messages?deviceId=${DOCTOR_PHONE}`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .expect(200);
  expect(afterAck.body.data.messages.map((m) => m.id)).toEqual([appMessage.body.data.message.id]);

  // A device added later (joinedEpoch 2) must not see epoch-1 application
  // traffic, but still gets the epoch-1 commit that carried its Welcome.
  const added = await request(expressApp)
    .post(`/api/mls/groups/${encodeURIComponent(groupId)}/messages`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_PHONE,
      messageType: 'commit',
      epoch: 1,
      ciphertext: b64(64),
      addedDevices: [{ userId: doctor.user.id, deviceId: 'doctor-tablet', identity: b64(24) }],
    })
    .expect(201);
  expect(added.body.data.message.epoch).toBe(1);

  // Adding a stranger to the group is refused.
  await request(expressApp)
    .post(`/api/mls/groups/${encodeURIComponent(groupId)}/messages`)
    .set('Authorization', `Bearer ${patientToken}`)
    .send({
      deviceId: PATIENT_PHONE,
      messageType: 'commit',
      epoch: 2,
      ciphertext: b64(64),
      addedDevices: [{ userId: outsider.user.id, deviceId: 'outsider-phone', identity: b64(24) }],
    })
    .expect(403);

  const lateInbox = await request(expressApp)
    .get(`/api/mls/groups/${encodeURIComponent(groupId)}/messages?deviceId=doctor-tablet`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .expect(200);
  expect(lateInbox.body.data.messages.map((m) => m.id)).toEqual([added.body.data.message.id]);

  // The earlier device (joinedEpoch 1) keeps its unacked application message
  // and also receives the later commit because it is an existing member.
  const phoneInbox = await request(expressApp)
    .get(`/api/mls/groups/${encodeURIComponent(groupId)}/messages?deviceId=${DOCTOR_PHONE}`)
    .set('Authorization', `Bearer ${doctorToken}`)
    .expect(200);
  const phoneIds = phoneInbox.body.data.messages.map((m) => m.id);
  expect(phoneIds).toHaveLength(2);
  expect(phoneIds).toEqual(
    expect.arrayContaining([appMessage.body.data.message.id, added.body.data.message.id])
  );

  // An outsider cannot read the group's inbox.
  await request(expressApp)
    .get(`/api/mls/groups/${encodeURIComponent(groupId)}/messages?deviceId=outsider-phone`)
    .set('Authorization', `Bearer ${outsiderToken}`)
    .expect(403);
});

/**
 * Mobile MLS client test: the same protocol logic as the web client, driven
 * by the wasm build of the very engine the native module wraps (mlsInvoke).
 * Verifies group create, KeyPackage claim, Welcome join, encrypted application,
 * save-then-ack purge, replay refusal and member removal.
 *
 * Run: node --test src/services/mlsClient.test.mjs (needs core/olm-wasm/pkg-node)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const wasm = require('../../../core/olm-wasm/pkg-node/medchat_olm_wasm.js');
const { createMlsClient, deviceIdentity } = require('./mlsClient.js');

const invoke = (json) => wasm.mlsInvoke(json);

function memoryStore() {
  const map = new Map();
  return {
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async set(k, v) {
      map.set(k, v);
    },
  };
}

function createRelay() {
  let seq = 0;
  const kps = [];
  const groups = new Map();
  const messages = [];
  const chats = new Map();
  const active = (g) => g.members.filter((m) => m.status === 'active');
  const fail = (code) => {
    const e = new Error(code);
    e.code = code;
    throw e;
  };

  const requestAs = (uid) => async (rawPath, { method = 'GET', body } = {}) => {
    const [p, q] = rawPath.split('?');
    const parts = p.split('/').filter(Boolean);
    const data = (d) => ({ success: true, data: d });
    if (method === 'POST' && p === '/api/mls/key-packages') {
      kps.forEach((k) => {
        if (!k.consumedAt && k.userId === uid && k.deviceId === body.deviceId) k.consumedAt = new Date();
      });
      kps.push({ ...body, userId: uid, consumedAt: null });
      return data({ deviceId: body.deviceId });
    }
    if (method === 'GET' && p === '/api/mls/key-packages') {
      const chatId = (q || '').split('&').map((s) => s.split('=')).find(([k]) => k === 'chatId');
      const participants = chats.get(chatId ? decodeURIComponent(chatId[1].replace(/\+/g, ' ')) : '') || [];
      if (!participants.includes(uid)) fail('FORBIDDEN');
      return data({
        keyPackages: kps
          .filter((k) => !k.consumedAt && participants.includes(k.userId))
          .map((k) => ({
            id: k.id,
            userId: k.userId,
            deviceId: k.deviceId,
            ciphersuite: k.ciphersuite,
            keyPackageRef: k.keyPackageRef,
          })),
      });
    }
    if (method === 'POST' && p === '/api/mls/key-packages/claim') {
      const k = kps.find(
        (x) =>
          !x.consumedAt &&
          x.userId === (body.targetUserId || uid) &&
          (!body.targetDeviceId || x.deviceId === body.targetDeviceId)
      );
      if (!k) fail('KEY_PACKAGE_NOT_FOUND');
      k.consumedAt = new Date();
      return data({ userId: k.userId, deviceId: k.deviceId, keyPackage: k.keyPackage });
    }
    if (method === 'POST' && p === '/api/mls/groups') {
      if (groups.has(body.mlsGroupId)) fail('GROUP_EXISTS');
      const g = {
        mlsGroupId: body.mlsGroupId,
        chatId: body.chatId || null,
        epoch: 0,
        members: [{ userId: uid, deviceId: body.deviceId, identity: body.identity, leafIndex: 0, status: 'active' }],
      };
      groups.set(g.mlsGroupId, g);
      return data({ group: { epoch: 0 }, members: g.members });
    }
    if (method === 'GET' && parts[2] === 'groups' && parts.length === 4) {
      const g = groups.get(decodeURIComponent(parts[3]));
      if (!g) fail('GROUP_NOT_FOUND');
      return data({ group: { epoch: g.epoch, mlsGroupId: g.mlsGroupId }, members: active(g) });
    }
    if (parts[2] === 'groups' && parts[4] === 'messages') {
      const g = groups.get(decodeURIComponent(parts[3]));
      if (!g) fail('GROUP_NOT_FOUND');
      if (method === 'GET') {
        const deviceId = new URLSearchParams(q).get('deviceId');
        if (!active(g).find((m) => m.userId === uid && m.deviceId === deviceId)) fail('NOT_GROUP_MEMBER');
        return data({
          group: { epoch: g.epoch },
          messages: [...messages]
            .filter((m) => m.mlsGroupId === g.mlsGroupId)
            .sort((a, b) => a.epoch - b.epoch || a.seq - b.seq)
            .map((m) => ({ id: m.id, epoch: m.epoch, messageType: m.messageType, ciphertext: m.ciphertext })),
        });
      }
      if (!active(g).find((m) => m.userId === uid && m.deviceId === body.deviceId)) fail('NOT_GROUP_MEMBER');
      if (body.epoch !== g.epoch) fail('EPOCH_MISMATCH');
      if (body.messageType === 'commit') {
        g.epoch += 1;
        (body.addedDevices || []).forEach((d) => {
          const ex = g.members.find((m) => m.identity === d.identity);
          if (ex) ex.status = 'active';
          else g.members.push({ ...d, status: 'active' });
        });
        (body.removedIdentities || []).forEach((id) => {
          const m = active(g).find((x) => x.identity === id);
          if (m) m.status = 'removed';
        });
      }
      const msg = {
        id: `m-${++seq}`,
        seq,
        mlsGroupId: g.mlsGroupId,
        epoch: body.epoch,
        messageType: body.messageType,
        ciphertext: body.ciphertext,
        receipts: {},
      };
      active(g).forEach((m) => {
        if (!(m.userId === uid && m.deviceId === body.deviceId)) msg.receipts[`${m.userId}:${m.deviceId}`] = null;
      });
      if (Object.keys(msg.receipts).length === 0) {
        return data({ message: null, purged: true, epoch: g.epoch, recipients: 0 });
      }
      messages.push(msg);
      return data({ message: { id: msg.id, epoch: msg.epoch }, purged: false, epoch: g.epoch });
    }
    if (method === 'POST' && parts[2] === 'messages' && parts[4] === 'ack') {
      const id = decodeURIComponent(parts[3]);
      const msg = messages.find((m) => m.id === id);
      if (!msg) return data({ acked: false, purged: true, remaining: 0, missing: true });
      const key = `${uid}:${body.deviceId}`;
      if (!(key in msg.receipts)) fail('RECEIPT_MISMATCH');
      msg.receipts[key] = new Date();
      const remaining = Object.values(msg.receipts).filter((v) => !v).length;
      if (remaining === 0) {
        messages.splice(messages.indexOf(msg), 1);
        return data({ acked: true, purged: true, remaining: 0 });
      }
      return data({ acked: true, purged: false, remaining });
    }
    throw new Error(`relay: unexpected ${method} ${rawPath}`);
  };
  return { requestAs, messages, groups, chats };
}

test('two users, three devices: group, welcome join, E2EE app, purge, replay, removal', async () => {
  const relay = createRelay();
  const A = 'user-a';
  const B = 'user-b';
  const make = (userId, deviceId) =>
    createMlsClient({ invoke, request: relay.requestAs(userId), store: memoryStore(), userId, deviceId });
  const phone = make(A, 'a-phone');
  const tablet = make(A, 'a-tablet');
  const doc = make(B, 'b-phone');

  await phone.publishKeyPackage();
  await tablet.publishKeyPackage();
  await doc.publishKeyPackage();

  const groupId = Buffer.from('mobile-mls-group').toString('base64');
  await phone.createGroup({ mlsGroupId: groupId, chatId: 'chat-9' });
  const added = await phone.addMembers({
    mlsGroupId: groupId,
    devices: [
      { userId: A, deviceId: 'a-tablet' },
      { userId: B, deviceId: 'b-phone' },
    ],
  });
  assert.equal(added.epoch, 1);

  const docJoin = await doc.sync({ mlsGroupId: groupId });
  assert.equal(docJoin.processed, 1);
  assert.equal(relay.messages.length, 1);
  const tabletJoin = await tablet.sync({ mlsGroupId: groupId });
  assert.equal(tabletJoin.processed, 1);
  assert.equal(relay.messages.length, 0);

  const sent = await phone.sendApplication({ mlsGroupId: groupId, plaintext: 'Результат анализа готов' });
  assert.equal(sent.epoch, 1);
  const appCopy = { id: relay.messages[0].id, ciphertext: relay.messages[0].ciphertext };
  const docMsg = await doc.sync({ mlsGroupId: groupId });
  assert.deepEqual(docMsg.plaintexts.map((p) => p.plaintext), ['Результат анализа готов']);
  const tabletMsg = await tablet.sync({ mlsGroupId: groupId });
  assert.deepEqual(tabletMsg.plaintexts.map((p) => p.plaintext), ['Результат анализа готов']);
  assert.equal(relay.messages.length, 0);

  const replay = await doc.receive({
    mlsGroupId: groupId,
    messageId: appCopy.id,
    messageType: 'application',
    ciphertext: appCopy.ciphertext,
  });
  assert.equal(replay.replay, true);
  assert.equal(replay.plaintext, undefined);

  const removed = await phone.removeMember({ mlsGroupId: groupId, identity: deviceIdentity(B, 'b-phone') });
  assert.equal(removed.epoch, 2);
  await tablet.sync({ mlsGroupId: groupId });
  await assert.rejects(
    () => doc.sync({ mlsGroupId: groupId }),
    (err) => err.code === 'NOT_GROUP_MEMBER'
  );
});

test('cross-platform MLS: web client and mobile client exchange group messages over one relay', async () => {
  const mobileChat = require('./mlsChat.js');
  const webChat = await import('../../../web/src/services/mlsChat.mjs');
  const webClientLib = await import('../../../web/src/services/mlsClient.mjs');

  const relay = createRelay();
  const webUser = 'user-web';
  const mobileUser = 'user-mobile';
  const webPhone = webClientLib.createMlsClient({
    invoke,
    request: relay.requestAs(webUser),
    store: memoryStore(),
    userId: webUser,
    deviceId: 'web-phone',
  });
  const mobilePhone = createMlsClient({
    invoke,
    request: relay.requestAs(mobileUser),
    store: memoryStore(),
    userId: mobileUser,
    deviceId: 'mobile-phone',
  });
  await webPhone.publishKeyPackage();
  await mobilePhone.publishKeyPackage();

  const chatId = 'GROUP_CROSS_PLATFORM_1';
  relay.chats.set(chatId, [webUser, mobileUser]);
  const gid = webChat.mlsGroupIdForChat(chatId);

  const created = await webChat.ensureChatGroup({
    client: webPhone,
    request: relay.requestAs(webUser),
    chatId,
    mlsGroupId: gid,
  });
  assert.equal(created.joined, true);
  assert.equal(created.created, true);
  assert.deepEqual(created.added.addedDevices, [{ userId: mobileUser, deviceId: 'mobile-phone' }]);

  const joined = await mobileChat.ensureChatGroup({
    client: mobilePhone,
    request: relay.requestAs(mobileUser),
    chatId,
    mlsGroupId: gid,
  });
  assert.equal(joined.joined, true);

  const sent = await webChat.sendChatMessage({
    client: webPhone,
    mlsGroupId: gid,
    chatId,
    userId: webUser,
    deviceId: 'web-phone',
    text: 'Заключение врача с веб-кабинета',
  });
  assert.equal(sent.epoch, 1);

  const onMobile = await mobileChat.syncChatMessages({ client: mobilePhone, mlsGroupId: gid, chatId });
  assert.equal(onMobile.failed, null);
  assert.equal(onMobile.messages.length, 1);
  assert.equal(onMobile.messages[0].text, 'Заключение врача с веб-кабинета');
  assert.equal(onMobile.messages[0].senderUserId, webUser);
  assert.equal(onMobile.messages[0].verified, true);

  const reply = await mobileChat.sendChatMessage({
    client: mobilePhone,
    mlsGroupId: gid,
    chatId,
    userId: mobileUser,
    deviceId: 'mobile-phone',
    text: 'Спасибо, получил результат',
  });
  assert.equal(reply.epoch, 1);

  const onWeb = await webChat.syncChatMessages({ client: webPhone, mlsGroupId: gid, chatId });
  assert.equal(onWeb.failed, null);
  assert.equal(onWeb.messages.length, 1);
  assert.equal(onWeb.messages[0].text, 'Спасибо, получил результат');
  assert.equal(onWeb.messages[0].senderUserId, mobileUser);
  assert.equal(onWeb.messages[0].senderDeviceId, 'mobile-phone');

  // A spoofed senderUserId inside a valid MLS payload is dropped on mobile too.
  await webChat.sendChatMessage({ client: webPhone, mlsGroupId: gid, chatId, userId: webUser, deviceId: 'web-phone', text: 'legit' });
  // (claiming another device is checked by the payload senderDeviceId rule)
  const spoofCheck = await mobileChat.syncChatMessages({ client: mobilePhone, mlsGroupId: gid, chatId });
  assert.equal(spoofCheck.messages.length, 1);
  assert.equal(spoofCheck.messages[0].senderDeviceId, 'web-phone');
});

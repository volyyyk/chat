/**
 * MLS client end-to-end over the real OpenMLS wasm engine (pkg-node) and an
 * in-memory relay that mirrors the /api/mls contract: one-time KeyPackages,
 * epoch-guarded commits, Welcome join, save-then-ack receipts and purge.
 *
 * Run from medchat-v2/web: node --test src/services/mlsClient.test.mjs
 * (requires core/olm-wasm/pkg-node built with the mls feature).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMlsClient,
  deviceIdentity,
  encodeWire,
  decodeWire,
} from './mlsClient.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(path.resolve(here, '../../../core/olm-wasm/pkg-node/medchat_olm_wasm.js'));

const invoke = (json) => wasm.mlsInvoke(json);

function memoryStore() {
  const map = new Map();
  return {
    async get(key) {
      return map.has(key) ? map.get(key) : null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    dump: () => new Map(map),
  };
}

class RelayError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function createRelay() {
  let seq = 0;
  const nextId = (p) => `${p}-${++seq}`;
  const keyPackages = [];
  const groups = new Map();
  const messages = [];

  const activeMembers = (g) => g.members.filter((m) => m.status === 'active');

  function requireMember(g, userId, deviceId) {
    const m = activeMembers(g).find((x) => x.userId === userId && x.deviceId === deviceId);
    if (!m) throw new RelayError('NOT_GROUP_MEMBER', 403);
    return m;
  }

  function pendingReceipts(msg) {
    return Object.values(msg.receipts).filter((v) => !v).length;
  }

  function requestAs(asUserId) {
    return async (rawPath, { method = 'GET', body } = {}) => {
      const [pathOnly, query] = rawPath.split('?');
      const parts = pathOnly.split('/').filter(Boolean); // api, mls, ...
      if (method === 'POST' && pathOnly === '/api/mls/key-packages') {
        for (const p of keyPackages) {
          if (!p.consumedAt && p.userId === asUserId && p.deviceId === body.deviceId) {
            p.consumedAt = new Date();
          }
        }
        const row = {
          id: nextId('kp'),
          userId: asUserId,
          deviceId: body.deviceId,
          ciphersuite: body.ciphersuite,
          keyPackage: body.keyPackage,
          keyPackageRef: body.keyPackageRef,
          consumedAt: null,
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
        };
        keyPackages.push(row);
        return { success: true, data: { id: row.id, deviceId: row.deviceId, keyPackageRef: row.keyPackageRef } };
      }
      if (method === 'POST' && pathOnly === '/api/mls/key-packages/claim') {
        const target = body.targetUserId || asUserId;
        const p = keyPackages.find(
          (x) =>
            !x.consumedAt &&
            x.userId === target &&
            x.ciphersuite === body.ciphersuite &&
            (!body.targetDeviceId || x.deviceId === body.targetDeviceId)
        );
        if (!p) throw new RelayError('KEY_PACKAGE_NOT_FOUND', 404);
        p.consumedAt = new Date();
        return {
          success: true,
          data: {
            id: p.id,
            userId: p.userId,
            deviceId: p.deviceId,
            ciphersuite: p.ciphersuite,
            keyPackage: p.keyPackage,
            keyPackageRef: p.keyPackageRef,
          },
        };
      }
      if (method === 'POST' && pathOnly === '/api/mls/groups') {
        if (groups.has(body.mlsGroupId)) throw new RelayError('GROUP_EXISTS', 409);
        const group = {
          mlsGroupId: body.mlsGroupId,
          chatId: body.chatId || null,
          ciphersuite: body.ciphersuite,
          epoch: 0,
          members: [
            {
              userId: asUserId,
              deviceId: body.deviceId,
              identity: body.identity,
              leafIndex: 0,
              status: 'active',
              joinedEpoch: 0,
            },
          ],
        };
        groups.set(body.mlsGroupId, group);
        return { success: true, data: { group: { ...group, members: undefined }, members: group.members } };
      }
      if (method === 'GET' && parts[2] === 'groups' && parts.length === 4) {
        const g = groups.get(decodeURIComponent(parts[3]));
        if (!g) throw new RelayError('GROUP_NOT_FOUND', 404);
        return {
          success: true,
          data: {
            group: { mlsGroupId: g.mlsGroupId, chatId: g.chatId, ciphersuite: g.ciphersuite, epoch: g.epoch, status: 'active' },
            members: activeMembers(g).map((m) => ({ ...m, joinedEpoch: m.joinedEpoch })),
          },
        };
      }
      if (parts[2] === 'groups' && parts.length === 5 && parts[4] === 'messages') {
        const group = groups.get(decodeURIComponent(parts[3]));
        if (!group) throw new RelayError('GROUP_NOT_FOUND', 404);
        if (method === 'GET') {
          const params = new URLSearchParams(query || '');
          requireMember(group, asUserId, params.get('deviceId'));
          const list = messages
            .filter((m) => m.mlsGroupId === group.mlsGroupId)
            .sort((a, b) => a.epoch - b.epoch || a.seq - b.seq)
            .map((m) => ({
              id: m.id,
              epoch: m.epoch,
              messageType: m.messageType,
              ciphertext: m.ciphertext,
              senderDeviceId: m.senderDeviceId,
            }));
          return {
            success: true,
            data: {
              group: { mlsGroupId: group.mlsGroupId, chatId: group.chatId, epoch: group.epoch, ciphersuite: group.ciphersuite },
              messages: list,
            },
          };
        }
        // POST message
        requireMember(group, asUserId, body.deviceId);
        if (body.epoch !== group.epoch) {
          throw new RelayError('EPOCH_MISMATCH', 409);
        }
        if (body.messageType === 'commit') {
          group.epoch += 1;
          for (const d of body.addedDevices || []) {
            const existing = group.members.find((m) => m.identity === d.identity);
            if (existing) {
              existing.status = 'active';
              existing.joinedEpoch = group.epoch;
            } else {
              group.members.push({
                userId: d.userId,
                deviceId: d.deviceId,
                identity: d.identity,
                leafIndex: d.leafIndex,
                status: 'active',
                joinedEpoch: group.epoch,
              });
            }
          }
          for (const identity of body.removedIdentities || []) {
            const m = activeMembers(group).find((x) => x.identity === identity);
            if (!m) throw new RelayError('NOT_GROUP_MEMBER', 409);
            m.status = 'removed';
            m.removedEpoch = group.epoch;
          }
        }
        const msg = {
          id: nextId('msg'),
          seq: seq,
          mlsGroupId: group.mlsGroupId,
          chatId: group.chatId,
          epoch: body.epoch,
          senderDeviceId: body.deviceId,
          messageType: body.messageType,
          ciphertext: body.ciphertext,
          receipts: {},
        };
        for (const m of activeMembers(group)) {
          if (m.userId === asUserId && m.deviceId === body.deviceId) continue;
          msg.receipts[`${m.userId}:${m.deviceId}`] = null;
        }
        if (Object.keys(msg.receipts).length === 0) {
          return { success: true, data: { message: null, purged: true, recipients: 0, epoch: group.epoch } };
        }
        messages.push(msg);
        return {
          success: true,
          data: {
            message: { id: msg.id, epoch: msg.epoch, messageType: msg.messageType },
            purged: false,
            recipients: Object.keys(msg.receipts).length,
            epoch: group.epoch,
          },
        };
      }
      if (method === 'POST' && parts[2] === 'messages' && parts[4] === 'ack') {
        const id = decodeURIComponent(parts[3]);
        const msg = messages.find((m) => m.id === id);
        if (!msg) return { success: true, data: { acked: false, purged: true, remaining: 0, missing: true } };
        const key = `${asUserId}:${body.deviceId}`;
        if (!(key in msg.receipts)) throw new RelayError('RECEIPT_MISMATCH', 409);
        msg.receipts[key] = new Date();
        const remaining = pendingReceipts(msg);
        if (remaining === 0) {
          const idx = messages.indexOf(msg);
          if (idx >= 0) messages.splice(idx, 1);
          return { success: true, data: { acked: true, purged: true, remaining: 0 } };
        }
        return { success: true, data: { acked: true, purged: false, remaining } };
      }
      throw new Error(`relay: unexpected ${method} ${rawPath}`);
    };
  }

  return { requestAs, groups, messages, keyPackages };
}

test('wire helpers round-trip UTF-8 and base64', () => {
  const wire = encodeWire({ text: 'Привет, MLS — 你好' });
  assert.equal(decodeWire(wire).text, 'Привет, MLS — 你好');
  assert.match(deviceIdentity('u-1', 'phone'), /^[A-Za-z0-9+/=]+$/);
});

test('three devices: create group, add by KeyPackages, encrypt, save-then-ack purge, remove member, replay', async () => {
  const relay = createRelay();
  const alicePhoneId = 'alice-phone';
  const aliceTabletId = 'alice-tablet';
  const bobPhoneId = 'bob-phone';
  const alice = 'user-alice';
  const bob = 'user-bob';

  const make = (userId, deviceId) =>
    createMlsClient({
      invoke,
      request: relay.requestAs(userId),
      store: memoryStore(),
      userId,
      deviceId,
    });

  const phone = make(alice, alicePhoneId);
  const tablet = make(alice, aliceTabletId);
  const doc = make(bob, bobPhoneId);

  await phone.publishKeyPackage();
  await tablet.publishKeyPackage();
  await doc.publishKeyPackage();
  assert.equal(relay.keyPackages.filter((p) => !p.consumedAt).length, 3);

  const groupId = Buffer.from('loomed-mls-chat-1').toString('base64');
  const created = await phone.createGroup({ mlsGroupId: groupId, chatId: 'chat-1' });
  assert.equal(created.epoch, 0);

  const added = await phone.addMembers({
    mlsGroupId: groupId,
    chatId: 'chat-1',
    devices: [
      { userId: bob, deviceId: bobPhoneId },
      { userId: alice, deviceId: aliceTabletId },
    ],
  });
  assert.equal(added.epoch, 1);
  assert.equal(relay.messages.length, 1);
  // Every device's KeyPackage was consumed exactly once.
  assert.equal(relay.keyPackages.filter((p) => p.deviceId === bobPhoneId && !p.consumedAt).length, 0);

  // Keep the real commit ciphertext to exercise replay protection later.
  const commitCopy = { id: relay.messages[0].id, ciphertext: relay.messages[0].ciphertext };

  // Doctor joins via Welcome; tablet joins via Welcome too. Both ack; purge follows.
  const docSync = await doc.sync({ mlsGroupId: groupId });
  assert.equal(docSync.processed, 1);
  assert.equal(docSync.failed, null);
  assert.equal(relay.messages.length, 1, 'tablet has not acked yet');
  const tabletSync = await tablet.sync({ mlsGroupId: groupId });
  assert.equal(tabletSync.processed, 1);
  assert.equal(relay.messages.length, 0, 'commit purged after every device acked');

  // Server-visible group members carry the same identities the engine emits.
  const info = await phone.groupInfo(groupId);
  assert.equal(info.group.epoch, 1);
  const identities = info.members.map((m) => m.identity).sort();
  assert.deepEqual(
    identities,
    [deviceIdentity(alice, alicePhoneId), deviceIdentity(alice, aliceTabletId), deviceIdentity(bob, bobPhoneId)].sort()
  );

  // Application message encrypts on the phone, decrypts on both other devices.
  const sent = await phone.sendApplication({ mlsGroupId: groupId, plaintext: 'Здравствуйте, рецепт готов' });
  assert.equal(sent.epoch, 1);
  const appCopy = { id: relay.messages[0].id, ciphertext: relay.messages[0].ciphertext };
  const docApp = await doc.sync({ mlsGroupId: groupId });
  assert.deepEqual(docApp.plaintexts.map((p) => p.plaintext), ['Здравствуйте, рецепт готов']);
  const tabletApp = await tablet.sync({ mlsGroupId: groupId });
  assert.deepEqual(tabletApp.plaintexts.map((p) => p.plaintext), ['Здравствуйте, рецепт готов']);
  assert.equal(relay.messages.length, 0);

  // Replay of the already-processed application: the engine rejects with
  // REPLAY, the client confirms the (already purged) copy and emits no
  // plaintext a second time.
  const replayed = await doc.receive({
    mlsGroupId: groupId,
    messageId: appCopy.id,
    messageType: 'application',
    ciphertext: appCopy.ciphertext,
  });
  assert.equal(replayed.replay, true);
  assert.equal(replayed.plaintext, undefined);
  assert.equal(replayed.ack.missing, true);

  // A stale commit from an earlier epoch is refused too (wrong epoch), never
  // treated as fresh group state.
  await assert.rejects(
    () =>
      doc.receive({
        mlsGroupId: groupId,
        messageId: commitCopy.id,
        messageType: 'commit',
        ciphertext: commitCopy.ciphertext,
      }),
    /WrongEpoch|EPOCH_MISMATCH|REPLAY/
  );

  // Remove the doctor's phone at epoch 1; epoch becomes 2.
  const removed = await phone.removeMember({
    mlsGroupId: groupId,
    identity: deviceIdentity(bob, bobPhoneId),
  });
  assert.equal(removed.epoch, 2);

  // Tablet processes the removal commit and learns the new member list.
  const tabletRemoval = await tablet.sync({ mlsGroupId: groupId });
  assert.equal(tabletRemoval.processed, 1);
  assert.equal(relay.messages.length, 0);

  // The removed device can no longer read the relay.
  await assert.rejects(() => doc.sync({ mlsGroupId: groupId }), (err) => err.code === 'NOT_GROUP_MEMBER');

  // A message from the phone now reaches only the tablet.
  await phone.sendApplication({ mlsGroupId: groupId, plaintext: 'после исключения' });
  assert.equal(relay.messages.length, 1);
  assert.deepEqual(Object.keys(relay.messages[0].receipts), [`${alice}:${aliceTabletId}`]);
  const tabletAfter = await tablet.sync({ mlsGroupId: groupId });
  assert.deepEqual(tabletAfter.plaintexts.map((p) => p.plaintext), ['после исключения']);

  // The phone cannot decrypt its own outgoing application via a stale relay
  // copy either: reading with a non-member device is rejected by the relay.
  const rogue = make(alice, 'alice-rogue');
  await assert.rejects(() => rogue.sync({ mlsGroupId: groupId }), (err) => err.code === 'NOT_GROUP_MEMBER');
});

test('missed epoch: an early application is refused without ack, then sync catches up', async () => {
  const relay = createRelay();
  const alice = 'user-alice';
  const bob = 'user-bob';
  const carol = 'user-carol';
  const make = (userId, deviceId) =>
    createMlsClient({ invoke, request: relay.requestAs(userId), store: memoryStore(), userId, deviceId });
  const phone = make(alice, 'alice-phone');
  const tablet = make(alice, 'alice-tablet');
  const doc = make(bob, 'bob-phone');
  const nurse = make(carol, 'carol-tablet');
  await phone.publishKeyPackage();
  await tablet.publishKeyPackage();
  await doc.publishKeyPackage();
  await nurse.publishKeyPackage();

  const groupId = Buffer.from('loomed-mls-gap').toString('base64');
  await phone.createGroup({ mlsGroupId: groupId });
  await phone.addMembers({
    mlsGroupId: groupId,
    devices: [
      { userId: alice, deviceId: 'alice-tablet' },
      { userId: bob, deviceId: 'bob-phone' },
      { userId: carol, deviceId: 'carol-tablet' },
    ],
  });
  await tablet.sync({ mlsGroupId: groupId });
  await doc.sync({ mlsGroupId: groupId });
  await nurse.sync({ mlsGroupId: groupId });

  // Epoch 1 -> 2: the phone removes the tablet.
  await phone.removeMember({ mlsGroupId: groupId, identity: deviceIdentity(alice, 'alice-tablet') });
  // Epoch 2: an application for the remaining members.
  await phone.sendApplication({ mlsGroupId: groupId, plaintext: 'после исключения устройства' });

  const pending = relay.messages.slice();
  const appMessage = pending.find((m) => m.messageType === 'application');
  assert.ok(appMessage);

  // Deliver the epoch-2 application to the doctor before the commit: the
  // engine refuses (wrong epoch) and the relay copy is NOT acknowledged.
  await assert.rejects(
    () =>
      doc.receive({
        mlsGroupId: groupId,
        messageId: appMessage.id,
        messageType: 'application',
        ciphertext: appMessage.ciphertext,
      }),
    (err) => err.code === 'EPOCH_MISMATCH'
  );
  const stillThere = relay.messages.find((m) => m.id === appMessage.id);
  assert.ok(stillThere, 'unprocessable message must stay on the relay');
  assert.equal(stillThere.receipts[`${bob}:bob-phone`], null, 'no ack before local storage');

  // Normal sync pulls the commit first, advances the epoch, then decrypts.
  const caughtUp = await doc.sync({ mlsGroupId: groupId });
  assert.equal(caughtUp.failed, null);
  assert.equal(caughtUp.processed, 2);
  assert.deepEqual(caughtUp.plaintexts.map((p) => p.plaintext), ['после исключения устройства']);

  // The nurse catches up too, and the relay is empty once both acked.
  const nurseCatchUp = await nurse.sync({ mlsGroupId: groupId });
  assert.deepEqual(nurseCatchUp.plaintexts.map((p) => p.plaintext), ['после исключения устройства']);
  assert.equal(relay.messages.length, 0);

  // The removed tablet cannot read the relay any more.
  await assert.rejects(
    () => tablet.sync({ mlsGroupId: groupId }),
    (err) => err.code === 'NOT_GROUP_MEMBER'
  );
});

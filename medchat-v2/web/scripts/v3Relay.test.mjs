/**
 * Cross-layer contract: what the web client builds must be exactly what the
 * relay accepts.
 *
 * `v3Chat` seals a bundle, the relay verifies every envelope with its own
 * implementation before storing it (`server/src/utils/envelopeV3.js`). The two
 * drift silently: a renamed field or a base64/hex mix-up shows up only as
 * rejected messages. This test runs the real client code against the real
 * server verifier, with no mocks on either side.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import {
  buildDeviceBundle,
  createDeviceIdentity,
  publishedIdentity,
  toBase64,
} from '../src/services/v3Chat.js';

const require = createRequire(import.meta.url);
const { evaluateEnvelopeV3 } = require('../../server/src/utils/envelopeV3.js');

const CHAT_ID = 'chat-contract';
const SENDER = { userId: 'user-alice', keyId: 'device-alice-1' };
const PEER = { userId: 'user-bob', keyId: 'device-bob-1' };

function registryDevice(base, identity) {
  return { keyId: base.keyId, userId: base.userId, ...publishedIdentity(identity) };
}

function relayDecisions(bundle, senderIdentity, recipientDevice) {
  const senderDevice = registryDevice(SENDER, senderIdentity);
  return bundle.envelopes.map((entry) =>
    evaluateEnvelopeV3(entry, senderDevice, {
      chatId: CHAT_ID,
      senderUserId: SENDER.userId,
      requireSignature: true,
      recipientDevice,
    })
  );
}

test('the relay accepts a hybrid bundle built by the web client', () => {
  const alice = createDeviceIdentity();
  const bob = createDeviceIdentity({ withPq: true });
  const bundle = buildDeviceBundle({
    chatId: CHAT_ID,
    sender: { ...SENDER, signingSecretKey: alice.signingSecretKey },
    devices: [registryDevice(SENDER, alice), registryDevice(PEER, bob)],
    plaintext: 'контракт',
    seq: 1,
  });

  assert.equal(bundle.v, 3);
  for (const decision of relayDecisions(bundle, alice, registryDevice(PEER, bob))) {
    assert.equal(decision.ok, true, decision.code + ': ' + decision.message);
  }
  const hybrid = bundle.envelopes.find((entry) => entry.to === PEER.keyId);
  assert.equal(hybrid.alg, 'pqxdh-mlkem768-x25519-xchacha20poly1305-ed25519');
});

test('the relay rejects a classic envelope aimed at a device that published a PQ key', () => {
  const alice = createDeviceIdentity();
  const bob = createDeviceIdentity({ withPq: true });
  // Bob's registry record still carries his PQ key, but the client sealed to a
  // classic key: exactly the silent downgrade the relay must refuse.
  const classicBob = createDeviceIdentity();
  const bundle = buildDeviceBundle({
    chatId: CHAT_ID,
    sender: { ...SENDER, signingSecretKey: alice.signingSecretKey },
    devices: [registryDevice(SENDER, alice), registryDevice(PEER, classicBob)],
    plaintext: 'даунгрейд',
    seq: 2,
  });

  const index = bundle.envelopes.findIndex((e) => e.to === PEER.keyId);
  const decisions = relayDecisions(bundle, alice, registryDevice(PEER, bob));
  assert.equal(decisions[index].ok, false);
  assert.equal(decisions[index].code, 'E2E_DOWNGRADE_REJECTED');
});

test('the relay rejects a bundle whose signature was replaced', () => {
  const alice = createDeviceIdentity();
  const bob = createDeviceIdentity({ withPq: true });
  const bundle = buildDeviceBundle({
    chatId: CHAT_ID,
    sender: { ...SENDER, signingSecretKey: alice.signingSecretKey },
    devices: [registryDevice(SENDER, alice), registryDevice(PEER, bob)],
    plaintext: 'оригинал',
    seq: 3,
  });

  const forged = JSON.parse(JSON.stringify(bundle));
  forged.envelopes[0].sig = toBase64(new Uint8Array(64).fill(7));
  const decisions = relayDecisions(forged, alice, registryDevice(PEER, bob));
  assert.equal(decisions[0].ok, false);
  assert.equal(decisions[0].code, 'E2E_SIGNATURE_INVALID');
});

test('the relay rejects a bundle bound to another chat', () => {
  const alice = createDeviceIdentity();
  const bob = createDeviceIdentity({ withPq: true });
  const bundle = buildDeviceBundle({
    chatId: CHAT_ID,
    sender: { ...SENDER, signingSecretKey: alice.signingSecretKey },
    devices: [registryDevice(SENDER, alice), registryDevice(PEER, bob)],
    plaintext: 'чужой чат',
    seq: 4,
  });

  const decision = evaluateEnvelopeV3(bundle.envelopes[0], registryDevice(SENDER, alice), {
    chatId: 'chat-other',
    senderUserId: SENDER.userId,
    requireSignature: true,
    recipientDevice: registryDevice(PEER, bob),
  });
  assert.equal(decision.ok, false);
  assert.equal(decision.code, 'E2E_ENVELOPE_MISBOUND');
});

// ---- Temporary relay: ack only after the message is safe on this device ----

const relayAck = await import('../src/services/relayAck.js');
const localArchive = await import('../src/services/localArchive.js');

test('saveThenAck never acknowledges when the local write failed', async () => {
  const calls = [];
  const outcome = await relayAck.saveThenAck({
    save: async () => {
      calls.push('save');
      throw new Error('quota exceeded');
    },
    ack: async () => {
      calls.push('ack');
      return { purged: true };
    },
  });

  assert.deepEqual(calls, ['save']);
  assert.equal(outcome.saved, false);
  assert.equal(outcome.acked, false);
  assert.equal(outcome.error.message, 'quota exceeded');
});

test('saveThenAck resolves the local write before it confirms receipt', async () => {
  const calls = [];
  const outcome = await relayAck.saveThenAck({
    save: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      calls.push('save');
    },
    ack: async () => {
      calls.push('ack');
      return { purged: true, remaining: 0 };
    },
  });

  assert.deepEqual(calls, ['save', 'ack']);
  assert.equal(outcome.saved, true);
  assert.equal(outcome.acked, true);
  assert.equal(outcome.purged, true);
});

test('a failed ack keeps the saved copy and reports the error', async () => {
  const outcome = await relayAck.saveThenAck({
    save: async () => {},
    ack: async () => {
      throw new Error('HTTP 503');
    },
  });

  assert.equal(outcome.saved, true);
  assert.equal(outcome.acked, false);
  assert.equal(outcome.purged, false);
  assert.equal(outcome.error.message, 'HTTP 503');
});

test('only a v3 envelope is acknowledged for this device key', () => {
  assert.equal(relayAck.deviceKeyForEnvelope({ alg: 'v3' }, 'device-bob-1'), 'device-bob-1');
  assert.equal(relayAck.deviceKeyForEnvelope({ alg: 'v3' }, null), '');
  assert.equal(relayAck.deviceKeyForEnvelope({ alg: 'olm-v1' }, 'device-bob-1'), '');
  assert.equal(relayAck.deviceKeyForEnvelope(null, 'device-bob-1'), '');
});

test('the archive keeps a delivered message the relay has already purged', async () => {
  const chatId = 'chat-archive-contract';
  await localArchive.clearArchive(chatId);
  const delivered = { id: 'm-archived', chatId, createdAt: '2026-12-14T10:00:00.000Z', metadata: { e2e: {} } };
  await localArchive.archiveMessages(chatId, [delivered]);

  const stored = await localArchive.archivedMessages(chatId);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, 'm-archived');

  const serverRow = { id: 'm-server', chatId, createdAt: '2026-12-14T09:00:00.000Z' };
  const merged = localArchive.mergeArchived([serverRow], stored);
  assert.deepEqual(merged.map((m) => m.id), ['m-server', 'm-archived']);

  const duplicate = [{ id: 'm-archived', chatId, createdAt: '2026-12-14T11:00:00.000Z', fromServer: true }];
  const deduped = localArchive.mergeArchived(duplicate, stored);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].fromServer, true, 'the server copy wins over the archive copy');

  await localArchive.clearArchive(chatId);
  assert.deepEqual(await localArchive.archivedMessages(chatId), []);
});

// ---- Delete for both: apply locally first, ack after, never lose the command ----

test('deleteFromArchive removes one row and keeps the rest', async () => {
  const chatId = 'chat-delete-1';
  await localArchive.clearArchive(chatId);
  await localArchive.archiveMessages(chatId, [
    { id: 'm-keep', chatId, createdAt: '2026-12-14T10:00:00.000Z' },
    { id: 'm-gone', chatId, createdAt: '2026-12-14T10:01:00.000Z' },
  ]);

  const { deleteFromArchive } = await import('../src/services/localArchive.js');
  await deleteFromArchive('m-gone');

  const stored = await localArchive.archivedMessages(chatId);
  assert.deepEqual(stored.map((m) => m.id), ['m-keep']);
  await localArchive.clearArchive(chatId);
});

test('deletionCommands: ack leaves only after the local delete succeeded', async () => {
  const deletionCommands = await import('../src/services/deletionCommands.js');
  const calls = [];
  const api = { post: async (path) => { calls.push(path); return { acknowledged: true, remaining: 0 }; } };
  const command = { id: 'cmd-1', messageId: 'm-any' };

  const blocked = await deletionCommands.applyDeletionCommand(api, command, {
    deleteLocal: async () => { throw new Error('IndexedDB write failed'); },
    deviceKeyId: 'device-bob-1',
  });
  assert.equal(blocked.applied, false);
  assert.equal(blocked.acked, false, 'no ack may leave when the local copy was not deleted');
  assert.deepEqual(calls, [], 'the ack endpoint must not be called at all');

  const ok = await deletionCommands.applyDeletionCommand(api, command, {
    deleteLocal: async () => {},
    deviceKeyId: 'device-bob-1',
  });
  assert.equal(ok.applied, true);
  assert.equal(ok.acked, true);
  assert.deepEqual(calls, ['/api/messages/deletions/cmd-1/ack']);
});

test('deletionCommands: ack names this device, so a per-device tombstone can be confirmed', async () => {
  const deletionCommands = await import('../src/services/deletionCommands.js');
  const bodies = [];
  const api = { post: async (path, body) => { bodies.push([path, body]); return {}; } };

  await deletionCommands.applyDeletionCommand(api, { id: 'cmd-9', messageId: 'm-9' }, {
    deleteLocal: async () => {},
    deviceKeyId: 'device-bob-1',
  });

  const [path, body] = bodies[0];
  assert.equal(path, '/api/messages/deletions/cmd-9/ack');
  assert.deepEqual(body, { deviceKeyId: 'device-bob-1' });

  // Legacy user-level mailbox: the server answers user-level rows without a key.
  bodies.length = 0;
  await deletionCommands.applyDeletionCommand(api, { id: 'cmd-10', messageId: 'm-10' }, {
    deleteLocal: async () => {},
  });
  assert.deepEqual(bodies[0][1], {});
});

test('deletionCommands: a failed ack keeps the local delete and reports it', async () => {
  const deletionCommands = await import('../src/services/deletionCommands.js');
  let deleted = false;
  const api = { post: async () => { throw new Error('network down'); } };

  const outcome = await deletionCommands.applyDeletionCommand(api, { id: 'cmd-2', messageId: 'm-2' }, {
    deleteLocal: async () => { deleted = true; },
    deviceKeyId: 'device-bob-1',
  });

  assert.equal(deleted, true, 'the message is already gone locally');
  assert.equal(outcome.applied, true);
  assert.equal(outcome.acked, false, 'the server keeps the tombstone pending');
  assert.match(outcome.error.message, /network down/);
});

test('deletionCommands: only tombstones in this device pending list are acknowledged', async () => {
  const deletionCommands = await import('../src/services/deletionCommands.js');
  const acked = [];
  const api = {
    post: async (path, body) => {
      if (path.endsWith('/pending')) {
        assert.deepEqual(body, { deviceKeyId: 'device-bob-1' });
        return { commands: [
          { id: 'cmd-a', messageId: 'm-a' },
          { id: 'cmd-b', messageId: 'm-b' },
        ] };
      }
      acked.push(path);
      if (path.includes('cmd-b')) throw new Error('403');
      return {};
    },
  };
  const deleted = [];

  const result = await deletionCommands.syncPendingDeletions(api, 'device-bob-1', {
    deleteLocal: async (id) => { deleted.push(id); },
  });

  assert.deepEqual(deleted, ['m-a', 'm-b'], 'both copies are removed locally');
  assert.deepEqual(result.deleted, ['m-a', 'm-b']);
  assert.deepEqual(acked, ['/api/messages/deletions/cmd-a/ack', '/api/messages/deletions/cmd-b/ack']);
  assert.equal(result.unacked.length, 1, 'the refused tombstone stays pending for a retry');
  assert.equal(result.unacked[0].command.id, 'cmd-b');
});

test('deletionCommands: delete-everywhere is signed by the device or not sent at all', async () => {
  const deletionCommands = await import('../src/services/deletionCommands.js');
  const { ed25519 } = await import('@noble/curves/ed25519');
  const calls = [];
  const api = { post: async (path, body) => { calls.push([path, body]); return { messageId: 'm-1', commands: [] }; } };

  // Без ключа устройства команда не уходит: неподписанную сервер отклонит,
  // а подделывать доказательство устройства нельзя.
  await assert.rejects(
    () => deletionCommands.requestDeleteEverywhere(api, 'm-1', null),
    /commandId, signingSecretKey and keyId/
  );
  assert.equal(calls.length, 0, 'nothing is sent without a signing key');

  const secret = ed25519.utils.randomPrivateKey();
  const publicKey = ed25519.getPublicKey(secret);
  const commandId = randomUUID();

  await deletionCommands.requestDeleteEverywhere(api, 'm-1', {
    commandId,
    keyId: 'device-a',
    userId: 'user-a',
    chatId: 'chat-a',
    signingSecretKey: secret,
  });

  const [path, body] = calls[0];
  assert.equal(path, '/api/messages/m-1/delete-everywhere');
  assert.equal(body.commandId, commandId);
  assert.equal(body.initiatorDeviceKeyId, 'device-a');
  assert.equal(typeof body.signedAt, 'string');

  // Байты, которые сервер выведет заново, проверяются открытым ключом устройства.
  const createdAt = new Date(body.signedAt);
  const fields = {
    commandId,
    messageId: 'm-1',
    chatId: 'chat-a',
    initiatorUserId: 'user-a',
    initiatorDeviceKeyId: 'device-a',
    scope: 'everywhere',
    targets: 'server-derived',
    createdAt,
    expiresAt: new Date(createdAt.getTime() + deletionCommands.COMMAND_TTL_MS),
  };
  const signature = Uint8Array.from(Buffer.from(body.signature, 'base64'));
  assert.equal(
    ed25519.verify(signature, deletionCommands.canonicalTombstoneBytes(fields), publicKey),
    true
  );
  // Перенос команды в другой чат подпись ломает.
  assert.equal(
    ed25519.verify(signature, deletionCommands.canonicalTombstoneBytes({ ...fields, chatId: 'chat-b' }), publicKey),
    false
  );
});

// ---- Statuses (§6.2) and local trigger highlighting (§7.1) ----
test('messageStatus: seven real labels, unknown states are not invented', async () => {
  const status = await import('../src/services/messageStatus.js');
  const states = ['sending', 'sent', 'delivered', 'read', 'deleting', 'undelivered', 'failed'];
  assert.deepEqual(states.map((s) => status.statusLabel(s)), [
    'Отправляется',
    'На сервере',
    'Принято собеседником',
    'Прочитано',
    'Удаление с сервера',
    'Не доставлено за 3 дня',
    'Ошибка',
  ]);
  assert.equal(status.statusLabel('made-up'), null);
});

test('messageStatus: statuses are asked from the server route, not guessed', async () => {
  const status = await import('../src/services/messageStatus.js');
  const calls = [];
  const api = { post: async (path, body) => { calls.push([path, body]); return { data: [{ messageId: 'm-1', status: 'delivered' }] }; } };

  const map = await status.fetchMessageStatuses(api, 'chat-9', ['m-1', 'm-2']);

  assert.deepEqual(calls, [['/api/chats/chat-9/message-status', { messageIds: ['m-1', 'm-2'] }]]);
  assert.deepEqual(map, { 'm-1': 'delivered' });

  const empty = await status.fetchMessageStatuses({ post: async () => { throw new Error('no call expected'); } }, 'chat-9', []);
  assert.deepEqual(empty, {});
});

test('triggerHighlight: three categories, whole words, text round-trips', async () => {
  const triggers = await import('../src/services/triggerHighlight.js');

  const symptom = triggers.highlightTriggers('Сильная боль и рвота');
  assert.deepEqual(symptom.filter((s) => s.category === 'symptom').map((s) => s.text), ['боль', 'рвота']);
  assert.equal(symptom.map((s) => s.text).join(''), 'Сильная боль и рвота');

  const improvement = triggers.highlightTriggers('Стало легче и свободнее');
  assert.deepEqual(improvement.filter((s) => s.category === 'improvement').map((s) => s.text), ['легче', 'свободнее']);

  const question = triggers.highlightTriggers('Подскажите, что делать');
  assert.deepEqual(question.filter((s) => s.category === 'question').map((s) => s.text), ['Подскажите']);
});

test('triggerHighlight: «большой» is not «боль»', async () => {
  const triggers = await import('../src/services/triggerHighlight.js');
  assert.equal(triggers.highlightTriggers('Большой дом и небольшая проблема').some((s) => s.category), false);
  assert.equal(triggers.hasTriggers('Больно дышать'), true);
  assert.equal(triggers.hasTriggers('Всё хорошо'), false);
});

test('triggerHighlight: category colours are named, not hardcoded numbers', async () => {
  const triggers = await import('../src/services/triggerHighlight.js');
  assert.deepEqual(Object.keys(triggers.TRIGGER_CATEGORIES), ['symptom', 'improvement', 'question']);
  assert.equal(triggers.TRIGGER_CATEGORIES.symptom.color, 'pale-red');
  assert.equal(triggers.TRIGGER_CATEGORIES.question.color, 'pale-blue');
});

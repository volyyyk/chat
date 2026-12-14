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

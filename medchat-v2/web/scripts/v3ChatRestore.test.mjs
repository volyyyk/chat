/**
 * A stored v3 identity must keep decrypting after a page reload.
 *
 * The web client keeps only the serialised identity (wrapped in the encrypted
 * vault) and rebuilds it on every start. If that round-trip loses the ML-KEM
 * half or the signing key, the device silently stops reading its own messages
 * and peers keep sealing hybrid envelopes to a key nobody can open.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ChatReplayGuard,
  buildDeviceBundle,
  createDeviceIdentity,
  deserializeIdentity,
  openDeviceEnvelope,
  publishedIdentity,
  serializeIdentity,
  toBase64,
} from '../src/services/v3Chat.js';

function device(userId, keyId, identity) {
  return { userId, keyId, ...publishedIdentity(identity) };
}

test('a stored hybrid identity still opens envelopes sealed to its published keys', () => {
  const alice = createDeviceIdentity();
  const bobKeys = createDeviceIdentity({ withPq: true });
  const bob = deserializeIdentity(JSON.parse(JSON.stringify(serializeIdentity(bobKeys))));

  const bundle = buildDeviceBundle({
    chatId: 'chat-restore',
    sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
    devices: [device('user-a', 'a-device', alice), device('user-b', 'b-device', bobKeys)],
    plaintext: 'после перезагрузки',
    seq: 1,
  });

  const mine = bundle.envelopes.find((e) => e.to === 'b-device');
  assert.ok(mine, 'envelope for the restored device is missing');
  assert.equal(mine.alg, 'pqxdh-mlkem768-x25519-xchacha20poly1305-ed25519');

  const plain = openDeviceEnvelope({
    envelope: mine,
    identity: bob,
    senderSigningPublicKey: toBase64(alice.signingPublicKey),
    keyId: 'b-device',
    chatId: 'chat-restore',
    guard: new ChatReplayGuard({}),
  });
  assert.equal(plain, 'после перезагрузки');
});

test('identity rebuilt from stored key material publishes the same keys', () => {
  const original = createDeviceIdentity({ withPq: true });
  const restored = createDeviceIdentity({
    randomness: {
      x25519SecretKey: original.x25519SecretKey,
      signingSecretKey: original.signingSecretKey,
      pq: original.pq,
    },
  });
  assert.deepEqual(publishedIdentity(restored), publishedIdentity(original));
});

test('a stored hybrid identity republishes the same PQ key after a reload', () => {
  const original = createDeviceIdentity({ withPq: true });
  const stored = JSON.parse(JSON.stringify(serializeIdentity(original)));
  const restored = deserializeIdentity(stored);
  assert.equal(restored.pqIncomplete, false);
  assert.deepEqual(publishedIdentity(restored), publishedIdentity(original));
});

test('a legacy record without the PQ public half is not published as a PQ key', () => {
  const original = createDeviceIdentity({ withPq: true });
  const stored = JSON.parse(JSON.stringify(serializeIdentity(original)));
  delete stored.pqPublicKey;

  const restored = deserializeIdentity(stored);
  assert.equal(restored.pq, null);
  assert.equal(restored.pqIncomplete, true);
  assert.equal(publishedIdentity(restored).pqPublicKey, null);
});


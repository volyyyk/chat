/**
 * Device fan-out for envelope v3: real keys, no mocks.
 *
 * Each case mirrors a way a message can silently stop being private or stop
 * being delivered: a missing device, a silent classic fallback for a
 * PQ-capable peer, a replayed envelope, a tampered signature.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ChatReplayGuard,
  V3ChatError,
  buildDeviceBundle,
  coveredDeviceIds,
  createDeviceIdentity,
  deserializeIdentity,
  openDeviceEnvelope,
  publishedIdentity,
  selectRecipients,
  serializeIdentity,
  toBase64,
  fromBase64,
} from '../src/services/v3Chat.js';

function device(userId, keyId, identity) {
  return { userId, keyId, ...publishedIdentity(identity) };
}

function makePeer(userId = 'user-b', keyId = 'peer-device', { withPq = false } = {}) {
  const identity = createDeviceIdentity({ withPq });
  return { identity, device: device(userId, keyId, identity) };
}

test('classic bundle round-trips between two devices', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer();
  const bundle = buildDeviceBundle({
    chatId: 'chat-1',
    sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
    devices: [device('user-a', 'a-device', alice), bob.device],
    plaintext: 'привет',
    seq: 1,
  });

  assert.equal(bundle.v, 3);
  assert.deepEqual(coveredDeviceIds(bundle), ['peer-device']);
  const [envelope] = bundle.envelopes;
  assert.equal(envelope.to, 'peer-device');
  assert.equal(envelope.chat, 'chat-1');
  assert.equal(envelope.from, 'a-device');
  assert.equal(envelope.pqct, undefined);

  const text = openDeviceEnvelope({
    envelope,
    identity: bob.identity,
    senderSigningPublicKey: toBase64(alice.signingPublicKey),
    keyId: 'peer-device',
  });
  assert.equal(text, 'привет');
});

test('a PQ-capable device receives a hybrid envelope and opens it', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer('user-b', 'peer-device', { withPq: true });
  const bundle = buildDeviceBundle({
    chatId: 'chat-1',
    sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
    devices: [bob.device],
    plaintext: 'hybrid hello',
    seq: 4,
  });

  const [envelope] = bundle.envelopes;
  assert.match(envelope.alg, /mlkem768/);
  assert.equal(fromBase64(envelope.pqct).length, 1121);
  assert.equal(
    openDeviceEnvelope({
      envelope,
      identity: bob.identity,
      senderSigningPublicKey: toBase64(alice.signingPublicKey),
    }),
    'hybrid hello'
  );
});

test('requiring hybrid mode fails instead of falling back to classic', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer();
  assert.throws(
    () =>
      buildDeviceBundle({
        chatId: 'chat-1',
        sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
        devices: [bob.device],
        plaintext: 'must not downgrade',
        seq: 1,
        requireHybrid: true,
      }),
    (error) => error instanceof V3ChatError && error.code === 'DowngradeRejected'
  );
});

test('a PQ-capable device refuses a classic envelope', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer('user-b', 'peer-device', { withPq: true });
  // Sender ignores the published PQ key and builds a classic envelope by hand.
  const classicOnly = { ...bob.device, pqPublicKey: null };
  const bundle = buildDeviceBundle({
    chatId: 'chat-1',
    sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
    devices: [classicOnly],
    plaintext: 'downgraded',
    seq: 2,
  });

  assert.throws(
    () =>
      openDeviceEnvelope({
        envelope: bundle.envelopes[0],
        identity: bob.identity,
        senderSigningPublicKey: toBase64(alice.signingPublicKey),
      }),
    (error) => error instanceof Error && /hybrid|pq/i.test(error.message)
  );
});

test('every device except the sender is covered exactly once', () => {
  const alice = createDeviceIdentity();
  const bobPhone = makePeer('user-b', 'b-phone');
  const bobLaptop = makePeer('user-b', 'b-laptop');
  const aliceTablet = makePeer('user-a', 'a-tablet');

  const devices = [
    device('user-a', 'a-device', alice),
    aliceTablet.device,
    bobPhone.device,
    bobLaptop.device,
  ];
  const bundle = buildDeviceBundle({
    chatId: 'chat-1',
    sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
    devices,
    plaintext: 'fan-out',
    seq: 7,
  });

  assert.deepEqual(coveredDeviceIds(bundle).sort(), ['a-tablet', 'b-laptop', 'b-phone']);
});

test('a duplicated device is an error, not a silent skip', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer();
  assert.throws(
    () => selectRecipients([bob.device, bob.device], 'a-device'),
    (error) => error instanceof V3ChatError && error.code === 'InvalidDevice'
  );
});

test('a device without its own key is rejected before sending', () => {
  assert.throws(
    () => selectRecipients([{ keyId: 'broken' }], 'a-device'),
    (error) => error instanceof V3ChatError && error.code === 'InvalidDevice'
  );
  assert.throws(
    () => selectRecipients([], 'a-device'),
    (error) => error instanceof V3ChatError && error.code === 'NoDevices'
  );
});

test('a hybrid key whose X25519 half does not match the published key is refused', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer('user-b', 'peer-device', { withPq: true });
  const other = createDeviceIdentity();
  const tampered = {
    ...bob.device,
    // Keep the PQ encapsulation key but swap the X25519 half.
    pqPublicKey: toBase64(
      new Uint8Array([...other.publicKey, ...fromBase64(bob.device.pqPublicKey).subarray(32)])
    ),
  };

  assert.throws(
    () =>
      buildDeviceBundle({
        chatId: 'chat-1',
        sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
        devices: [tampered],
        plaintext: 'x',
        seq: 1,
      }),
    (error) => error instanceof V3ChatError && error.code === 'MismatchedKeys'
  );
});

test('replayed envelopes are rejected after a restart as well', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer();
  const bundle = buildDeviceBundle({
    chatId: 'chat-1',
    sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
    devices: [bob.device],
    plaintext: 'once',
    seq: 9,
  });
  const envelope = bundle.envelopes[0];
  const args = {
    envelope,
    identity: bob.identity,
    senderSigningPublicKey: toBase64(alice.signingPublicKey),
  };

  const guard = new ChatReplayGuard();
  assert.equal(openDeviceEnvelope({ ...args, guard }), 'once');
  assert.throws(
    () => openDeviceEnvelope({ ...args, guard }),
    (error) => error instanceof V3ChatError && error.code === 'Replay'
  );

  // A reload restores the guard from the vault; the old message stays dead.
  const restored = new ChatReplayGuard(JSON.parse(JSON.stringify(guard)));
  assert.throws(
    () => openDeviceEnvelope({ ...args, guard: restored }),
    (error) => error instanceof V3ChatError && error.code === 'Replay'
  );
});

test('a tampered signature is refused', () => {
  const alice = createDeviceIdentity();
  const bob = makePeer();
  const bundle = buildDeviceBundle({
    chatId: 'chat-1',
    sender: { userId: 'user-a', keyId: 'a-device', signingSecretKey: alice.signingSecretKey },
    devices: [bob.device],
    plaintext: 'signed',
    seq: 1,
  });
  const envelope = { ...bundle.envelopes[0] };
  const sig = fromBase64(envelope.sig);
  sig[0] ^= 0xff;
  envelope.sig = toBase64(sig);

  assert.throws(() => openDeviceEnvelope({
    envelope,
    identity: bob.identity,
    senderSigningPublicKey: toBase64(alice.signingPublicKey),
  }));
});

test('an identity survives serialisation for the encrypted vault', () => {
  const identity = createDeviceIdentity({ withPq: true });
  const restored = deserializeIdentity(serializeIdentity(identity));
  assert.deepEqual(restored.publicKey, identity.publicKey);
  assert.deepEqual(restored.signingPublicKey, identity.signingPublicKey);
  assert.deepEqual(restored.pq.secretKey, identity.pq.secretKey);

  assert.throws(
    () => deserializeIdentity({ x25519SecretKey: 'AA==' }),
    (error) => error instanceof V3ChatError && error.code === 'InvalidIdentity'
  );
});

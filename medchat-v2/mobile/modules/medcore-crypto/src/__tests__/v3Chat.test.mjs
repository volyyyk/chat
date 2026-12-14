/**
 * Cross-client parity for envelope v3.
 *
 * The mobile module has to agree with the web module byte for byte: a bundle
 * built by one client is opened by the other, signatures verify across the
 * boundary, and the same stored identity publishes the same keys. A silent
 * divergence here is a delivery failure or a downgrade, so the test keeps both
 * implementations on one shared set of cases.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as mobile from '../v3Chat.mjs';
import * as web from '../../../../../web/src/services/v3Chat.js';

function device(userId, keyId, publicIdentity) {
  return { userId, keyId, ...publicIdentity };
}

function bundleFrom(builder, alice, aliceKeyId, devices, plaintext, seq, extra = {}) {
  return builder.buildDeviceBundle({
    chatId: 'chat-parity',
    sender: { userId: 'user-a', keyId: aliceKeyId, signingSecretKey: alice.signingSecretKey },
    devices,
    plaintext,
    seq,
    ...extra,
  });
}

test('the mobile module opens a bundle built by the web module', () => {
  const alice = web.createDeviceIdentity();
  const bob = mobile.createDeviceIdentity({ withPq: true });
  const devices = [
    device('user-a', 'a-web', web.publishedIdentity(alice)),
    device('user-b', 'b-mobile', mobile.publishedIdentity(bob)),
  ];
  const bundle = bundleFrom(web, alice, 'a-web', devices, 'с веба на мобильный', 1);

  const mine = bundle.envelopes.find((e) => e.to === 'b-mobile');
  assert.ok(mine, 'the web bundle has no envelope for the mobile device');
  assert.equal(mine.alg, 'pqxdh-mlkem768-x25519-xchacha20poly1305-ed25519');

  const plain = mobile.openDeviceEnvelope({
    envelope: mine,
    identity: bob,
    senderSigningPublicKey: web.publishedIdentity(alice).signingPublicKey,
    keyId: 'b-mobile',
    chatId: 'chat-parity',
    guard: new mobile.ChatReplayGuard(),
  });
  assert.equal(plain, 'с веба на мобильный');
});

test('the web module opens a bundle built by the mobile module', () => {
  const alice = mobile.createDeviceIdentity({ withPq: true });
  const bob = web.createDeviceIdentity();
  const devices = [
    device('user-a', 'a-mobile', mobile.publishedIdentity(alice)),
    device('user-b', 'b-web', web.publishedIdentity(bob)),
  ];
  const bundle = bundleFrom(mobile, alice, 'a-mobile', devices, 'from mobile to web', 1);
  assert.deepEqual(web.coveredDeviceIds(bundle), ['b-web']);

  const plain = web.openDeviceEnvelope({
    envelope: bundle.envelopes[0],
    identity: bob,
    senderSigningPublicKey: mobile.publishedIdentity(alice).signingPublicKey,
    keyId: 'b-web',
    chatId: 'chat-parity',
    guard: new web.ChatReplayGuard(),
  });
  assert.equal(plain, 'from mobile to web');
});

test('the same key material publishes identical identity halves in both clients', () => {
  const seed = web.createDeviceIdentity({ withPq: true });
  const randomness = {
    x25519SecretKey: seed.x25519SecretKey,
    signingSecretKey: seed.signingSecretKey,
    pq: seed.pq,
  };
  const inWeb = web.createDeviceIdentity({ randomness });
  const inMobile = mobile.createDeviceIdentity({ randomness });
  assert.deepEqual(mobile.publishedIdentity(inMobile), web.publishedIdentity(inWeb));
});

test('a stored hybrid identity republishes the same PQ key on mobile', () => {
  const original = mobile.createDeviceIdentity({ withPq: true });
  const restored = mobile.deserializeIdentity(
    JSON.parse(JSON.stringify(mobile.serializeIdentity(original)))
  );
  assert.equal(restored.pqIncomplete, false);
  assert.deepEqual(mobile.publishedIdentity(restored), mobile.publishedIdentity(original));
});

test('signatures made in one client verify in the other', () => {
  const alice = mobile.createDeviceIdentity();
  const bob = web.createDeviceIdentity();
  const devices = [
    device('user-a', 'a-mobile', mobile.publishedIdentity(alice)),
    device('user-b', 'b-web', web.publishedIdentity(bob)),
  ];
  const bundle = bundleFrom(mobile, alice, 'a-mobile', devices, 'signed', 4);
  const alicePublic = mobile.publishedIdentity(alice);
  const envelope = bundle.envelopes[0];

  assert.equal(web.checkSenderSignature(envelope, alicePublic.signingPublicKey), true);

  const tampered = { ...envelope, ct: envelope.ct.slice(0, -4) + 'AAAA' };
  assert.equal(web.checkSenderSignature(tampered, alicePublic.signingPublicKey), false);
  assert.equal(mobile.checkSenderSignature(tampered, alicePublic.signingPublicKey), false);
});

test('a replay guard serialised on one client blocks the same seq on the other', () => {
  const alice = web.createDeviceIdentity();
  const bob = mobile.createDeviceIdentity();
  const devices = [
    device('user-a', 'a-web', web.publishedIdentity(alice)),
    device('user-b', 'b-mobile', mobile.publishedIdentity(bob)),
  ];
  const bundle = bundleFrom(web, alice, 'a-web', devices, 'once', 7);
  const senderKey = web.publishedIdentity(alice).signingPublicKey;

  const webGuard = new web.ChatReplayGuard();
  web.openDeviceEnvelope({
    envelope: bundle.envelopes[0],
    identity: bob,
    senderSigningPublicKey: senderKey,
    chatId: 'chat-parity',
    guard: webGuard,
  });

  const restoredGuard = new mobile.ChatReplayGuard(JSON.parse(JSON.stringify(webGuard.toJSON())));
  assert.throws(
    () => mobile.openDeviceEnvelope({
      envelope: bundle.envelopes[0],
      identity: bob,
      senderSigningPublicKey: senderKey,
      chatId: 'chat-parity',
      guard: restoredGuard,
    }),
    (error) => error.code === 'Replay'
  );
});

test('both clients refuse a hybrid send when a device has no PQ key', () => {
  const alice = web.createDeviceIdentity();
  const bob = mobile.createDeviceIdentity();
  const devices = [
    device('user-a', 'a-web', web.publishedIdentity(alice)),
    device('user-b', 'b-mobile', mobile.publishedIdentity(bob)),
  ];
  for (const client of [web, mobile]) {
    assert.throws(
      () => bundleFrom(client, alice, 'a-web', devices, 'no downgrade', 2, { requireHybrid: true }),
      (error) => error.code === 'DowngradeRejected'
    );
  }
});

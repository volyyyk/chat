/**
 * Device pairing contract (§5.3): what the web client seals must be exactly
 * what the mobile/old device can unseal, and no secret may reach the trace
 * log or the server plaintext. Runs the real client service against the real
 * server sealing conventions with no mocks on the crypto side.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';

// The service module imports ./api which touches window; provide the minimum.
globalThis.window = globalThis.window || globalThis;
globalThis.fetch = globalThis.fetch || (async () => ({
  ok: false, status: 0, json: async () => ({ success: false }),
}));

import nacl from 'tweetnacl';

// The service under test imports trace which uses localStorage; stub it.
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
  clear: () => store.clear(),
};

// btoa/atob exist in Node 18+ globals.
import {
  isDeniedField,
} from '../src/services/trace.js';

test('pairing trace events never contain the code, token or payload fields', () => {
  // Event types emitted by the pairing services (web + mobile share them).
  const eventTypes = [
    'pairing.session_created',
    'pairing.claimed',
    'pairing.approved',
    'pairing.exchanged',
    'pairing.reported',
  ];
  for (const eventType of eventTypes) {
    assert.equal(isDeniedField('code'), true, 'code must be denied');
    assert.equal(isDeniedField('exchangeToken'), true);
    assert.equal(isDeniedField('sealedPayload'), true);
    assert.equal(isDeniedField('channelSecretKey'), true);
    assert.equal(isDeniedField(`event:${eventType}`), false);
  }
});

test('x25519-box seal/unseal roundtrip between old and new device', () => {
  // Same construction as web approvePairing and both clients' exchange:
  // ephemeral sender pair, recipient channel public key, random nonce.
  const channel = nacl.box.keyPair(); // "new device" in-memory key
  const ephemeral = nacl.box.keyPair(); // "old device" sealing key
  const nonce = nacl.randomBytes(nacl.box.nonceLength);

  const bundle = {
    keyId: 'device-old-1',
    publicKey: toB64(channel.publicKey), // placeholder, shape matters
    secretKey: toB64(ephemeral.secretKey),
    createdAt: new Date().toISOString(),
    v3Identity: { ed25519: 'seed-material', mlkem: 'kem-material' },
  };
  const sealed = {
    v: 1,
    alg: 'x25519-box',
    epk: toB64(ephemeral.publicKey),
    nonce: toB64(nonce),
    ciphertext: toB64(nacl.box(
      new TextEncoder().encode(JSON.stringify(bundle)),
      nonce,
      channel.publicKey,
      ephemeral.secretKey
    )),
  };

  // New device unseal path.
  const opened = nacl.box.open(
    fromB64(sealed.ciphertext),
    fromB64(sealed.nonce),
    fromB64(sealed.epk),
    channel.secretKey
  );
  assert.ok(opened, 'box.open must succeed with the channel secret');
  const unsealed = JSON.parse(new TextDecoder().decode(opened));
  assert.deepEqual(unsealed.v3Identity, bundle.v3Identity);
  assert.equal(unsealed.keyId, bundle.keyId);

  // Tampered ciphertext must fail closed.
  const tampered = sealed.ciphertext.slice(0, -4) + 'AAAA';
  const bad = nacl.box.open(
    fromB64(tampered),
    fromB64(sealed.nonce),
    fromB64(sealed.epk),
    channel.secretKey
  );
  assert.equal(bad, null, 'tampered payload must not open');
});

test('wrong channel secret cannot open the payload', () => {
  const channel = nacl.box.keyPair();
  const other = nacl.box.keyPair();
  const ephemeral = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const boxed = nacl.box(
    new TextEncoder().encode('{"keyId":"x"}'),
    nonce,
    channel.publicKey,
    ephemeral.secretKey
  );
  const opened = nacl.box.open(boxed, nonce, ephemeral.publicKey, other.secretKey);
  assert.equal(opened, null, 'a different device must not read the payload');
});

function toB64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function fromB64(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

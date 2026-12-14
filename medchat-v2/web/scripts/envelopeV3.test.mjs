// Кросс-языковой контракт конверта v3 для web-клиента: тот же Rust-вектор,
// что проверяет mobile, поэтому web- и mobile-реализации не могут разойтись.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  ALG_HYBRID,
  ReplayWindow,
  aadBytes,
  fromHex,
  open,
  seal,
  toHex,
  verifyEnvelope,
} from '../src/services/envelopeV3.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(
  readFileSync(resolve(here, '../../core/test-vectors/envelope_v3.json'), 'utf8')
);
const senderSigning = fromHex(vectors.sender.signingSeedHex);
const senderPublic = fromHex(vectors.sender.signingPublicKeyHex);

test('web: конверт v3 совпадает с Rust байт в байт', () => {
  const envelope = seal({
    sender: {
      userId: vectors.sender.userId,
      keyId: vectors.sender.keyId,
      signingSecretKey: senderSigning,
    },
    recipientKeyId: vectors.classic.recipientKeyId,
    recipient: { x25519: fromHex(vectors.classic.recipientX25519PublicHex) },
    chatId: vectors.classic.chatId,
    seq: vectors.classic.seq,
    mode: 'classic',
    plaintext: vectors.classic.plaintext,
    randomness: {
      ephemeral: fromHex(vectors.classic.ephemeralSeedHex),
      nonce: fromHex(vectors.classic.nonceHex),
    },
  });
  assert.deepEqual(envelope, vectors.classic.envelope);
  assert.equal(toHex(aadBytes(envelope)), vectors.aadHex);
  assert.equal(verifyEnvelope(envelope, senderPublic), true);
});

test('web: гибридный конверт Rust расшифровывается через ML-KEM-768', () => {
  const plaintext = open({
    envelope: vectors.hybrid.envelope,
    recipient: {
      x25519Secret: fromHex(vectors.hybrid.recipientX25519SecretHex),
      pqSecret: fromHex(vectors.hybrid.recipientMlKemDkHex),
    },
    senderSigningPublicKey: senderPublic,
  });
  assert.equal(Buffer.from(plaintext).toString('utf8'), vectors.hybrid.plaintext);
  assert.equal(vectors.hybrid.envelope.alg, ALG_HYBRID);
});

test('web: classic-конверт для PQ-получателя отклоняется', () => {
  assert.throws(
    () =>
      open({
        envelope: vectors.classic.envelope,
        recipient: {
          x25519Secret: fromHex(vectors.classic.recipientX25519SecretHex),
          pqSecret: fromHex(vectors.hybrid.recipientMlKemDkHex),
        },
        senderSigningPublicKey: senderPublic,
      }),
    (e) => e.code === 'DowngradeRejected'
  );
});

test('web: replay window отбрасывает повторы', () => {
  const window = new ReplayWindow();
  assert.equal(window.checkAndMark(1), true);
  assert.equal(window.checkAndMark(1), false);
  assert.equal(window.checkAndMark(2), true);
});

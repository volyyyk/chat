// Кросс-языковой контракт конверта v3: JS-клиент обязан воспроизводить
// байт-в-байт то, что делает Rust-ядро (core/src/pq_envelope.rs).
// Векторы генерирует core/examples/gen_envelope_vectors.rs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  ALG_CLASSIC,
  ALG_HYBRID,
  EnvelopeError,
  ReplayWindow,
  aadBytes,
  fromHex,
  open,
  seal,
  toHex,
  verifyEnvelope,
} from '../envelopeV3.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const vectorsPath = resolve(here, '../../../../../core/test-vectors/envelope_v3.json');
const vectors = JSON.parse(readFileSync(vectorsPath, 'utf8'));

const senderSigning = fromHex(vectors.sender.signingSeedHex);
const senderPublic = fromHex(vectors.sender.signingPublicKeyHex);

test('classic: JS собирает тот же конверт, что Rust, байт в байт', () => {
  const recipient = {
    x25519: fromHex(vectors.classic.recipientX25519PublicHex),
  };
  const envelope = seal({
    sender: {
      userId: vectors.sender.userId,
      keyId: vectors.sender.keyId,
      signingSecretKey: senderSigning,
    },
    recipientKeyId: vectors.classic.recipientKeyId,
    recipient,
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
  assert.equal(envelope.alg, ALG_CLASSIC);
});

test('classic: AAD совпадает с Rust и подпись проверяется', () => {
  const envelope = vectors.classic.envelope;
  assert.equal(toHex(aadBytes(envelope)), vectors.aadHex);
  assert.equal(verifyEnvelope(envelope, senderPublic), true);
});

test('classic: расшифровка идёт тем же ключом, что вывел Rust', () => {
  const plaintext = open({
    envelope: vectors.classic.envelope,
    recipient: { x25519Secret: fromHex(vectors.classic.recipientX25519SecretHex) },
    senderSigningPublicKey: senderPublic,
  });
  assert.equal(Buffer.from(plaintext).toString('utf8'), vectors.classic.plaintext);
});

test('hybrid: JS читает гибридный конверт Rust через ML-KEM-768', () => {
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

test('hybrid: заявленный гибрид без pqct — ModeMismatch', () => {
  const envelope = { ...vectors.hybrid.envelope, alg: ALG_HYBRID };
  delete envelope.pqct;
  assert.throws(() => aadBytes(envelope), (e) => e.code === 'ModeMismatch');
});

test('classic для PQ-получателя отклоняется как downgrade', () => {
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
    (e) => e instanceof EnvelopeError && e.code === 'DowngradeRejected'
  );
});

test('перенос конверта в другой чат рвёт подпись', () => {
  const moved = { ...vectors.classic.envelope, chat: 'chat-other' };
  assert.throws(
    () =>
      open({
        envelope: moved,
        recipient: { x25519Secret: fromHex(vectors.classic.recipientX25519SecretHex) },
        senderSigningPublicKey: senderPublic,
      }),
    (e) => e.code === 'BadSignature'
  );
});

test('подмена отправителя/получателя и nonce ломает подпись', () => {
  const base = vectors.classic.envelope;
  for (const patch of [{ from: 'x' }, { to: 'y' }, { seq: 99 }, { fromUser: 'z' }]) {
    const tampered = { ...base, ...patch };
    assert.throws(
      () => verifyEnvelope(tampered, senderPublic),
      (e) => e.code === 'BadSignature',
      JSON.stringify(patch)
    );
  }
});

test('гибрид без опубликованного PQ-ключа — ошибка, не откат в classic', () => {
  assert.throws(
    () =>
      seal({
        sender: {
          userId: 'u',
          keyId: 'k',
          signingSecretKey: senderSigning,
        },
        recipientKeyId: 'r',
        recipient: { x25519: fromHex(vectors.classic.recipientX25519PublicHex) },
        chatId: 'c',
        seq: 1,
        mode: 'hybrid',
        plaintext: 'x',
      }),
    (e) => e.code === 'Kem'
  );
});

test('replay window: повторы и старые seq отбрасываются', () => {
  const window = new ReplayWindow();
  assert.equal(window.checkAndMark(0), true);
  assert.equal(window.checkAndMark(0), false);
  assert.equal(window.checkAndMark(1), true);
  assert.equal(window.checkAndMark(5), true);
  assert.equal(window.checkAndMark(3), true);
  assert.equal(window.checkAndMark(5), false);
  assert.equal(window.checkAndMark(3), false);
  assert.equal(window.checkAndMark(0), false);
  assert.equal(window.checkAndMark(1000), true);
  assert.equal(window.checkAndMark(900), false);
  // Состояние переживает сериализацию (persist в secure storage).
  const restored = ReplayWindow.fromJSON(window.toJSON());
  assert.equal(restored.checkAndMark(1000), false);
  assert.equal(restored.checkAndMark(1001), true);
});

/**
 * Signed envelope protocol v2: canonicalization, Ed25519 verification and the
 * downgrade policy. Real Ed25519 keys, no mocks.
 */

const crypto = require('node:crypto');
const {
  canonicalEnvelopeBytes,
  verifyEnvelopeSignature,
  evaluateEnvelopeSignature,
  areEnvelopeSignaturesRequired,
} = require('../src/utils/envelopeSignature');
const { validateE2EEnvelope } = require('../src/utils/e2eEnvelope');

function makeSigningKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawPublic = publicKey.export({ type: 'spki', format: 'der' }).subarray(12);
  return {
    publicKey: rawPublic.toString('base64'),
    privateKey,
  };
}

function sign(envelope, privateKey) {
  const unsigned = { ...envelope };
  delete unsigned.sig;
  const sig = crypto.sign(null, canonicalEnvelopeBytes(unsigned), privateKey);
  return { ...envelope, sig: sig.toString('base64') };
}

function envelope(overrides = {}) {
  return {
    v: 2,
    alg: 'x25519-box',
    from: 'device-1',
    epk: 'A'.repeat(43),
    nonce: 'B'.repeat(32),
    boxes: { 'user-1': 'C'.repeat(88) },
    ...overrides,
  };
}

describe('canonical envelope bytes', () => {
  test('are independent of object key insertion order', () => {
    const a = canonicalEnvelopeBytes({ b: 1, a: { d: 2, c: 3 }, v: 2 });
    const b = canonicalEnvelopeBytes({ v: 2, a: { c: 3, d: 2 }, b: 1 });
    expect(a.equals(b)).toBe(true);
  });

  test('exclude the signature field', () => {
    const unsigned = envelope();
    const signed = { ...unsigned, sig: 'Z'.repeat(86) + '==' };
    expect(canonicalEnvelopeBytes(unsigned).equals(canonicalEnvelopeBytes(signed))).toBe(true);
  });
});

describe('verifyEnvelopeSignature', () => {
  const signer = makeSigningKeyPair();

  test('accepts a valid signature', () => {
    const signed = sign(envelope(), signer.privateKey);
    expect(verifyEnvelopeSignature(signed, signer.publicKey)).toBe(true);
  });

  test('rejects a tampered ciphertext box', () => {
    const signed = sign(envelope(), signer.privateKey);
    const tampered = { ...signed, boxes: { 'user-1': 'D'.repeat(88) } };
    expect(verifyEnvelopeSignature(tampered, signer.publicKey)).toBe(false);
  });

  test('rejects a swapped sender keyId', () => {
    const signed = sign(envelope(), signer.privateKey);
    expect(verifyEnvelopeSignature({ ...signed, from: 'device-2' }, signer.publicKey)).toBe(false);
  });

  test('rejects a signature made by another key', () => {
    const other = makeSigningKeyPair();
    const signed = sign(envelope(), other.privateKey);
    expect(verifyEnvelopeSignature(signed, signer.publicKey)).toBe(false);
  });

  test('rejects malformed keys and signatures without throwing', () => {
    const signed = sign(envelope(), signer.privateKey);
    expect(verifyEnvelopeSignature(signed, 'not-base64')).toBe(false);
    expect(verifyEnvelopeSignature(signed, Buffer.alloc(31).toString('base64'))).toBe(false);
    expect(verifyEnvelopeSignature({ ...signed, sig: 'short' }, signer.publicKey)).toBe(false);
    expect(verifyEnvelopeSignature({ ...signed, sig: undefined }, signer.publicKey)).toBe(false);
  });
});

describe('signed envelope shape validation', () => {
  test('accepts a well-formed v2 envelope and rejects a missing signature', () => {
    expect(validateE2EEnvelope(envelope())).toMatch(/envelope.sig/);
    const signed = { ...envelope(), sig: Buffer.alloc(64, 7).toString('base64') };
    expect(validateE2EEnvelope(signed)).toBeNull();
  });

  test('rejects unknown fields on v2 as well', () => {
    const signed = { ...envelope({ extra: true }), sig: Buffer.alloc(64, 7).toString('base64') };
    expect(validateE2EEnvelope(signed)).toMatch(/unknown field/);
  });

  test('v1 stays valid without a signature (legacy clients)', () => {
    const v1 = envelope({ v: 1 });
    delete v1.from;
    expect(validateE2EEnvelope(v1)).toBeNull();
  });
});

describe('downgrade policy', () => {
  const signer = makeSigningKeyPair();
  const v1 = envelope({ v: 1 });
  delete v1.from;

  test('accepts unsigned v1 from a device without a signing key by default', () => {
    expect(evaluateEnvelopeSignature(v1, null, {})).toEqual({ ok: true });
  });

  test('rejects unsigned v1 once the device registered a signing key (no silent downgrade)', () => {
    const decision = evaluateEnvelopeSignature(v1, { signingPublicKey: signer.publicKey }, {});
    expect(decision.ok).toBe(false);
    expect(decision.code).toBe('E2E_SIGNATURE_REQUIRED');
  });

  test('accepts a valid v2 signature', () => {
    const signed = sign(envelope(), signer.privateKey);
    expect(
      evaluateEnvelopeSignature(signed, { signingPublicKey: signer.publicKey }, {})
    ).toEqual({ ok: true });
  });

  test('rejects v2 when the device has no signing key', () => {
    const signed = sign(envelope(), signer.privateKey);
    expect(evaluateEnvelopeSignature(signed, null, {}).code).toBe('E2E_SIGNATURE_UNKNOWN_KEY');
  });

  test('rejects v2 with an invalid signature', () => {
    const signed = sign(envelope(), makeSigningKeyPair().privateKey);
    expect(
      evaluateEnvelopeSignature(signed, { signingPublicKey: signer.publicKey }, {}).code
    ).toBe('E2E_SIGNATURE_INVALID');
  });

  test('enforces signatures globally when E2E_REQUIRE_SIGNATURES=true', () => {
    expect(areEnvelopeSignaturesRequired({ E2E_REQUIRE_SIGNATURES: 'true' })).toBe(true);
    expect(areEnvelopeSignaturesRequired({})).toBe(false);
    const decision = evaluateEnvelopeSignature(v1, null, { signaturesRequired: true });
    expect(decision.code).toBe('E2E_SIGNATURE_REQUIRED');
  });
});

/**
 * Protocol v3 (one envelope per recipient device, optional hybrid PQ): the
 * relay must verify exactly the bytes the Rust core signs. The vectors are
 * generated by `core/examples/gen_envelope_vectors.rs`, never hand-written.
 */
const vectors = require('../../core/test-vectors/envelope_v3.json');
const {
  envelopeV3AadBytes,
  envelopeV3SignedBytes,
  evaluateEnvelopeV3,
  filterE2eMetadataForDevices,
  validateDeviceEnvelopeBundle,
  validateEnvelopeV3,
  verifyEnvelopeV3Signature,
} = require('../src/utils/envelopeV3');

const classic = vectors.classic.envelope;
const hybrid = vectors.hybrid.envelope;

function senderKey() {
  return {
    keyId: vectors.sender.keyId,
    signingPublicKey: Buffer.from(vectors.sender.signingPublicKeyHex, 'hex').toString('base64'),
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

describe('envelope protocol v3 — relay-side verification', () => {
  test('classic AAD is byte-identical to the Rust core', () => {
    expect(envelopeV3AadBytes(classic).toString('hex')).toBe(vectors.aadHex);
  });

  test('hybrid AAD includes the ML-KEM ciphertext and differs from classic', () => {
    const hybridAad = envelopeV3AadBytes(hybrid);
    expect(hybridAad.equals(Buffer.from(vectors.aadHex, 'hex'))).toBe(false);
    expect(hybridAad.includes(Buffer.from(hybrid.pqct, 'base64'))).toBe(true);
  });

  test('signed bytes are AAD with the length-prefixed ciphertext', () => {
    const aad = envelopeV3AadBytes(classic);
    const signed = envelopeV3SignedBytes(classic);
    const ct = Buffer.from(classic.ct, 'base64');
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(ct.length, 0);
    expect(signed.equals(Buffer.concat([aad, prefix, ct]))).toBe(true);
  });

  test('both vectors verify against the sender signing key', () => {
    const key = senderKey();
    expect(verifyEnvelopeV3Signature(classic, key.signingPublicKey)).toBe(true);
    expect(verifyEnvelopeV3Signature(hybrid, key.signingPublicKey)).toBe(true);
  });

  test('a changed recipient, sequence or ciphertext breaks the signature', () => {
    const key = senderKey();
    const movedTo = clone(classic);
    movedTo.to = 'device-bob-2';
    const bumpedSeq = clone(classic);
    bumpedSeq.seq += 1;
    const tampered = clone(classic);
    const ct = Buffer.from(classic.ct, 'base64');
    ct[ct.length - 1] ^= 0x01;
    tampered.ct = ct.toString('base64');
    expect(verifyEnvelopeV3Signature(movedTo, key.signingPublicKey)).toBe(false);
    expect(verifyEnvelopeV3Signature(bumpedSeq, key.signingPublicKey)).toBe(false);
    expect(verifyEnvelopeV3Signature(tampered, key.signingPublicKey)).toBe(false);
  });

  test('a different signing key does not verify', () => {
    const other = makeSigningKeyPair();
    expect(verifyEnvelopeV3Signature(classic, other.publicKey)).toBe(false);
  });

  test('accepts valid classic and hybrid envelopes', () => {
    expect(validateEnvelopeV3(classic)).toBeNull();
    expect(validateEnvelopeV3(hybrid)).toBeNull();
  });

  test('refuses a hybrid envelope without its ML-KEM ciphertext', () => {
    const missing = clone(hybrid);
    delete missing.pqct;
    expect(validateEnvelopeV3(missing)).toContain('pqct');
  });

  test('refuses a classic envelope that carries a PQ ciphertext', () => {
    const extra = clone(classic);
    extra.pqct = hybrid.pqct;
    expect(validateEnvelopeV3(extra)).toContain('only allowed with the hybrid algorithm');
  });

  test('refuses wrong nonce, empty ciphertext and unknown fields', () => {
    const badNonce = clone(classic);
    badNonce.nonce = Buffer.alloc(12).toString('base64');
    const badCt = clone(classic);
    badCt.ct = '';
    const extraField = clone(classic);
    extraField.plaintext = 'hello';
    expect(validateEnvelopeV3(badNonce)).toContain('nonce');
    expect(validateEnvelopeV3(badCt)).toContain('ct');
    expect(validateEnvelopeV3(extraField)).toContain('unknown field');
  });

  test('evaluate accepts a correctly bound envelope', () => {
    expect(
      evaluateEnvelopeV3(classic, senderKey(), {
        chatId: classic.chat,
        senderUserId: classic.fromUser,
        requireSignature: true,
      })
    ).toEqual({ ok: true });
  });

  test('evaluate refuses a different chat, sender or an unknown device', () => {
    const key = senderKey();
    expect(
      evaluateEnvelopeV3(classic, key, {
        chatId: 'some-other-chat',
        senderUserId: classic.fromUser,
      }).code
    ).toBe('E2E_ENVELOPE_MISBOUND');
    expect(
      evaluateEnvelopeV3(classic, key, { chatId: classic.chat, senderUserId: 'intruder' }).code
    ).toBe('E2E_ENVELOPE_MISBOUND');
    expect(
      evaluateEnvelopeV3(classic, null, {
        chatId: classic.chat,
        senderUserId: classic.fromUser,
      }).code
    ).toBe('E2E_UNKNOWN_DEVICE');
  });

  test('evaluate refuses a bad signature', () => {
    expect(
      evaluateEnvelopeV3(classic, { signingPublicKey: makeSigningKeyPair().publicKey }, {
        chatId: classic.chat,
        senderUserId: classic.fromUser,
      }).code
    ).toBe('E2E_SIGNATURE_INVALID');
  });

  test('evaluate refuses a classic envelope for a hybrid-capable device', () => {
    const decision = evaluateEnvelopeV3(classic, senderKey(), {
      chatId: classic.chat,
      senderUserId: classic.fromUser,
      recipientDevice: { keyId: classic.to, algorithm: 'pqxdh-mlkem768-x25519' },
    });
    expect(decision.code).toBe('E2E_DOWNGRADE_REJECTED');
  });

  test('evaluate refuses a classic envelope for a device that published a PQ key', () => {
    // The device still uses the x25519-box algorithm string, so only the
    // registered ML-KEM key marks it as PQ-capable — the downgrade must be
    // caught by the key, not just by the algorithm label.
    const decision = evaluateEnvelopeV3(classic, senderKey(), {
      chatId: classic.chat,
      senderUserId: classic.fromUser,
      recipientDevice: {
        keyId: classic.to,
        algorithm: 'x25519-box',
        pqPublicKey: Buffer.alloc(1216, 7).toString('base64'),
      },
    });
    expect(decision.code).toBe('E2E_DOWNGRADE_REJECTED');
    expect(decision.message).toContain('published a hybrid key');
  });

  test('evaluate accepts a classic envelope for a classic-only device', () => {
    expect(
      evaluateEnvelopeV3(classic, senderKey(), {
        chatId: classic.chat,
        senderUserId: classic.fromUser,
        recipientDevice: { keyId: classic.to, algorithm: 'x25519-box', pqPublicKey: null },
      }).ok
    ).toBe(true);
  });

  test('bundle validation: shared sender, unique devices, known fields', () => {
    const second = clone(classic);
    second.to = 'device-bob-2';
    const bundle = { v: 3, envelopes: [classic, second] };
    expect(validateDeviceEnvelopeBundle(bundle)).toBeNull();
    expect(validateDeviceEnvelopeBundle({ v: 3, envelopes: [classic, clone(classic)] })).toContain(
      'two entries for device'
    );
    const mixed = clone(second);
    mixed.from = 'device-alice-2';
    expect(
      validateDeviceEnvelopeBundle({ v: 3, envelopes: [classic, mixed] })
    ).toContain('must share chat, fromUser and from');
    expect(
      validateDeviceEnvelopeBundle({ v: 3, envelopes: [classic], extra: 1 })
    ).toContain('unknown field');
  });

  test('validateE2EEnvelope routes v3 bundles to the v3 validator', () => {
    const second = clone(classic);
    second.to = 'device-bob-2';
    expect(validateE2EEnvelope({ v: 3, envelopes: [classic, second] })).toBeNull();
    const broken = clone(second);
    delete broken.sig;
    expect(validateE2EEnvelope({ v: 3, envelopes: [classic, broken] })).toContain('sig');
    // v1/v2 keep their own path and messages
    expect(validateE2EEnvelope(validEnvelopeV1())).toBeNull();
  });

  test('a user only receives envelopes addressed to their own devices', () => {
    const second = clone(classic);
    second.to = 'device-bob-2';
    const metadata = { e2e: { v: 3, envelopes: [classic, second] } };
    expect(filterE2eMetadataForDevices(metadata, new Set([classic.to]))).toEqual({
      e2e: { v: 3, envelopes: [classic] },
    });
    expect(filterE2eMetadataForDevices(metadata, new Set(['device-carol-1']))).toEqual({
      e2e: { v: 3, envelopes: [] },
    });
    const legacy = { e2e: { v: 2, alg: 'x25519-box', boxes: { u1: 'AAAA' } } };
    expect(filterE2eMetadataForDevices(legacy, new Set())).toBe(legacy);
  });
});

function validEnvelopeV1() {
  return {
    v: 1,
    alg: 'x25519-box',
    epk: Buffer.alloc(32, 7).toString('base64'),
    nonce: Buffer.alloc(24, 3).toString('base64'),
    boxes: { 'user-1': Buffer.alloc(48, 9).toString('base64') },
  };
}

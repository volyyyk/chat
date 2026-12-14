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

'use strict';

/**
 * Tombstone signatures (format MCT1).
 *
 * The signature binds the command id, message, chat, initiator and device,
 * scope, target rule and the timestamps. These tests pin the crypto
 * contract; the postgres suite covers the service flow against a real
 * database.
 */

const crypto = require('crypto');
const {
  canonicalTombstoneBytes,
  verifyTombstoneSignature,
  signTombstone,
  validateTombstoneFields,
} = require('../src/utils/tombstoneSignature');

function baseFields(overrides = {}) {
  return {
    commandId: '11111111-1111-4111-8111-111111111111',
    messageId: '22222222-2222-4222-8222-222222222222',
    chatId: '33333333-3333-4333-8333-333333333333',
    initiatorUserId: '44444444-4444-4444-8444-444444444444',
    initiatorDeviceKeyId: 'patient-phone',
    scope: 'everywhere',
    targets: 'server-derived',
    createdAt: new Date('2026-12-14T12:00:00.000Z'),
    expiresAt: new Date('2026-12-21T12:00:00.000Z'),
    ...overrides,
  };
}

const rawKeyOf = (seedBytes) =>
  crypto.createPublicKey(crypto.createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seedBytes]),
    format: 'der',
    type: 'pkcs8',
  })).export({ format: 'der', type: 'spki' }).slice(-32);

describe('tombstone signature (MCT1)', () => {
  test('a correct signature verifies against the same fields', () => {
    const seedBytes = crypto.randomBytes(32);
    const fields = baseFields();
    const signature = signTombstone(fields, seedBytes);
    expect(verifyTombstoneSignature(fields, signature, rawKeyOf(seedBytes).toString('base64'))).toBe(true);
  });

  test('a different key does not verify', () => {
    const fields = baseFields();
    const signature = signTombstone(fields, crypto.randomBytes(32));
    expect(verifyTombstoneSignature(fields, signature, rawKeyOf(crypto.randomBytes(32)).toString('base64'))).toBe(false);
  });

  test('every critical field is bound: tampering with any of them fails', () => {
    const seedBytes = crypto.randomBytes(32);
    const fields = baseFields();
    const signature = signTombstone(fields, seedBytes);
    const key = rawKeyOf(seedBytes).toString('base64');
    for (const [field, value] of [
      ['commandId', '99999999-9999-4999-8999-999999999999'],
      ['messageId', '99999999-9999-4999-8999-999999999998'],
      ['chatId', '99999999-9999-4999-8999-999999999997'],
      ['initiatorUserId', '99999999-9999-4999-8999-999999999996'],
      ['initiatorDeviceKeyId', 'attacker-phone'],
      ['scope', 'mine-only'],
      ['targets', 'attacker-chosen'],
      ['expiresAt', new Date('2027-12-21T12:00:00.000Z')],
    ]) {
      const tampered = baseFields({ [field]: value });
      expect(verifyTombstoneSignature(tampered, signature, key)).toBe(false);
    }
  });

  test('an unsigned or malformed signature is rejected, not treated as proof', () => {
    const fields = baseFields();
    const key = rawKeyOf(crypto.randomBytes(32)).toString('base64');
    expect(verifyTombstoneSignature(fields, '', key)).toBe(false);
    expect(verifyTombstoneSignature(fields, null, key)).toBe(false);
    expect(verifyTombstoneSignature(fields, 'AAAA', key)).toBe(false);
    expect(verifyTombstoneSignature(fields, Buffer.alloc(64).toString('base64'), key)).toBe(false);
  });

  test('field validation: uuids, scope, targets, ttl and the skew window', () => {
    const now = new Date('2026-12-14T12:00:10.000Z');
    const good = baseFields({ createdAt: new Date('2026-12-14T12:00:00.000Z') });
    good.expiresAt = new Date(good.createdAt.getTime() + 7 * 24 * 60 * 60 * 1000);
    expect(validateTombstoneFields(good, { now, ttlMs: 7 * 24 * 60 * 60 * 1000 })).toBeNull();

    expect(validateTombstoneFields(baseFields({ commandId: 'not-a-uuid' }), { now })).toMatch(/commandId/);
    expect(validateTombstoneFields(baseFields({ scope: 'mine' }), { now })).toMatch(/scope/);
    expect(validateTombstoneFields(baseFields({ targets: 'client-list' }), { now })).toMatch(/targets/);
    expect(validateTombstoneFields(baseFields({ initiatorDeviceKeyId: 'bad key!' }), { now })).toMatch(/DeviceKeyId/);

    const drifted = baseFields({ createdAt: new Date('2026-12-14T11:00:00.000Z') });
    drifted.expiresAt = new Date(drifted.createdAt.getTime() + 7 * 24 * 60 * 60 * 1000);
    expect(validateTombstoneFields(drifted, { now, ttlMs: 7 * 24 * 60 * 60 * 1000 })).toMatch(/clock-skew/);

    const wrongTtl = baseFields();
    wrongTtl.expiresAt = new Date(wrongTtl.createdAt.getTime() + 30 * 24 * 60 * 60 * 1000);
    expect(validateTombstoneFields(wrongTtl, { ttlMs: 7 * 24 * 60 * 60 * 1000 })).toMatch(/TTL/);
  });

  test('canonical bytes are deterministic and order-sensitive', () => {
    const a = canonicalTombstoneBytes(baseFields());
    const b = canonicalTombstoneBytes(baseFields());
    expect(Buffer.compare(a, b)).toBe(0);
    const reordered = canonicalTombstoneBytes(baseFields({
      initiatorUserId: '55555555-5555-4555-8555-55555555555555',
    }));
    expect(Buffer.compare(a, reordered)).not.toBe(0);
  });
});

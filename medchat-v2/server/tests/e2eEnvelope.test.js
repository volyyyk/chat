/**
 * Unit tests for the E2E envelope validator (src/utils/e2eEnvelope.js).
 * Pure function: no database and no mocks required.
 */

const {
  validateE2EEnvelope,
  E2E_MAX_BOXES,
  E2E_MAX_BOX_CHARS,
} = require('../src/utils/e2eEnvelope');

const SENDER = 'user-1';

function validEnvelope(overrides = {}) {
  return {
    v: 1,
    alg: 'x25519-box',
    epk: 'A'.repeat(43),
    nonce: 'B'.repeat(32),
    boxes: { [SENDER]: 'C'.repeat(88) },
    ...overrides,
  };
}

describe('validateE2EEnvelope', () => {
  test('accepts a well-formed envelope', () => {
    expect(validateE2EEnvelope(validEnvelope())).toBeNull();
  });

  test('accepts multiple recipients up to the limit', () => {
    const boxes = {};
    for (let i = 0; i < E2E_MAX_BOXES; i++) boxes['user-' + i] = 'C'.repeat(88);
    expect(validateE2EEnvelope(validEnvelope({ boxes }))).toBeNull();
  });

  test('rejects non-object, null and undefined envelopes', () => {
    expect(validateE2EEnvelope('nope')).toBe('envelope must be an object');
    expect(validateE2EEnvelope(null)).toBe('envelope must be an object');
    expect(validateE2EEnvelope(undefined)).toBe('envelope must be an object');
  });

  test('rejects wrong version or algorithm', () => {
    expect(validateE2EEnvelope(validEnvelope({ v: 3 }))).toBe('envelope.v must be 1 or 2');
    // v2 without `from`/`sig` is not a valid signed envelope.
    expect(validateE2EEnvelope(validEnvelope({ v: 2 }))).toMatch(/envelope.from/);
    expect(validateE2EEnvelope(validEnvelope({ alg: 'rsa' }))).toBe('envelope.alg must be "x25519-box"');
  });

  test('rejects malformed ephemeral public key', () => {
    expect(validateE2EEnvelope(validEnvelope({ epk: 'A'.repeat(42) }))).toMatch(/epk/);
    expect(validateE2EEnvelope(validEnvelope({ epk: 'A'.repeat(45) }))).toMatch(/epk/);
    expect(validateE2EEnvelope(validEnvelope({ epk: 123 }))).toMatch(/epk/);
  });

  test('rejects malformed nonce', () => {
    expect(validateE2EEnvelope(validEnvelope({ nonce: 'B'.repeat(31) }))).toMatch(/nonce/);
    expect(validateE2EEnvelope(validEnvelope({ nonce: 'B'.repeat(33) }))).toMatch(/nonce/);
    expect(validateE2EEnvelope(validEnvelope({ nonce: null }))).toMatch(/nonce/);
  });

  test('rejects missing, empty or oversized boxes', () => {
    expect(validateE2EEnvelope(validEnvelope({ boxes: null }))).toMatch(/boxes/);
    expect(validateE2EEnvelope(validEnvelope({ boxes: 'str' }))).toMatch(/boxes/);
    expect(validateE2EEnvelope(validEnvelope({ boxes: {} }))).toBe('envelope.boxes must not be empty');

    const tooMany = {};
    for (let i = 0; i < E2E_MAX_BOXES + 1; i++) tooMany['user-' + i] = 'C'.repeat(88);
    expect(validateE2EEnvelope(validEnvelope({ boxes: tooMany }))).toMatch(/exceeds/);

    expect(validateE2EEnvelope(validEnvelope({ boxes: { [SENDER]: '' } }))).toMatch(/32KB/);
    expect(
      validateE2EEnvelope(validEnvelope({ boxes: { [SENDER]: 'C'.repeat(E2E_MAX_BOX_CHARS + 1) } }))
    ).toMatch(/32KB/);
    expect(validateE2EEnvelope(validEnvelope({ boxes: { [SENDER]: 42 } }))).toMatch(/32KB/);
  });

  test('rejects an envelope larger than the total limit', () => {
    // 10 boxes x 32KB stays within per-box limits but exceeds the 256KB total
    const boxes = {};
    for (let i = 0; i < E2E_MAX_BOXES; i++) boxes['user-' + i] = 'C'.repeat(E2E_MAX_BOX_CHARS);
    expect(validateE2EEnvelope(validEnvelope({ boxes }))).toBe('envelope exceeds 256KB');
  });
});

function olmEnvelope(overrides = {}) {
  return {
    v: 1,
    alg: 'olm-v1',
    from: 'key-1.dev:A',
    boxes: { [SENDER]: 'QUJD+/==', 'user-2': 'REVG' },
    types: { [SENDER]: 1, 'user-2': 0 },
    ...overrides,
  };
}

describe('validateE2EEnvelope olm-v1', () => {
  test('accepts a well-formed olm-v1 envelope without epk/nonce', () => {
    expect(validateE2EEnvelope(olmEnvelope())).toBeNull();
  });

  test('x25519-box is still accepted', () => {
    expect(validateE2EEnvelope(validEnvelope())).toBeNull();
  });

  test('rejects missing or malformed from', () => {
    const e = olmEnvelope();
    delete e.from;
    expect(validateE2EEnvelope(e)).toMatch(/from/);
    expect(validateE2EEnvelope(olmEnvelope({ from: '' }))).toMatch(/from/);
    expect(validateE2EEnvelope(olmEnvelope({ from: 'a'.repeat(65) }))).toMatch(/from/);
    expect(validateE2EEnvelope(olmEnvelope({ from: 'bad key!' }))).toMatch(/from/);
    expect(validateE2EEnvelope(olmEnvelope({ from: 5 }))).toMatch(/from/);
    expect(validateE2EEnvelope(olmEnvelope({ from: 'a'.repeat(64) }))).toBeNull();
  });

  test('rejects missing types or types keys that differ from boxes', () => {
    const e = olmEnvelope();
    delete e.types;
    expect(validateE2EEnvelope(e)).toMatch(/types/);
    expect(validateE2EEnvelope(olmEnvelope({ types: [0, 1] }))).toMatch(/types/);
    expect(validateE2EEnvelope(olmEnvelope({ types: { [SENDER]: 1 } }))).toMatch(/match/);
    expect(
      validateE2EEnvelope(olmEnvelope({ types: { [SENDER]: 1, 'user-3': 0 } }))
    ).toMatch(/match/);
    expect(
      validateE2EEnvelope(olmEnvelope({ types: { [SENDER]: 1, 'user-2': 0, 'user-3': 0 } }))
    ).toMatch(/match/);
  });

  test('rejects types values other than integer 0 or 1', () => {
    for (const bad of [2, -1, 1.5, '1', true, null]) {
      expect(validateE2EEnvelope(olmEnvelope({ types: { [SENDER]: bad, 'user-2': 0 } }))).toMatch(
        /must be 0 or 1/
      );
    }
  });

  test('rejects non-base64 characters in boxes', () => {
    expect(validateE2EEnvelope(olmEnvelope({ boxes: { [SENDER]: 'ab c', 'user-2': 'REVG' } }))).toMatch(
      /base64/
    );
    expect(validateE2EEnvelope(olmEnvelope({ boxes: { [SENDER]: 'a-b_', 'user-2': 'REVG' } }))).toMatch(
      /base64/
    );
  });

  test('rejects empty boxes, too many boxes and oversized total', () => {
    expect(validateE2EEnvelope(olmEnvelope({ boxes: {}, types: {} }))).toBe('envelope.boxes must not be empty');
    const boxes = {};
    const types = {};
    for (let i = 0; i < E2E_MAX_BOXES + 1; i++) {
      boxes['user-' + i] = 'QUJD';
      types['user-' + i] = 0;
    }
    expect(validateE2EEnvelope(olmEnvelope({ boxes, types }))).toMatch(/exceeds/);
    const big = {};
    const bigTypes = {};
    for (let i = 0; i < E2E_MAX_BOXES; i++) {
      big['user-' + i] = 'A'.repeat(E2E_MAX_BOX_CHARS);
      bigTypes['user-' + i] = 1;
    }
    expect(validateE2EEnvelope(olmEnvelope({ boxes: big, types: bigTypes }))).toBe('envelope exceeds 256KB');
  });

  test('rejects unknown top-level fields, including epk and nonce', () => {
    expect(validateE2EEnvelope(olmEnvelope({ extra: 1 }))).toBe('envelope has unknown field: extra');
    expect(validateE2EEnvelope(olmEnvelope({ epk: 'A'.repeat(43) }))).toMatch(/unknown field: epk/);
    expect(validateE2EEnvelope(olmEnvelope({ nonce: 'B'.repeat(32) }))).toMatch(/unknown field: nonce/);
  });

  test('x25519-box with a types field is not affected (no whitelist)', () => {
    expect(validateE2EEnvelope(validEnvelope({ types: { [SENDER]: 0 } }))).toBeNull();
  });
});

describe('isE2ERequired (fail-closed default)', () => {
  const { isE2ERequired } = require('../src/utils/e2eEnvelope');

  test('on by default outside tests', () => {
    expect(isE2ERequired({ NODE_ENV: 'production' })).toBe(true);
    expect(isE2ERequired({})).toBe(true);
  });

  test('off under NODE_ENV=test unless explicitly true', () => {
    expect(isE2ERequired({ NODE_ENV: 'test' })).toBe(false);
    expect(isE2ERequired({ NODE_ENV: 'test', E2E_REQUIRED: 'true' })).toBe(true);
  });

  test('explicit false disables it', () => {
    expect(isE2ERequired({ NODE_ENV: 'production', E2E_REQUIRED: 'false' })).toBe(false);
  });
});

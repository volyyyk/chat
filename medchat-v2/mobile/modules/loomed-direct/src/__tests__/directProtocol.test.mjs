import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DIRECT_QR_PREFIX,
  DIRECT_TRANSPORTS,
  encodeUint64BE,
  decodeUint64BE,
  resumeOffsetFor,
  buildDirectQr,
  parseDirectQr,
  directTransportPlan,
  chunkRanges,
} from '../directProtocol.js';

test('uint64 big-endian roundtrip для граничных значений', () => {
  const values = [0, 1, 255, 256, 65535, 4294967295, 4294967296, 1099511627777, Number.MAX_SAFE_INTEGER];
  for (const value of values) {
    const bytes = encodeUint64BE(value);
    assert.equal(bytes.length, 8);
    assert.equal(decodeUint64BE(bytes), value);
  }
  assert.deepEqual(Array.from(encodeUint64BE(1)), [0, 0, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(Array.from(encodeUint64BE(4294967296)), [0, 0, 0, 1, 0, 0, 0, 0]);
});

test('uint64 отклоняет отрицательные, дробные и выход за safe integer', () => {
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => encodeUint64BE(bad), /DIRECT_UINT64_INVALID/);
  }
  assert.throws(() => decodeUint64BE(new Uint8Array(7)), /DIRECT_UINT64_SHORT/);
  // hi = 0x200000 (2^53) выходит за MAX_SAFE_INTEGER
  assert.throws(() => decodeUint64BE(new Uint8Array([0, 0x20, 0, 0, 0, 0, 0, 0])), /DIRECT_UINT64_RANGE/);
});

test('resumeOffsetFor продолжает с уже записанного и начинает заново при переполнении', () => {
  assert.equal(resumeOffsetFor(0, 1000), 0);
  assert.equal(resumeOffsetFor(400, 1000), 400);
  assert.equal(resumeOffsetFor(1000, 1000), 1000);
  assert.equal(resumeOffsetFor(1001, 1000), 0);
  assert.equal(resumeOffsetFor(-5, 1000), 0);
  assert.equal(resumeOffsetFor(400, 0), 0);
  assert.throws(() => resumeOffsetFor(0, -1), /DIRECT_SIZE_INVALID/);
  assert.throws(() => resumeOffsetFor(0, 1.2), /DIRECT_SIZE_INVALID/);
});

test('QR прямой передачи собирается и разбирается без потерь', () => {
  const keyB64 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/A';
  const sha512 = 'a'.repeat(128);
  const qr = buildDirectQr({ keyB64, sha512, size: 1048576 });
  assert.ok(qr.startsWith(DIRECT_QR_PREFIX + '?'));
  assert.deepEqual(parseDirectQr(qr), { keyB64, sha512, size: 1048576 });
  const weirdKey = 'a+b/c=d e+f/g=h i';
  const withPlus = buildDirectQr({ keyB64: weirdKey, sha512, size: 10 });
  assert.equal(parseDirectQr(withPlus).keyB64, weirdKey);
});

test('QR отклоняет чужие схемы, битый хэш и размер', () => {
  const sha512 = 'b'.repeat(128);
  assert.equal(parseDirectQr('medchat-transfer://t/abc#k=xyz'), null);
  assert.equal(parseDirectQr(null), null);
  assert.equal(parseDirectQr(DIRECT_QR_PREFIX + '?k=abcdefghijklmnop&h=short&s=10'), null);
  assert.equal(parseDirectQr(DIRECT_QR_PREFIX + '?k=abcdefghijklmnop&h=' + sha512 + '&s=0'), null);
  assert.equal(parseDirectQr(DIRECT_QR_PREFIX + '?k=abcdefghijklmnop&h=' + sha512 + '&s=1.5'), null);
  assert.throws(() => buildDirectQr({ keyB64: 'short', sha512, size: 10 }), /DIRECT_KEY_INVALID/);
  assert.throws(() => buildDirectQr({ keyB64: 'abcdefghijklmnop', sha512: 'x', size: 10 }), /DIRECT_HASH_INVALID/);
  assert.throws(() => buildDirectQr({ keyB64: 'abcdefghijklmnop', sha512, size: 0 }), /DIRECT_SIZE_INVALID/);
});

test('план транспортов: сначала нативный прямой канал, затем relay', () => {
  assert.deepEqual(
    directTransportPlan({ platform: 'android', wifiDirectSupported: true }),
    [DIRECT_TRANSPORTS.ANDROID, DIRECT_TRANSPORTS.RELAY]
  );
  assert.deepEqual(
    directTransportPlan({ platform: 'android', wifiDirectSupported: false }),
    [DIRECT_TRANSPORTS.RELAY]
  );
  assert.deepEqual(
    directTransportPlan({ platform: 'ios', multipeerSupported: true }),
    [DIRECT_TRANSPORTS.IOS, DIRECT_TRANSPORTS.RELAY]
  );
  assert.deepEqual(
    directTransportPlan({ platform: 'ios', multipeerSupported: false, relayAvailable: false }),
    []
  );
});

test('chunkRanges покрывает файл без пропусков и перекрытий', () => {
  const ranges = chunkRanges(150000, 65536);
  assert.equal(ranges.length, 3);
  let cursor = 0;
  for (const range of ranges) {
    assert.equal(range.offset, cursor);
    cursor += range.length;
  }
  assert.equal(cursor, 150000);
  assert.deepEqual(chunkRanges(0), []);
});

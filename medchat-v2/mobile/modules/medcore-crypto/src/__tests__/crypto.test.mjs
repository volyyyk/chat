// Запуск: node --test src/__tests__/ (из mobile/modules/medcore-crypto)
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToBase64, base64ToBytes, createMedcoreCrypto, MedcoreCryptoError, mapError,
} from '../crypto.js';

test('base64 совпадает с Buffer на длинах 0..70 и всех значениях байта', () => {
  for (let n = 0; n <= 70; n++) {
    const b = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 255);
    const s = bytesToBase64(b);
    assert.equal(s, Buffer.from(b).toString('base64'));
    assert.deepEqual(base64ToBytes(s), b);
  }
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(base64ToBytes(bytesToBase64(all)), all);
});

test('невалидный base64 и не-Uint8Array дают InvalidArgument', () => {
  for (const bad of ['abc', 'ab=c', '!!!!', 'a b=', 5, null]) {
    assert.throws(() => base64ToBytes(bad), (e) => e instanceof MedcoreCryptoError && e.code === 'InvalidArgument');
  }
  assert.throws(() => bytesToBase64('str'), (e) => e.code === 'InvalidArgument');
});

function mockNative(overrides = {}) {
  const calls = [];
  const native = new Proxy({}, {
    get: (_, fn) => async (...args) => {
      calls.push([fn, ...args]);
      if (overrides[fn]) return overrides[fn](...args);
      throw new Error('unexpected ' + String(fn));
    },
  });
  return { native, calls };
}

test('Account/Session: байты уходят base64, результаты декодируются', async () => {
  const { native, calls } = mockNative({
    accountCreate: () => 'acc1',
    accountIdentityKey: () => bytesToBase64(new Uint8Array(32).fill(7)),
    accountOpenOutbound: () => 'ses1',
    sessionEncrypt: () => ({ messageType: 0, bytes: bytesToBase64(Uint8Array.of(1, 2, 3)) }),
    sessionDecrypt: () => bytesToBase64(Uint8Array.of(104, 105)),
    accountAcceptInbound: () => ({ sessionHandle: 'ses2', plaintext: bytesToBase64(Uint8Array.of(9)) }),
    release: () => undefined,
  });
  const { OlmAccount } = createMedcoreCrypto(native);
  const acc = await OlmAccount.create();
  assert.deepEqual(await acc.identityKey(), new Uint8Array(32).fill(7));
  const s = await acc.openOutbound(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
  assert.deepEqual(calls.at(-1), [
    'accountOpenOutbound', 'acc1',
    bytesToBase64(new Uint8Array(32).fill(1)), bytesToBase64(new Uint8Array(32).fill(2)),
  ]);
  assert.deepEqual(await s.encrypt(Uint8Array.of(5)), { messageType: 0, bytes: Uint8Array.of(1, 2, 3) });
  assert.deepEqual(await s.decrypt(1, Uint8Array.of(4)), Uint8Array.of(104, 105));
  assert.deepEqual(calls.at(-1), ['sessionDecrypt', 'ses1', 1, bytesToBase64(Uint8Array.of(4))]);
  const inb = await acc.acceptInbound(new Uint8Array(32), 0, Uint8Array.of(1));
  assert.deepEqual(inb.plaintext, Uint8Array.of(9));
  await inb.session.release();
  assert.deepEqual(calls.at(-1), ['release', 'ses2']);
});

test('маппинг ошибок по e.code', async () => {
  const mk = (code, message = 'boom') => Object.assign(new Error(message), { code });
  for (const code of ['Failed', 'InvalidArgument', 'Aead', 'BadHeader']) {
    const { native } = mockNative({ accountCreate: () => { throw mk(code); } });
    const { OlmAccount } = createMedcoreCrypto(native);
    await assert.rejects(OlmAccount.create(), (e) => e instanceof MedcoreCryptoError && e.code === code && e.message === 'boom');
  }
  assert.equal(mapError(mk('FAILED')).code, 'Failed');
  const u = mapError(mk('ERR_SOMETHING'));
  assert.equal(u.code, 'Unknown');
  assert.equal(u.nativeCode, 'ERR_SOMETHING');
  assert.equal(mapError(new Error('x')).code, 'Unknown');
  assert.equal(mapError('str').message, 'str');
});

test('аргумент не Uint8Array не доходит до натива', async () => {
  const { native, calls } = mockNative({ accountCreate: () => 'a' });
  const { OlmAccount } = createMedcoreCrypto(native);
  await assert.rejects(OlmAccount.fromPickle('p', 'notbytes'), (e) => e.code === 'InvalidArgument');
  assert.equal(calls.length, 0);
});

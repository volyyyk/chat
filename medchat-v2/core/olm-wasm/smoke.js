// Смоук-тест WASM-обёртки Olm в Node: node smoke.js (после сборки pkg-node)
const assert = require('assert');
const { WasmOlmAccount } = require('./pkg-node/medchat_olm_wasm.js');
const enc = new TextEncoder(), dec = new TextDecoder();
const key = new Uint8Array(32).fill(7);

const alice = new WasmOlmAccount();
const bob = new WasmOlmAccount();
const otks = bob.publishOneTimeKeys(2);
assert.strictEqual(otks.length, 64);

const sa = alice.openOutbound(bob.identityKey(), otks.slice(0, 32));
const m1 = sa.encrypt(enc.encode('привет, Боб'));
assert.strictEqual(m1.messageType, 0);

const inb = bob.acceptInbound(alice.identityKey(), m1.messageType, m1.bytes);
assert.strictEqual(dec.decode(inb.plaintext), 'привет, Боб');
const sb = inb.takeSession();

const m2 = sb.encrypt(enc.encode('ответ'));
assert.strictEqual(dec.decode(sa.decrypt(m2.messageType, m2.bytes)), 'ответ');

// pickle аккаунта и сессии
const sa2 = require('./pkg-node/medchat_olm_wasm.js').WasmOlmSession.fromPickle(sa.pickle(key), key);
const m3 = sa2.encrypt(enc.encode('после pickle'));
assert.strictEqual(dec.decode(sb.decrypt(m3.messageType, m3.bytes)), 'после pickle');
assert.deepStrictEqual(WasmOlmAccount.fromPickle(bob.pickle(key), key).identityKey(), bob.identityKey());

// ошибки: неверный ключ pickle, короткий ключ, мусорное сообщение
assert.throws(() => WasmOlmAccount.fromPickle(bob.pickle(key), new Uint8Array(32).fill(9)));
assert.throws(() => alice.openOutbound(new Uint8Array(5), new Uint8Array(32)));
assert.throws(() => sb.decrypt(1, new Uint8Array([1, 2, 3])));
console.log('olm-wasm smoke OK');

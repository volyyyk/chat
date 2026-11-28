#!/usr/bin/env node
/**
 * Node-проверка napi-обёртки Olm (src/node_olm.rs). Прототип.
 * Запуск после сборки с --features napi-bind,serde,olm:
 *   node napi-smoke-olm.js
 */
'use strict';

const assert = require('node:assert');
const core = require('./medchat-core.linux-x64-gnu.node');

const key = Buffer.alloc(32, 7);
const alice = new core.JsOlmAccount();
const bob = new core.JsOlmAccount();
const bundle = bob.publishBundle(2);
assert.strictEqual(bundle.identityKey.length, 32);
assert.strictEqual(bundle.oneTimeKeys.length, 2);

// Alice -> Bob: pre-key сообщение
const sa = core.JsOlmSession.fromPickle(
  alice.openOutbound(bundle.identityKey, bundle.oneTimeKeys[0], key),
  key
);
const first = sa.encrypt(Buffer.from('hello bob'));
assert.strictEqual(first.messageType, 0);
const inbound = bob.acceptInbound(alice.identityKey(), first, key);
assert.strictEqual(inbound.plaintext.toString(), 'hello bob');
const sb = core.JsOlmSession.fromPickle(inbound.session, key);

// Bob -> Alice и обратно, с сохранением/восстановлением сессии
const r = sb.encrypt(Buffer.from('hi alice'));
assert.strictEqual(sa.decrypt(r).toString(), 'hi alice');
const sa2 = core.JsOlmSession.fromPickle(sa.pickle(key), key);
const m2 = sa2.encrypt(Buffer.from('after restore'));
assert.strictEqual(m2.messageType, 1);
assert.strictEqual(sb.decrypt(m2).toString(), 'after restore');

// подделка, повторный OTK, неверный ключ pickle, неверная длина ключа
const bad = sa2.encrypt(Buffer.from('x'));
bad.bytes[bad.bytes.length - 1] ^= 1;
assert.throws(() => sb.decrypt(bad));
assert.throws(() => bob.acceptInbound(alice.identityKey(), first, key));
assert.throws(() => core.JsOlmSession.fromPickle(sb.pickle(key), Buffer.alloc(32, 8)));
assert.throws(() => alice.pickle(Buffer.alloc(5)));
const acc2 = core.JsOlmAccount.fromPickle(bob.pickle(key), key);
assert.ok(acc2.identityKey().equals(bob.identityKey()));

console.log('[napi-smoke-olm] all checks passed');

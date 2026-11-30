#!/usr/bin/env node
/**
 * Node-смоук Double Ratchet (web/src/services/ratchetService.js).
 * Запуск из chat/medchat-v2/web: node scripts/ratchet-smoke.cjs
 *
 * Модуль — ES module, поэтому грузим его динамическим import(); хуки
 * резолвера дописывают ".js" к относительным импортам без расширения
 * (webpack в CRA это делает сам, Node — нет).
 */
"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { registerHooks } = require("node:module");
const nodeCrypto = require("node:crypto");
const nacl = require("tweetnacl");

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !specifier.endsWith(".js")) {
        return nextResolve(specifier + ".js", context);
      }
      throw error;
    }
  },
});

const MODULE_PATH = path.join(__dirname, "..", "src", "services", "ratchetService.js");
const SRC = pathToFileURL(MODULE_PATH).href;

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const fromB64 = (str) => new Uint8Array(Buffer.from(str, "base64"));
const hmac = (key, data) => new Uint8Array(nodeCrypto.createHmac("sha256", key).update(data).digest());
const cat = (...parts) => new Uint8Array(Buffer.concat(parts.map((p) => Buffer.from(p))));

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("PASS " + name);
  } catch (error) {
    failed += 1;
    console.log("FAIL " + name + " — " + (error && error.message ? error.message : error));
    if (error && error.stack && process.env.RATCHET_SMOKE_DEBUG) console.log(error.stack);
  }
}

function expectCode(error, code) {
  assert.ok(error, "ожидалась ошибка " + code);
  assert.equal(error.code, code, "ожидался код " + code + ", получен " + error.code);
}

async function main() {
  const R = await import(SRC);
  const { _internals } = R;

  // Общие identity-ключи участников (X25519, как nacl.box.keyPair).
  const alice = nacl.box.keyPair();
  const bob = nacl.box.keyPair();
  const ss = nacl.scalarMult(alice.secretKey, bob.publicKey);
  assert.deepEqual(Buffer.from(ss), Buffer.from(nacl.scalarMult(bob.secretKey, alice.publicKey)));

  const aliceIdentity = { secretKey: b64(alice.secretKey), publicKey: b64(alice.publicKey) };
  const bobIdentity = { secretKey: b64(bob.secretKey), publicKey: b64(bob.publicKey) };

  const makePair = async (chatId) => {
    const a = await R.ensureSession({
      ss,
      chatId,
      remoteUserId: 2,
      remoteKeyId: "b-9",
      myKeyId: "a-1",
      remoteIdentityPubB64: bobIdentity.publicKey,
    });
    const b = await R.ensureSession({
      ss,
      chatId,
      remoteUserId: 1,
      remoteKeyId: "a-1",
      myKeyId: "b-9",
      remoteIdentityPubB64: aliceIdentity.publicKey,
      myIdentityKeypair: bobIdentity,
    });
    return { a, b };
  };

  await check("1. KDF-векторы совпадают с node:crypto (порядок меток)", async () => {
    const root = new Uint8Array(32).map((_, i) => i);
    const dh = new Uint8Array(32).map((_, i) => 255 - i);
    const ck = new Uint8Array(32).map((_, i) => (i * 7) & 0xff);

    const [root2, chain] = await _internals.kdfRk(root, dh);
    assert.deepEqual(Buffer.from(root2), Buffer.from(hmac(root, cat(dh, [1]))));
    assert.deepEqual(Buffer.from(chain), Buffer.from(hmac(root, cat(dh, [2]))));

    const [nextChain, messageKey] = await _internals.kdfCk(ck);
    assert.deepEqual(Buffer.from(nextChain), Buffer.from(hmac(ck, Buffer.from([1]))));
    assert.deepEqual(Buffer.from(messageKey), Buffer.from(hmac(ck, Buffer.from([2]))));
    assert.notDeepEqual(Buffer.from(nextChain), Buffer.from(messageKey));
  });

  await check("2. Roundtrip: 5 сообщений в обе стороны", async () => {
    const { a, b } = await makePair("smoke-roundtrip");
    const script = [
      [a, b, "m1"],
      [b, a, "r1"],
      [a, b, "m2"],
      [b, a, "r2"],
      [a, b, "m3"],
    ];
    for (const [from, to, text] of script) {
      const msg = await R.ratchetEncrypt(from, text);
      const opened = await R.ratchetDecrypt(to, msg.wireB64);
      assert.equal(opened.plaintextString, text);
    }
  });

  await check("3. Out-of-order: 3-е, затем 1-е и 2-е", async () => {
    const { a, b } = await makePair("smoke-ooo");
    const wires = [];
    for (const text of ["one", "two", "three"]) {
      wires.push((await R.ratchetEncrypt(a, text)).wireB64);
    }
    assert.equal((await R.ratchetDecrypt(b, wires[2])).plaintextString, "three");
    assert.equal((await R.ratchetDecrypt(b, wires[0])).plaintextString, "one");
    assert.equal((await R.ratchetDecrypt(b, wires[1])).plaintextString, "two");
    assert.equal(b.skipped.size, 0, "skipped-store должен опустеть");
  });

  await check("4. Replay отвергается, состояние не меняется", async () => {
    const { a, b } = await makePair("smoke-replay");
    const wire = (await R.ratchetEncrypt(a, "once")).wireB64;
    await R.ratchetDecrypt(b, wire);
    const before = JSON.stringify(_internals.encodeState(b));
    let error = null;
    try {
      await R.ratchetDecrypt(b, wire);
    } catch (e) {
      error = e;
    }
    expectCode(error, "OUT_OF_ORDER");
    assert.equal(JSON.stringify(_internals.encodeState(b)), before);
  });

  await check("5. Tamper: порча байта, состояние цело, следующий шифр открывается", async () => {
    const { a, b } = await makePair("smoke-tamper");
    const msg = await R.ratchetEncrypt(a, "honest-1");
    const tampered = fromB64(msg.wireB64);
    tampered[tampered.length - 1] ^= 0x01;
    const before = JSON.stringify(_internals.encodeState(b));

    let error = null;
    try {
      await R.ratchetDecrypt(b, b64(tampered));
    } catch (e) {
      error = e;
    }
    expectCode(error, "AEAD");
    assert.equal(JSON.stringify(_internals.encodeState(b)), before);

    const next = await R.ratchetEncrypt(a, "honest-2");
    assert.equal((await R.ratchetDecrypt(b, next.wireB64)).plaintextString, "honest-2");
  });

  await check("6. Persistence: saveSession → loadSession, диалог и replay", async () => {
    const { a, b } = await makePair("smoke-persist");
    const wire1 = (await R.ratchetEncrypt(a, "before-save")).wireB64;
    assert.equal((await R.ratchetDecrypt(b, wire1)).plaintextString, "before-save");

    const key = await R.saveSession(b);
    assert.equal(key, R.sessionStorageKey({ chatId: "smoke-persist", remoteUserId: 1, remoteKeyId: "a-1" }));

    const restored = await R.loadSession(key);
    assert.ok(restored, "сессия должна восстановиться");
    assert.equal(restored.sessionKey, key);
    assert.deepEqual(Buffer.from(restored.rootKey), Buffer.from(b.rootKey));

    const wire2 = (await R.ratchetEncrypt(a, "after-save")).wireB64;
    assert.equal((await R.ratchetDecrypt(restored, wire2)).plaintextString, "after-save");

    let error = null;
    try {
      await R.ratchetDecrypt(restored, wire1);
    } catch (e) {
      error = e;
    }
    expectCode(error, "OUT_OF_ORDER");

    const reply = await R.ratchetEncrypt(restored, "reply-after-restore");
    assert.equal((await R.ratchetDecrypt(a, reply.wireB64)).plaintextString, "reply-after-restore");
  });

  await check("7. Роли по keyId, отвечающий не может писать первым", async () => {
    assert.equal(R.roleForKeyIds("a-1", "b-9"), true);
    assert.equal(R.roleForKeyIds("b-9", "a-1"), false);

    const { a, b } = await makePair("smoke-roles");
    const first = await R.ratchetEncrypt(a, "initiator-first");

    let error = null;
    try {
      await R.ratchetEncrypt(b, "responder-first");
    } catch (e) {
      error = e;
    }
    expectCode(error, "NOT_READY");

    assert.equal((await R.ratchetDecrypt(b, first.wireB64)).plaintextString, "initiator-first");
    const reply = await R.ratchetEncrypt(b, "responder-after-inbound");
    assert.equal((await R.ratchetDecrypt(a, reply.wireB64)).plaintextString, "responder-after-inbound");
  });

  await check("8. Wire: header 40, длина 40+12+pt+16, pn/n little-endian", async () => {
    const { a, b } = await makePair("smoke-wire");

    const m0 = await R.ratchetEncrypt(a, "x");
    assert.equal(m0.n, 0);
    assert.equal(m0.pn, 0);
    const w0 = fromB64(m0.wireB64);
    assert.equal(w0.length, 40 + 12 + 1 + 16);
    assert.equal(_internals.HEADER_SIZE, 40);
    assert.equal(_internals.AEAD_NONCE_SIZE, 12);
    assert.equal(_internals.AEAD_TAG_SIZE, 16);

    const m1 = await R.ratchetEncrypt(a, "yy");
    const w1 = fromB64(m1.wireB64);
    assert.equal(w1.length, 40 + 12 + 2 + 16);
    const view = new DataView(w1.buffer, w1.byteOffset, w1.byteLength);
    assert.equal(view.getUint32(32, true), 0, "pn m1");
    assert.equal(view.getUint32(36, true), 1, "n m1");
    assert.deepEqual(Buffer.from(w1.slice(0, 32)), Buffer.from(fromB64(m1.dh)));
    const parsed = _internals.parseWire(w1);
    assert.equal(parsed.n, 1);
    assert.equal(parsed.pn, 0);

    await R.ratchetDecrypt(b, m0.wireB64);
    await R.ratchetDecrypt(b, m1.wireB64);
    const reply = await R.ratchetEncrypt(b, "r");
    await R.ratchetDecrypt(a, reply.wireB64);

    const m2 = await R.ratchetEncrypt(a, "zzz");
    assert.equal(m2.pn, 2, "pn = счётчик до ratchet-шага");
    assert.equal(m2.n, 0, "n сброшен после ratchet-шага");
    const w2 = fromB64(m2.wireB64);
    const view2 = new DataView(w2.buffer, w2.byteOffset, w2.byteLength);
    assert.equal(view2.getUint32(32, true), 2);
    assert.equal(view2.getUint32(36, true), 0);
    assert.equal((await R.ratchetDecrypt(b, m2.wireB64)).plaintextString, "zzz");
  });

  console.log("");
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("FAIL fatal —", error && error.stack ? error.stack : error);
  process.exit(1);
});

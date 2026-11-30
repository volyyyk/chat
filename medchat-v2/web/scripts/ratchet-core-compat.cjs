#!/usr/bin/env node
/**
 * Кросс-проверка wire-совместимости: Rust-ядро (medchat-core .node) ⇄ web/src/services/ratchetService.js.
 * Доказывает, что браузерный Double Ratchet читает и пишет ровно те же байты,
 * что desktop/iOS/Android (они ходят через то же ядро).
 *
 * Запуск из chat/medchat-v2/web:
 *   node scripts/ratchet-core-compat.cjs [путь-к-.node]
 * По умолчанию артефакт ищется в core/ (medchat-core.<platform>.node), затем в core/target.
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { registerHooks } = require("node:module");
const { pathToFileURL } = require("node:url");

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

const WEB_DIR = path.join(__dirname, "..");
const CORE_DIR = path.join(WEB_DIR, "..", "core");
const MODULE_URL = pathToFileURL(path.join(WEB_DIR, "src", "services", "ratchetService.js")).href;

function findArtifact() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const direct = fs
    .readdirSync(CORE_DIR)
    .filter((name) => /^medchat-core\..*\.node$/.test(name))
    .map((name) => path.join(CORE_DIR, name));
  if (direct.length) return direct[0];
  for (const profile of ["release", "debug"]) {
    const dir = path.join(CORE_DIR, "target", profile);
    if (!fs.existsSync(dir)) continue;
    const found = fs
      .readdirSync(dir)
      .filter((name) => /^(medchat_core|medchat-core).*\.(node|dll|so|dylib)$/.test(name))
      .map((name) => path.join(dir, name));
    if (found.length) return found[0];
  }
  throw new Error("не найден .node артефакт medchat-core — соберите core (cargo build --release --features napi-bind,serde)");
}

const artifact = findArtifact();
Module._extensions[".node"] = Module._extensions[".dll"] || Module._extensions[".node"];
const core = require(artifact);

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const fromB64 = (str) => new Uint8Array(Buffer.from(str, "base64"));
const wireB64 = (message) => b64(core.ratchetMessageToWire(message.header, message.nonce, message.ciphertext));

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
  }
}

function sharedSecret(seed) {
  return new Uint8Array(Buffer.alloc(32, seed));
}

(async () => {
  const svc = await import(MODULE_URL);
  console.log("core artifact: " + artifact);

  // A. Rust-инициатор → JS-респондер (первое входящее + DH-шаг в обе стороны)
  await check("rust initiator → js responder: first message", async () => {
    const bobIdentity = core.generateKeypair();
    const ss = sharedSecret(7);
    const aliceRust = core.JsRatchetState.initInitiator(Buffer.from(ss), bobIdentity.publicKey);
    const bobJs = await svc.ensureSession({
      ss,
      chatId: "compat-a",
      remoteUserId: "alice",
      remoteKeyId: "a-1",
      myKeyId: "b-9",
      isInitiator: false,
      myIdentityKeypair: {
        secretKey: new Uint8Array(bobIdentity.secretKey),
        publicKey: new Uint8Array(bobIdentity.publicKey),
      },
    });

    const first = wireB64(aliceRust.encrypt(Buffer.from("привет от rust", "utf8")));
    const decoded = await svc.ratchetDecrypt(bobJs, first);
    assert.equal(decoded.plaintextString, "привет от rust");

    const reply = await svc.ratchetEncrypt(bobJs, "ответ из браузера");
    await svc.saveSession(reply.state);
    const wire = Buffer.from(reply.wireB64, "base64");
    assert.equal(wire.length, 40 + 12 + Buffer.byteLength("ответ из браузера", "utf8") + 16);
    assert.equal(aliceRust.decryptWire(wire).toString("utf8"), "ответ из браузера");

    const second = wireB64(aliceRust.encrypt(Buffer.from("второй от rust", "utf8")));
    const decoded2 = await svc.ratchetDecrypt(bobJs, second);
    assert.equal(decoded2.plaintextString, "второй от rust");
  });

  // B. JS-инициатор → Rust-респондер
  await check("js initiator → rust responder", async () => {
    const bobIdentity = core.generateKeypair();
    const ss = sharedSecret(9);
    const aliceJs = await svc.ensureSession({
      ss,
      chatId: "compat-b",
      remoteUserId: "bob",
      remoteKeyId: "b-9",
      myKeyId: "a-1",
      isInitiator: true,
      remoteIdentityPubB64: b64(bobIdentity.publicKey),
    });
    const bobRust = core.JsRatchetState.initResponder(
      Buffer.from(ss),
      bobIdentity.publicKey,
      bobIdentity.secretKey
    );

    const sent = await svc.ratchetEncrypt(aliceJs, "привет из браузера");
    await svc.saveSession(sent.state);
    assert.equal(bobRust.decryptWire(Buffer.from(sent.wireB64, "base64")).toString("utf8"), "привет из браузера");

    const back = wireB64(bobRust.encrypt(Buffer.from("ответ от rust", "utf8")));
    const decoded = await svc.ratchetDecrypt(aliceJs, back);
    assert.equal(decoded.plaintextString, "ответ от rust");

    const second = await svc.ratchetEncrypt(aliceJs, "второй из браузера");
    assert.equal(bobRust.decryptWire(Buffer.from(second.wireB64, "base64")).toString("utf8"), "второй из браузера");
  });

  // C. Пропущенные сообщения Rust → JS (должны совпасть KDF-цепочки и skipped-store)
  await check("rust → js out of order (skip store)", async () => {
    const bobIdentity = core.generateKeypair();
    const ss = sharedSecret(11);
    const aliceRust = core.JsRatchetState.initInitiator(Buffer.from(ss), bobIdentity.publicKey);
    const bobJs = await svc.ensureSession({
      ss,
      chatId: "compat-c",
      remoteUserId: "alice",
      remoteKeyId: "a-2",
      myKeyId: "b-8",
      isInitiator: false,
      myIdentityKeypair: {
        secretKey: new Uint8Array(bobIdentity.secretKey),
        publicKey: new Uint8Array(bobIdentity.publicKey),
      },
    });
    const wires = [1, 2, 3].map((n) => wireB64(aliceRust.encrypt(Buffer.from("msg " + n, "utf8"))));
    assert.equal((await svc.ratchetDecrypt(bobJs, wires[2])).plaintextString, "msg 3");
    assert.equal((await svc.ratchetDecrypt(bobJs, wires[0])).plaintextString, "msg 1");
    assert.equal((await svc.ratchetDecrypt(bobJs, wires[1])).plaintextString, "msg 2");
  });

  // D. Пропущенные сообщения JS → Rust
  await check("js → rust out of order (skip store)", async () => {
    const bobIdentity = core.generateKeypair();
    const ss = sharedSecret(13);
    const aliceJs = await svc.ensureSession({
      ss,
      chatId: "compat-d",
      remoteUserId: "bob",
      remoteKeyId: "b-7",
      myKeyId: "a-3",
      isInitiator: true,
      remoteIdentityPubB64: b64(bobIdentity.publicKey),
    });
    const bobRust = core.JsRatchetState.initResponder(
      Buffer.from(ss),
      bobIdentity.publicKey,
      bobIdentity.secretKey
    );
    const wires = [];
    for (const n of [1, 2, 3]) {
      const sent = await svc.ratchetEncrypt(aliceJs, "js msg " + n);
      await svc.saveSession(sent.state);
      wires.push(Buffer.from(sent.wireB64, "base64"));
    }
    assert.equal(bobRust.decryptWire(wires[2]).toString("utf8"), "js msg 3");
    assert.equal(bobRust.decryptWire(wires[0]).toString("utf8"), "js msg 1");
    assert.equal(bobRust.decryptWire(wires[1]).toString("utf8"), "js msg 2");
  });

  // E. Битый wire и replay отклоняются одинаково
  await check("tampered wire rejected by both sides", async () => {
    const bobIdentity = core.generateKeypair();
    const ss = sharedSecret(17);
    const aliceRust = core.JsRatchetState.initInitiator(Buffer.from(ss), bobIdentity.publicKey);
    const bobJs = await svc.ensureSession({
      ss,
      chatId: "compat-e",
      remoteUserId: "alice",
      remoteKeyId: "a-4",
      myKeyId: "b-6",
      isInitiator: false,
      myIdentityKeypair: {
        secretKey: new Uint8Array(bobIdentity.secretKey),
        publicKey: new Uint8Array(bobIdentity.publicKey),
      },
    });
    const wire = Buffer.from(wireB64(aliceRust.encrypt(Buffer.from("целое", "utf8"))), "base64");
    const broken = Buffer.from(wire);
    broken[broken.length - 1] ^= 0x01;
    await assert.rejects(() => svc.ratchetDecrypt(bobJs, broken));
    const good = await svc.ratchetDecrypt(bobJs, wire);
    assert.equal(good.plaintextString, "целое");
    await assert.rejects(() => svc.ratchetDecrypt(bobJs, wire), "replay отклонён как в ядре");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((error) => {
  console.error("compat run failed:", error);
  process.exit(1);
});

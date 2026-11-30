// Запуск: node --test src/services/olmCrypto.test.mjs (из medchat-v2/web)
import test from "node:test";
import assert from "node:assert/strict";
import { createOlmCrypto, chooseAlg, initOlm } from "./olmCrypto.js";

const wasm = await initOlm();
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const CHAT = "33333333-3333-4333-8333-333333333333";

// Фейковый сервер: identity + OTK, claim выдаёт ключ один раз.
function fakeServer() {
  const devices = new Map(); // "user|keyId" -> {identityKey, otks:[{key, claimed}]}
  const claimed = [];
  const claimRequests = [];
  const claimReceipts = new Map();
  const server = {
    claimed,
    claimRequests,
    dropClaimResponseOnce: false,
    devices,
    apiFor(userId) {
      return {
        async get(path) {
          const m = path.match(/^\/api\/keys\/olm\/([^/]+)\/otk-count$/);
          if (!m) throw new Error("unexpected " + path);
          const d = devices.get(userId + "|" + decodeURIComponent(m[1]));
          if (!d) throw Object.assign(new Error("Olm device not found"), { status: 404 });
          return { data: { keyId: m[1], availableOneTimeKeys: d.otks.filter((o) => !o.claimed).length } };
        },
        async post(path, body) {
          if (path === "/api/keys/olm") {
            const id = userId + "|" + body.keyId;
            const d = devices.get(id) || { identityKey: body.identityKey, otks: [] };
            d.identityKey = body.identityKey;
            for (const k of body.oneTimeKeys) {
              if (!d.otks.some((o) => o.key === k)) d.otks.push({ key: k, claimed: false });
            }
            devices.set(id, d);
            return { data: { keyId: body.keyId, availableOneTimeKeys: d.otks.filter((o) => !o.claimed).length } };
          }
          const m = path.match(/^\/api\/chats\/([^/]+)\/olm-claim$/);
          if (m) {
            const d = devices.get(body.userId + "|" + body.keyId);
            if (!d) throw Object.assign(new Error("Olm device not found"), { status: 404 });
            if (!/^[0-9a-f]{32}$/.test(body.claimId || "")) throw new Error("claimId is required");
            claimRequests.push({ ...body });
            const receiptKey = body.userId + "|" + body.keyId + "|" + body.claimId;
            let receipt = claimReceipts.get(receiptKey);
            if (!receipt) {
              const o = d.otks.find((x) => !x.claimed);
              if (!o) throw Object.assign(new Error("No one-time keys left"), { status: 409 });
              o.claimed = true;
              claimed.push(o.key);
              receipt = { userId: body.userId, keyId: body.keyId, claimId: body.claimId, identityKey: d.identityKey, oneTimeKey: o.key };
              claimReceipts.set(receiptKey, receipt);
            }
            if (server.dropClaimResponseOnce) {
              server.dropClaimResponseOnce = false;
              throw new Error("simulated response loss after claim commit");
            }
            return { data: structuredClone(receipt) };
          }
          throw new Error("unexpected " + path);
        },
      };
    },
  };
  return server;
}

function memStore(initial) {
  const m = new Map(initial ? JSON.parse(initial) : []);
  return {
    async get(k) {
      return m.has(k) ? structuredClone(m.get(k)) : undefined;
    },
    async put(k, v) {
      m.set(k, structuredClone(v));
    },
    async delete(k) {
      m.delete(k);
    },
    dump: () => JSON.stringify([...m]),
  };
}

async function setup() {
  const server = fakeServer();
  const mk = (uid, store = memStore()) => ({
    uid,
    store,
    crypto: createOlmCrypto({ api: server.apiFor(uid), store, wasm }),
  });
  const alice = mk(ALICE);
  const bob = mk(BOB);
  const aDev = await alice.crypto.ensureOlmDevice(ALICE);
  const bDev = await bob.crypto.ensureOlmDevice(BOB);
  alice.dev = aDev;
  bob.dev = bDev;
  return { server, alice, bob };
}

const partsFor = (...ps) => ps.map((p) => ({ userId: p.uid, keyId: p.dev.keyId, identityKey: p.dev.identityKey }));

async function send(from, to, text, opts = {}) {
  const env = await from.crypto.encryptOlm(text, {
    chatId: CHAT,
    myUserId: from.uid,
    participants: partsFor(from, to),
  });
  return env;
}
const recv = (to, from, env) =>
  to.crypto.decryptOlm(env, { myUserId: to.uid, senderUserId: from.uid, senderIdentityKey: from.dev.identityKey });

test("ensureOlmDevice загружает identity и 50 OTK, повторный вызов идемпотентен", async () => {
  const { server, alice } = await setup();
  const d = server.devices.get(ALICE + "|" + alice.dev.keyId);
  assert.equal(d.otks.length, 50);
  await alice.crypto.ensureOlmDevice(ALICE);
  assert.equal(d.otks.length, 50);
});

test("Alice -> Bob (type 0), Bob -> Alice (type 1)", async () => {
  const { alice, bob } = await setup();
  const e1 = await send(alice, bob, "привет, Боб");
  assert.equal(e1.alg, "olm-v1");
  assert.equal(e1.from, alice.dev.keyId);
  assert.equal(e1.types[BOB], 0);
  assert.deepEqual(Object.keys(e1.boxes).sort(), [ALICE, BOB].sort());
  assert.equal(await recv(bob, alice, e1), "привет, Боб");

  const e2 = await send(bob, alice, "ответ");
  assert.equal(e2.types[ALICE], 1);
  assert.equal(await recv(alice, bob, e2), "ответ");
});

test("20 сообщений подряд в разном порядке", async () => {
  const { alice, bob } = await setup();
  assert.equal(await recv(bob, alice, await send(alice, bob, "init")), "init");
  assert.equal(await recv(alice, bob, await send(bob, alice, "init-reply")), "init-reply");
  const out = [];
  for (let i = 0; i < 20; i++) {
    const [s, r] = i % 3 === 0 ? [bob, alice] : [alice, bob];
    out.push({ s, r, text: "msg " + i + " ✓", env: await send(s, r, "msg " + i + " ✓") });
  }
  for (const m of out) assert.equal(await recv(m.r, m.s, m.env), m.text);
});

test("перезапуск: store сериализуется, сессия продолжается из pickle", async () => {
  const server = fakeServer();
  const mkA = (store) => ({ uid: ALICE, store, crypto: createOlmCrypto({ api: server.apiFor(ALICE), store, wasm }) });
  const mkB = (store) => ({ uid: BOB, store, crypto: createOlmCrypto({ api: server.apiFor(BOB), store, wasm }) });
  let alice = mkA(memStore());
  let bob = mkB(memStore());
  alice.dev = await alice.crypto.ensureOlmDevice(ALICE);
  bob.dev = await bob.crypto.ensureOlmDevice(BOB);
  assert.equal(await recv(bob, alice, await send(alice, bob, "до рестарта")), "до рестарта");
  assert.equal(await recv(alice, bob, await send(bob, alice, "ответ до")), "ответ до");

  const aDump = alice.store.dump();
  const bDump = bob.store.dump();
  const aDev = alice.dev;
  const bDev = bob.dev;
  alice = mkA(memStore(aDump));
  bob = mkB(memStore(bDump));
  alice.dev = aDev;
  bob.dev = bDev;
  const again = await alice.crypto.ensureOlmDevice(ALICE);
  assert.equal(again.keyId, aDev.keyId);

  const env = await send(alice, bob, "после рестарта");
  assert.equal(env.types[BOB], 1, "сессия должна продолжиться, а не начаться заново");
  assert.equal(await recv(bob, alice, env), "после рестарта");
  assert.equal(await recv(alice, bob, await send(bob, alice, "и обратно")), "и обратно");
});

test("self-box читается отправителем, чужое устройство получает null", async () => {
  const { server, alice, bob } = await setup();
  const env = await send(alice, bob, "для себя");
  assert.equal(await recv(alice, alice, env), "для себя");
  // второе устройство Alice (другой store и keyId) бокс не читает
  const store2 = memStore();
  const alice2 = { uid: ALICE, store: store2, crypto: createOlmCrypto({ api: server.apiFor(ALICE), store: store2, wasm }) };
  alice2.dev = await alice2.crypto.ensureOlmDevice(ALICE);
  assert.notEqual(alice2.dev.keyId, alice.dev.keyId);
  assert.equal(await recv(alice2, alice, env), null);
});

test("OTK не переиспользуется: каждый claim выдаёт новый ключ", async () => {
  const { server, alice, bob } = await setup();
  const carolId = "44444444-4444-4444-8444-444444444444";
  const carol = { uid: carolId, store: memStore() };
  carol.crypto = createOlmCrypto({ api: server.apiFor(carolId), store: carol.store, wasm });
  carol.dev = await carol.crypto.ensureOlmDevice(carolId);
  await send(alice, bob, "1");
  await send(carol, bob, "2");
  assert.equal(server.claimed.length, 2);
  assert.equal(new Set(server.claimed).size, 2);
  // повторная отправка Alice -> Bob использует сессию, а не новый OTK
  await send(alice, bob, "3");
  assert.equal(server.claimed.length, 2);
});

test("при остатке < 20 OTK докладываются", async () => {
  const { server, alice, bob } = await setup();
  const d = server.devices.get(BOB + "|" + bob.dev.keyId);
  // Bob получает 31 pre-key от разных отправителей
  for (let i = 0; i < 31; i++) {
    const id = "55555555-5555-4555-8555-" + String(i).padStart(12, "0");
    const peer = { uid: id, store: memStore() };
    peer.crypto = createOlmCrypto({ api: server.apiFor(id), store: peer.store, wasm });
    peer.dev = await peer.crypto.ensureOlmDevice(id);
    const env = await peer.crypto.encryptOlm("x", {
      chatId: CHAT,
      myUserId: id,
      participants: [{ userId: id, keyId: peer.dev.keyId, identityKey: peer.dev.identityKey }, ...partsFor(bob)],
    });
    assert.equal(await recv(bob, peer, env), "x");
  }
  assert.equal(d.otks.length, 50);
  const dev = await bob.crypto.ensureOlmDevice(BOB);
  assert.equal(d.otks.length, 100);
  assert.ok(dev.availableOneTimeKeys >= 20);
  void alice;
});

test("chooseAlg", () => {
  const k = (userId, algorithm, extra = {}) => ({ userId, keyId: "k-" + userId, algorithm, ...extra });
  assert.equal(chooseAlg([k("a", "olm-v1"), k("b", "olm-v1")]), "olm-v1");
  assert.equal(chooseAlg([k("a", "olm-v1"), k("b", "x25519-box")]), "x25519-box");
  assert.equal(chooseAlg([k("a", "olm-v1"), k("b", "olm-v1", { isActive: false })]), "x25519-box");
  assert.equal(chooseAlg([k("a", "olm-v1")], ["a", "b"]), "x25519-box");
  assert.equal(chooseAlg([]), "x25519-box");
  assert.equal(chooseAlg(null), "x25519-box");
});

test("повреждённый бокс -> ошибка", async () => {
  const { alice, bob } = await setup();
  const env = await send(alice, bob, "секрет");
  const bad = structuredClone(env);
  const raw = Buffer.from(bad.boxes[BOB], "base64");
  raw[raw.length - 3] ^= 0xff;
  bad.boxes[BOB] = raw.toString("base64");
  await assert.rejects(() => recv(bob, alice, bad));
  // оригинал по-прежнему читается: неудачная расшифровка не сломала сессию
  assert.equal(await recv(bob, alice, env), "секрет");

  const env2 = await send(alice, bob, "self");
  const badSelf = structuredClone(env2);
  const s = Buffer.from(badSelf.boxes[ALICE], "base64");
  s[s.length - 1] ^= 0x01;
  badSelf.boxes[ALICE] = s.toString("base64");
  await assert.rejects(() => recv(alice, alice, badSelf));
});

test("lost olm-claim response retries with the same claimId and OTK", async () => {
  const { server, alice, bob } = await setup();
  server.dropClaimResponseOnce = true;
  const opts = { chatId: CHAT, myUserId: ALICE, participants: partsFor(alice, bob) };
  await assert.rejects(() => alice.crypto.encryptOlm("first", opts), /response loss/);
  const env = await alice.crypto.encryptOlm("retry", opts);
  assert.equal(server.claimed.length, 1);
  assert.equal(server.claimRequests.length, 2);
  assert.equal(server.claimRequests[0].claimId, server.claimRequests[1].claimId);
  assert.equal(await recv(bob, alice, env), "retry");
});

test("missing device record with its marker never generates a replacement identity", async () => {
  const { alice } = await setup();
  const original = alice.dev.keyId;
  await alice.store.delete("olm.device." + ALICE);
  await assert.rejects(() => alice.crypto.ensureOlmDevice(ALICE), /initialization marker remains/);
  assert.equal(await alice.store.get("olm.device." + ALICE), undefined);
  assert.ok(original);
});

test("чужой userId и неверный формат -> null", async () => {
  const { alice, bob } = await setup();
  const env = await send(alice, bob, "x");
  const stranger = "99999999-9999-4999-8999-999999999999";
  assert.equal(
    await bob.crypto.decryptOlm(env, { myUserId: stranger, senderUserId: ALICE, senderIdentityKey: alice.dev.identityKey }),
    null
  );
  assert.equal(await recv(bob, alice, { v: 1, alg: "x25519-box", boxes: {} }), null);
  assert.equal(await recv(bob, alice, null), null);
  assert.equal(await recv(bob, alice, { ...env, types: { [BOB]: 7 } }), null);
});

test("type 1 без сессии -> null", async () => {
  const { alice, bob } = await setup();
  await recv(bob, alice, await send(alice, bob, "init"));
  const reply = await send(bob, alice, "r");
  // Alice с чистым store (потеряла сессию) получает type 1... сессии нет
  const store = memStore();
  const fresh = { uid: ALICE, store, crypto: createOlmCrypto({ api: fakeServer().apiFor(ALICE), store, wasm }) };
  fresh.dev = await fresh.crypto.ensureOlmDevice(ALICE);
  reply.boxes[ALICE] = reply.boxes[ALICE];
  assert.equal(await recv(fresh, bob, reply), null);
});

test("смена identity key собеседника отклоняется", async () => {
  const { alice, bob } = await setup();
  await send(alice, bob, "1");
  const parts = partsFor(alice, bob).map((p) => (p.userId === BOB ? { ...p, identityKey: alice.dev.identityKey } : p));
  await assert.rejects(() =>
    alice.crypto.encryptOlm("2", { chatId: CHAT, myUserId: ALICE, participants: parts })
  );
});

test("messageId: повторная расшифровка берётся из кеша, в том числе после перезапуска", async () => {
  const { alice, bob } = await setup();
  const env = await send(alice, bob, "один раз");
  const opts = { myUserId: BOB, senderUserId: ALICE, senderIdentityKey: alice.dev.identityKey, messageId: "m-1" };
  assert.equal(await bob.crypto.decryptOlm(env, opts), "один раз");
  assert.equal(await bob.crypto.decryptOlm(env, opts), "один раз");
  const bob2 = createOlmCrypto({ api: { post: async () => { throw new Error("no net"); } }, store: bob.store, wasm });
  assert.equal(await bob2.decryptOlm(env, opts), "один раз");
  // без messageId второй раз расшифровать нельзя
  const env2 = await send(alice, bob, "второе");
  const o2 = { myUserId: BOB, senderUserId: ALICE, senderIdentityKey: alice.dev.identityKey };
  assert.equal(await bob.crypto.decryptOlm(env2, o2), "второе");
  await assert.rejects(() => bob.crypto.decryptOlm(env2, o2));
});

test("пополнение OTK по реальному остатку сервера (claim без сообщения)", async () => {
  const server = fakeServer();
  const store = memStore();
  const api = server.apiFor(ALICE);
  const crypto = createOlmCrypto({ api, store, wasm });
  const dev = await crypto.ensureOlmDevice(ALICE);
  // собеседники забрали почти все ключи, сообщений не было
  const d = server.devices.get(ALICE + "|" + dev.keyId);
  d.otks.slice(0, 40).forEach((o) => (o.claimed = true));
  const again = await createOlmCrypto({ api, store, wasm }).ensureOlmDevice(ALICE);
  assert.ok(again.availableOneTimeKeys >= 50, "ожидали пополнение, есть " + again.availableOneTimeKeys);
  assert.equal(d.otks.filter((o) => !o.claimed).length, again.availableOneTimeKeys);
});

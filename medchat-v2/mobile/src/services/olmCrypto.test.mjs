// Запуск: node --test src/services/olmCrypto.test.mjs (из medchat-v2/mobile)
// Нативный medcore-crypto заменён моком: проверяется только JS-логика
// (конверт, выбор алгоритма, кеш, fallback), не настоящая криптография Olm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOlmCrypto, createOlmProvider, chooseAlg, planEncryption, olmFlag } from './olmCrypto.js';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CHAT = '33333333-3333-4333-8333-333333333333';
const utf8 = { encode: (s) => new TextEncoder().encode(s), decode: (b) => new TextDecoder('utf-8', { fatal: true }).decode(b) };

// Мок Olm: "шифрование" = префикс с identity получателя; ratchet: каждое сообщение
// можно расшифровать один раз (повтор бросает), как настоящий Olm.
function fakeMedcore() {
  let counter = 0;
  const accounts = new Map(); // identity(hex) -> account
  const hex = (u8) => Buffer.from(u8).toString('hex');
  class Session {
    constructor(peerIdentity, myIdentity) { this.peer = peerIdentity; this.me = myIdentity; this.seen = new Set(); this.sent = 0; }
    async encrypt(pt) {
      const type = this.sent++ === 0 && this.outbound ? 0 : 1;
      const body = Buffer.concat([Buffer.from(this.me), Buffer.from(String(++counter).padStart(8, '0')), Buffer.from(pt)]);
      return { messageType: type, bytes: new Uint8Array(body) };
    }
    async decrypt(type, bytes) {
      const id = Buffer.from(bytes).subarray(32, 40).toString();
      if (this.seen.has(id)) throw new Error('already decrypted');
      this.seen.add(id);
      return new Uint8Array(Buffer.from(bytes).subarray(40));
    }
    async pickle() { return JSON.stringify({ peer: hex(this.peer), me: hex(this.me), seen: [...this.seen], sent: this.sent }); }
    async release() {}
  }
  class OlmAccount {
    constructor() { this.id = new Uint8Array(32).fill((accounts.size + 1) & 255); this.n = 0; this.used = new Set(); accounts.set(hex(this.id), this); }
    static async create() { return new OlmAccount(); }
    static async fromPickle(p) { return accounts.get(JSON.parse(p).id); }
    async identityKey() { return this.id; }
    async publishOneTimeKeys(n) { const out = new Uint8Array(n * 32); for (let i = 0; i < out.length; i++) out[i] = (this.id[0] * 7 + i) & 255; return out; }
    async openOutbound(theirIdentity) { const s = new Session(theirIdentity, this.id); s.outbound = true; return s; }
    async acceptInbound(theirIdentity, type, bytes) {
      // как настоящий Olm: одноразовый ключ расходуется, повторный pre-key отвергается
      const mid = Buffer.from(bytes).subarray(32, 40).toString();
      if (this.used.has(mid)) throw new Error('one-time key already used');
      this.used.add(mid);
      const s = new Session(theirIdentity, this.id);
      const plaintext = await s.decrypt(type, bytes);
      return { session: s, plaintext };
    }
    async pickle() { return JSON.stringify({ id: hex(this.id), n: this.n }); }
    async release() {}
  }
  // fromPickle принимает {id: hex}
  OlmAccount.fromPickle = async (p) => accounts.get(JSON.parse(p).id);
  const SessionStatic = { fromPickle: async (p) => { const o = JSON.parse(p); const s = new Session(Buffer.from(o.peer, 'hex'), Buffer.from(o.me, 'hex')); o.seen.forEach((x) => s.seen.add(x)); s.sent = o.sent; return s; } };
  const OlmSession = Object.assign(function () {}, SessionStatic);
  return { OlmAccount, OlmSession };
}

function memStore() {
  const m = new Map();
  return { m, get: async (k) => m.get(k), put: async (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); }, delete: async (k) => { m.delete(k); } };
}
function memSecrets() {
  const m = new Map();
  return { m, get: async (u) => m.get(u) || null, put: async (u, v) => { m.set(u, v); }, delete: async (u) => { m.delete(u); } };
}

function fakeServer() {
  const devices = new Map();
  const claimed = [];
  const posts = [];
  const claimRequests = [];
  const receipts = new Map();
  const server = {
    devices, claimed, posts, claimRequests, dropClaimResponseOnce: false,
    apiFor() {
      return {
        post: async (path, body) => {
          posts.push({ path, body });
          if (path === '/api/keys/olm') {
            devices.set(body.keyId, { identityKey: body.identityKey, otks: [...body.oneTimeKeys] });
            return { data: { keyId: body.keyId, availableOneTimeKeys: body.oneTimeKeys.length } };
          }
          if (path.endsWith('/olm-claim')) {
            const d = devices.get(body.keyId);
            if (!/^[0-9a-f]{32}$/.test(body.claimId || '')) throw new Error('claimId required');
            claimRequests.push({ ...body });
            const receiptKey = body.userId + '|' + body.keyId + '|' + body.claimId;
            let receipt = receipts.get(receiptKey);
            if (!receipt) {
              const oneTimeKey = d.otks.shift();
              if (!oneTimeKey) throw new Error('no OTK');
              claimed.push(body.keyId);
              receipt = { userId: body.userId, keyId: body.keyId, claimId: body.claimId, identityKey: d.identityKey, oneTimeKey };
              receipts.set(receiptKey, receipt);
            }
            if (server.dropClaimResponseOnce) {
              server.dropClaimResponseOnce = false;
              throw new Error('simulated response loss after claim commit');
            }
            return { data: structuredClone(receipt) };
          }
          throw new Error('unexpected ' + path);
        },
      };
    },
  };
  return server;
}

function client(server, userId) {
  const store = memStore();
  const secrets = memSecrets();
  const olm = createOlmCrypto({ api: server.apiFor(), store, secrets, medcore: fakeMedcore(), utf8 });
  return { olm, store, secrets, userId };
}

// Общий мок на два клиента, чтобы аккаунты видели друг друга
function pair() {
  const server = fakeServer();
  const medcore = fakeMedcore();
  const mk = (userId) => {
    const store = memStore();
    const secrets = memSecrets();
    return { store, secrets, userId, olm: createOlmCrypto({ api: server.apiFor(), store, secrets, medcore, utf8 }) };
  };
  return { server, a: mk(ALICE), b: mk(BOB) };
}

test('chooseAlg: olm-v1 только если у всех участников активный olm-ключ и все их ключи с одного устройства', () => {
  const ol = (u, deviceName) => ({ userId: u, keyId: 'k' + u, algorithm: 'olm-v1', ...(deviceName ? { deviceName } : {}) });
  const x = (u, deviceName) => ({ userId: u, keyId: 'x' + u, algorithm: 'x25519-box', ...(deviceName ? { deviceName } : {}) });
  assert.equal(chooseAlg([ol('a'), ol('b')], ['a', 'b']), 'olm-v1');
  assert.equal(chooseAlg([ol('a'), x('b')], ['a', 'b']), 'x25519-box');
  assert.equal(chooseAlg([ol('a')], ['a', 'b']), 'x25519-box');
  assert.equal(chooseAlg([ol('a'), { ...ol('b'), isActive: false }], ['a', 'b']), 'x25519-box');
  // второй активный ключ участника — другое устройство или устройство не указано -> x25519-box
  assert.equal(chooseAlg([ol('a'), ol('b'), x('b')], ['a', 'b']), 'x25519-box');
  assert.equal(chooseAlg([ol('a', 'web'), ol('b', 'web'), x('b', 'android')], ['a', 'b']), 'x25519-box');
  // olm- и x25519-ключ одного устройства -> olm-v1
  assert.equal(chooseAlg([ol('a', 'web'), ol('b', 'web'), x('a', 'web'), x('b', 'web')], ['a', 'b']), 'olm-v1');
  // неактивный ключ другого устройства не мешает
  assert.equal(chooseAlg([ol('a', 'web'), ol('b', 'web'), { ...x('b', 'android'), isActive: false }], ['a', 'b']), 'olm-v1');
  assert.equal(chooseAlg([], ['a']), 'x25519-box');
});

test('planEncryption: без olmUsable всегда x25519-box и берутся x25519-ключи', () => {
  const keys = [
    { userId: 'a', keyId: 'oa', algorithm: 'olm-v1', publicKey: 'OA', deviceName: 'web' },
    { userId: 'b', keyId: 'ob', algorithm: 'olm-v1', publicKey: 'OB', deviceName: 'web' },
    { userId: 'a', keyId: 'xa', algorithm: 'x25519-box', publicKey: 'XA', deviceName: 'web' },
    { userId: 'b', keyId: 'xb', algorithm: 'x25519-box', publicKey: 'XB', deviceName: 'web' },
  ];
  const off = planEncryption(['a', 'b'], keys, false);
  assert.equal(off.alg, 'x25519-box');
  assert.equal(off.complete, true);
  assert.equal(off.latest.a.publicKey, 'XA');
  const on = planEncryption(['a', 'b'], keys, true);
  assert.equal(on.alg, 'olm-v1');
  assert.equal(on.latest.b.keyId, 'ob');
  // olm включён, но у b нет olm-ключа -> x25519-box
  const mixed = planEncryption(['a', 'b'], keys.filter((k) => k.keyId !== 'ob'), true);
  assert.equal(mixed.alg, 'x25519-box');
  assert.equal(mixed.complete, true);
  // участник без ключа -> неполный план
  assert.equal(planEncryption(['a', 'c'], keys, false).complete, false);
});

test('olmFlag: по умолчанию выключено', () => {
  assert.equal(olmFlag(undefined, undefined), false);
  assert.equal(olmFlag(false, '0'), false);
  assert.equal(olmFlag(true, undefined), true);
  assert.equal(olmFlag(undefined, '1'), true);
  assert.equal(olmFlag('true', undefined), true);
  assert.equal(olmFlag('yes', undefined), false);
});

test('provider: флаг выключен -> null и модуль не загружается', () => {
  let loads = 0;
  const p = createOlmProvider({ enabled: () => false, loadMedcore: () => { loads++; return fakeMedcore(); }, build: () => ({}) });
  assert.equal(p.get(), null);
  assert.equal(loads, 0);
});

test('provider: нативного модуля нет (throw / null) -> null без ошибок', () => {
  const thrower = createOlmProvider({ enabled: () => true, loadMedcore: () => { throw new Error('Cannot find native module MedcoreCrypto'); }, build: () => ({}) });
  assert.equal(thrower.get(), null);
  assert.equal(thrower.get(), null);
  const empty = createOlmProvider({ enabled: () => true, loadMedcore: () => ({}), build: () => ({}) });
  assert.equal(empty.get(), null);
  const buildFails = createOlmProvider({ enabled: () => true, loadMedcore: () => fakeMedcore(), build: () => { throw new Error('x'); } });
  assert.equal(buildFails.get(), null);
});

test('provider: флаг включён и модуль есть -> сервис (однократная сборка)', () => {
  let builds = 0;
  const p = createOlmProvider({ enabled: () => true, loadMedcore: () => fakeMedcore(), build: () => { builds++; return { ok: 1 }; } });
  assert.deepEqual(p.get(), { ok: 1 });
  p.get();
  assert.equal(builds, 1);
});

test('encrypt/decrypt: конверт olm-v1 строго {v, alg, from, boxes, types}', async () => {
  const { server, a, b } = pair();
  const devA = await a.olm.ensureOlmDevice(ALICE);
  const devB = await b.olm.ensureOlmDevice(BOB);
  assert.match(devA.keyId, /^olm-[0-9a-f]{24}$/);
  assert.equal(server.devices.size, 2);
  const env = await a.olm.encryptOlm('привет, Боб', {
    chatId: CHAT, myUserId: ALICE,
    participants: [{ userId: ALICE, keyId: devA.keyId, identityKey: devA.identityKey }, { userId: BOB, keyId: devB.keyId, identityKey: devB.identityKey }],
  });
  assert.deepEqual(Object.keys(env).sort(), ['alg', 'boxes', 'from', 'types', 'v']);
  assert.equal(env.v, 1);
  assert.equal(env.alg, 'olm-v1');
  assert.equal(env.from, devA.keyId);
  assert.deepEqual(Object.keys(env.boxes).sort(), [ALICE, BOB].sort());
  assert.deepEqual(Object.keys(env.types).sort(), Object.keys(env.boxes).sort());
  assert.equal(env.types[ALICE], 1);
  assert.equal(env.types[BOB], 0);
  for (const v of Object.values(env.boxes)) assert.match(v, /^[A-Za-z0-9+/]+={0,2}$/);

  // получатель
  const plain = await b.olm.decryptOlm(env, { myUserId: BOB, senderUserId: ALICE, senderIdentityKey: devA.identityKey, messageId: 'm1' });
  assert.equal(plain, 'привет, Боб');
  // свой бокс (history key)
  assert.equal(await a.olm.decryptOlm(env, { myUserId: ALICE, senderUserId: ALICE, messageId: 'm1' }), 'привет, Боб');
});

test('lost olm-claim response reuses the same claimId and one-time key', async () => {
  const { a, b, server } = pair();
  const devA = await a.olm.ensureOlmDevice(ALICE);
  const devB = await b.olm.ensureOlmDevice(BOB);
  server.dropClaimResponseOnce = true;
  const options = {
    chatId: CHAT, myUserId: ALICE,
    participants: [{ userId: BOB, keyId: devB.keyId, identityKey: devB.identityKey }],
  };
  await assert.rejects(() => a.olm.encryptOlm('first', options), /response loss/);
  const env = await a.olm.encryptOlm('retry', options);
  assert.equal(server.claimed.length, 1);
  assert.equal(server.claimRequests.length, 2);
  assert.equal(server.claimRequests[0].claimId, server.claimRequests[1].claimId);
  assert.equal(await b.olm.decryptOlm(env, {
    myUserId: BOB, senderUserId: ALICE, senderIdentityKey: devA.identityKey,
  }), 'retry');
});

test('partial device storage never creates a replacement identity', async () => {
  const { a } = pair();
  const original = await a.olm.ensureOlmDevice(ALICE);
  await a.secrets.delete(ALICE);
  await assert.rejects(() => a.olm.ensureOlmDevice(ALICE), /secure storage is incomplete/);
  const saved = await a.store.get('olm.device.' + ALICE);
  assert.equal(saved.keyId, original.keyId);
});

test('кеш по messageId: повторная расшифровка отдаёт текст без ratchet', async () => {
  const { a, b, server } = pair();
  const devA = await a.olm.ensureOlmDevice(ALICE);
  const devB = await b.olm.ensureOlmDevice(BOB);
  const env = await a.olm.encryptOlm('один раз', {
    chatId: CHAT, myUserId: ALICE,
    participants: [{ userId: BOB, keyId: devB.keyId, identityKey: devB.identityKey }],
  });
  const opts = { myUserId: BOB, senderUserId: ALICE, senderIdentityKey: devA.identityKey, messageId: 'msg-42' };
  assert.equal(await b.olm.decryptOlm(env, opts), 'один раз');
  // мок бросает при повторной расшифровке: значит ответ взят из кеша
  assert.equal(await b.olm.decryptOlm(env, opts), 'один раз');
  assert.equal(await b.olm.readCachedOlm({ myUserId: BOB, messageId: 'msg-42' }), 'один раз');
  // без messageId кеша нет
  await assert.rejects(() => b.olm.decryptOlm(env, { ...opts, messageId: undefined }));
  // открытого текста в хранилище нет
  const dump = JSON.stringify([...b.store.m.entries()]);
  assert.ok(!dump.includes('один раз'));
  assert.equal(server.claimed.length, 1);
});

test('сессия переиспользуется: второй encrypt без нового claim, type 1', async () => {
  const { a, b, server } = pair();
  await a.olm.ensureOlmDevice(ALICE);
  const devB = await b.olm.ensureOlmDevice(BOB);
  const parts = [{ userId: BOB, keyId: devB.keyId, identityKey: devB.identityKey }];
  const e1 = await a.olm.encryptOlm('1', { chatId: CHAT, myUserId: ALICE, participants: parts });
  const e2 = await a.olm.encryptOlm('2', { chatId: CHAT, myUserId: ALICE, participants: parts });
  assert.equal(server.claimed.length, 1);
  assert.equal(e1.types[BOB], 0);
  assert.equal(e2.types[BOB], 1);
});

test('смена identity key собеседника отвергается; claim с чужим identity отвергается', async () => {
  const { a, b } = pair();
  await a.olm.ensureOlmDevice(ALICE);
  const devB = await b.olm.ensureOlmDevice(BOB);
  await assert.rejects(
    () => a.olm.encryptOlm('x', { chatId: CHAT, myUserId: ALICE, participants: [{ userId: BOB, keyId: devB.keyId, identityKey: 'AAAA' }] }),
    /does not match/
  );
});

test('decryptOlm: чужие/некорректные конверты дают null', async () => {
  const { a } = pair();
  await a.olm.ensureOlmDevice(ALICE);
  const base = { myUserId: ALICE, senderUserId: BOB };
  assert.equal(await a.olm.decryptOlm({ v: 1, alg: 'x25519-box' }, base), null);
  assert.equal(await a.olm.decryptOlm({ v: 1, alg: 'olm-v1', from: 'k', boxes: {}, types: {} }, base), null);
  // бокс другого устройства того же пользователя
  assert.equal(await a.olm.decryptOlm({ v: 1, alg: 'olm-v1', from: 'other', boxes: { [ALICE]: 'AAAA' }, types: { [ALICE]: 1 } }, { myUserId: ALICE, senderUserId: ALICE }), null);
});

test('encryptOlm: валидация входа', async () => {
  const { a } = pair();
  await assert.rejects(() => a.olm.encryptOlm('', { chatId: CHAT, myUserId: ALICE, participants: [] }), /empty plaintext/);
  await assert.rejects(() => a.olm.encryptOlm('x', { myUserId: ALICE, participants: [] }), /required/);
});

test('секреты не попадают в store (только в secrets)', async () => {
  const { a } = pair();
  await a.olm.ensureOlmDevice(ALICE);
  const s = a.secrets.m.get(ALICE);
  assert.ok(s.pickleKey && s.historyKey);
  const dump = JSON.stringify([...a.store.m.entries()]);
  assert.ok(!dump.includes(s.pickleKey));
  assert.ok(!dump.includes(s.historyKey));
});

test('createOlmCrypto без обязательных зависимостей бросает', () => {
  assert.throws(() => createOlmCrypto({}), /api\.post/);
  assert.throws(() => createOlmCrypto({ api: { post() {} }, store: memStore(), secrets: memSecrets(), utf8 }), /medcore/);
});

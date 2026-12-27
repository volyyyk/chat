/**
 * Olm E2E crypto (протокол "olm-v1"), мобильный клиент. Порт
 * web/src/services/olmCrypto.js на нативный Expo-модуль medcore-crypto.
 *
 * Модуль не импортирует React Native / Expo: всё приходит через
 * createOlmCrypto({ api, store, secrets, medcore, utf8 }), поэтому логика
 * тестируется в Node с мок-модулем (node --test src/services/olmCrypto.test.mjs).
 *
 * Конверт (фиксирован, сервер отвергает лишние поля):
 *   { v:1, alg:"olm-v1", from:"<keyId отправителя>",
 *     boxes:{ "<userId>": "<base64 olm bytes>" }, types:{ "<userId>": 0|1 } }
 *
 * Бокс для самого отправителя (сервер требует бокс для каждого участника)
 * шифруется nacl.secretbox ключом истории УСТРОЙСТВА: base64(nonce[24] || secretbox).
 * Другие устройства того же пользователя этот бокс не прочтут (decryptOlm
 * вернёт null): ограничение olm-v1, одно устройство на userId в конверте.
 *
 * Хранилища:
 *   secrets.get(userId) / secrets.put(userId, { pickleKey, historyKey })  (base64,
 *     в приложении это SecureStore: Keychain / Keystore)
 *   store.get(key) / put(key, value) / delete(key)  (JSON-значения, AsyncStorage)
 *     olm.device.<userId>                       keyId, identityKey, pickle аккаунта
 *     olm.session.<me>.<peerUser>.<peerKeyId>   { pickle, peerIdentityKey }
 *     olm.msg.<me>.<messageId>                  кеш открытого текста: base64(nonce || secretbox)
 *                                               под ключом истории (в AsyncStorage открытого текста нет)
 *
 * Olm не расшифровывает одно и то же сообщение дважды (ratchet двигается), поэтому
 * открытый текст чужих сообщений кешируется по messageId.
 */

import nacl from 'tweetnacl';
import { bytesToBase64 as b64, base64ToBytes as unb64 } from '../../modules/medcore-crypto/src/crypto.js';

export const ALG = 'olm-v1';
const OTK_BATCH = 50;
const OTK_LOW_WATERMARK = 20;
const NONCE_LEN = 24;

// --- флаг (по умолчанию ВЫКЛЮЧЕНО, как REACT_APP_OLM в web) ---

/**
 * extra: expo.extra из app.json (поле olm), env: process.env.EXPO_PUBLIC_OLM.
 * Включает только true / 1 / "1" / "true".
 */
export function olmFlag(extraValue, envValue) {
  const on = (v) => v === true || v === 1 || v === '1' || v === 'true';
  return on(extraValue) || on(envValue);
}

// --- выбор алгоритма ---

/**
 * 'olm-v1' только если у каждого участника есть активный ключ olm-v1.
 * keysList: ответ GET /api/chats/:id/keys ([{userId, keyId, algorithm, isActive?}]).
 */
export function chooseAlg(keysList, participantUserIds) {
  if (!Array.isArray(keysList) || keysList.length === 0) return 'x25519-box';
  const byUser = new Map();
  for (const k of keysList) {
    if (!k || !k.userId) continue;
    const id = String(k.userId);
    const list = byUser.get(id) || [];
    list.push(k);
    byUser.set(id, list);
  }
  // olm-v1 — протокол «одно устройство на пользователя». Он безопасен,
  // только если у каждого участника есть активный olm-ключ и все его
  // остальные активные ключи принадлежат устройству этого olm-ключа: иначе
  // сообщение не доедет до остальных устройств (Android/iOS/десктоп olm не
  // читают), и получатель увидит пустое сообщение. Участник с одними
  // неактивными ключами остаётся в byUser и блокирует выбор olm-v1.
  const olmOnlyDevice = (list) => {
    if (!list) return false;
    const active = list.filter((k) => k.isActive !== false);
    const olmKeys = active.filter((k) => k.algorithm === ALG);
    if (olmKeys.length === 0) return false;
    const device = olmKeys[olmKeys.length - 1].deviceName;
    if (!device) return active.every((k) => k.algorithm === ALG);
    return active.every((k) => k.algorithm === ALG || k.deviceName === device);
  };
  if (Array.isArray(participantUserIds)) {
    for (const id of participantUserIds) if (!olmOnlyDevice(byUser.get(String(id)))) return 'x25519-box';
  }
  if (byUser.size === 0) return 'x25519-box';
  for (const list of byUser.values()) if (!olmOnlyDevice(list)) return 'x25519-box';
  return ALG;
}

// Самый свежий ключ каждого участника (реестр отсортирован ASC); берутся
// только ключи выбранного алгоритма (ключ olm-v1 нельзя использовать как x25519-box).
function latestKeysPerUser(keys, alg) {
  const latest = {};
  (keys || []).forEach((k) => {
    if (!k || !k.userId) return;
    if ((k.algorithm || 'x25519-box') !== alg) return;
    latest[String(k.userId)] = k;
  });
  return latest;
}

/**
 * Решение для чата. olmUsable=false (флаг выключен или нативного модуля нет)
 * всегда даёт x25519-box.
 * Возвращает { participants, alg, latest, complete }.
 */
export function planEncryption(participantUserIds, keys, olmUsable) {
  const participants = [...new Set((participantUserIds || []).map(String))];
  const alg = olmUsable ? chooseAlg(keys, participants) : 'x25519-box';
  const latest = latestKeysPerUser(keys, alg);
  const complete = participants.length > 0 && participants.every((uid) => latest[uid] && latest[uid].publicKey);
  return { participants, alg, latest, complete };
}

// --- ленивый провайдер: никогда не бросает ---

/**
 * enabled(): флаг; loadMedcore(): нативный модуль или null/throw (Expo Go, web);
 * build(medcore): создаёт сервис. get() возвращает сервис или null, при любой
 * ошибке навсегда null (клиент остаётся на x25519-box).
 */
export function createOlmProvider({ enabled, loadMedcore, build }) {
  let tried = false;
  let svc = null;
  return {
    get() {
      if (!enabled()) return null;
      if (tried) return svc;
      tried = true;
      try {
        const medcore = loadMedcore();
        if (medcore && medcore.OlmAccount && medcore.OlmSession) svc = build(medcore);
      } catch (e) {
        svc = null;
      }
      return svc;
    },
  };
}

// --- helpers ---

function hex(u8) {
  return Array.from(u8, (x) => x.toString(16).padStart(2, '0')).join('');
}

async function rel(obj) {
  try {
    if (obj && typeof obj.release === 'function') await obj.release();
  } catch (e) {
    // повторное освобождение безвредно
  }
}

function splitKeys(bytes) {
  const out = [];
  for (let i = 0; i + 32 <= bytes.length; i += 32) out.push(b64(bytes.subarray(i, i + 32)));
  return out;
}

function isOlmEnvelope(e) {
  return !!(
    e &&
    typeof e === 'object' &&
    e.v === 1 &&
    e.alg === ALG &&
    typeof e.from === 'string' &&
    e.boxes &&
    typeof e.boxes === 'object' &&
    e.types &&
    typeof e.types === 'object'
  );
}

function seal(bytes, key) {
  const nonce = nacl.randomBytes(NONCE_LEN);
  const sealed = nacl.secretbox(bytes, nonce, key);
  const out = new Uint8Array(NONCE_LEN + sealed.length);
  out.set(nonce, 0);
  out.set(sealed, NONCE_LEN);
  return out;
}

function open(bytes, key) {
  if (bytes.length < NONCE_LEN + nacl.secretbox.overheadLength) return null;
  return nacl.secretbox.open(bytes.subarray(NONCE_LEN), bytes.subarray(0, NONCE_LEN), key);
}

// --- фабрика ---

export function createOlmCrypto({ api, store, secrets, medcore, utf8, deviceName = 'mobile' } = {}) {
  if (!api || typeof api.post !== 'function') throw new Error('olm: api.post is required');
  if (!store || typeof store.get !== 'function') throw new Error('olm: store is required');
  if (!secrets || typeof secrets.get !== 'function') throw new Error('olm: secrets is required');
  if (!medcore || !medcore.OlmAccount || !medcore.OlmSession) throw new Error('olm: medcore module is required');
  if (!utf8 || typeof utf8.encode !== 'function' || typeof utf8.decode !== 'function') {
    throw new Error('olm: utf8 encode/decode is required');
  }
  const { OlmAccount, OlmSession } = medcore;

  // все операции сериализуются: аккаунт и сессии меняются read-modify-write
  let chain = Promise.resolve();
  const locked = (fn) => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };

  const devKey = (u) => 'olm.device.' + u;
  const sessKey = (me, peer, peerKey) => 'olm.session.' + me + '.' + peer + '.' + peerKey;
  const msgKey = (me, messageId) => 'olm.msg.' + me + '.' + messageId;

  async function loadSecrets(userId) {
    const s = await secrets.get(userId);
    if (!s || !s.pickleKey || !s.historyKey) return null;
    return { pickleKey: unb64(s.pickleKey), historyKey: unb64(s.historyKey) };
  }

  async function uploadPending(userId, rec) {
    const res = await api.post('/api/keys/olm', {
      keyId: rec.keyId,
      identityKey: rec.identityKey,
      oneTimeKeys: rec.pending,
      deviceName,
    });
    const reported = res && res.data && res.data.availableOneTimeKeys;
    rec.available = Number.isInteger(reported) ? reported : rec.available + rec.pending.length;
    rec.pending = [];
    await store.put(devKey(userId), rec);
  }

  // Возвращает { rec, keys }, keys = { pickleKey, historyKey } (Uint8Array).
  async function ensureDevice(userId) {
    if (!userId) throw new Error('olm: userId is required');
    let rec = await store.get(devKey(userId));
    let keys = await loadSecrets(userId);
    // A partial record is a recovery error, never permission to mint a new identity.
    let isNew = false;
    if (!rec && !keys) {
      isNew = true;
      const acc = await OlmAccount.create();
      try {
        keys = { pickleKey: nacl.randomBytes(32), historyKey: nacl.randomBytes(32) };
        rec = {
          keyId: 'olm-' + hex(nacl.randomBytes(12)),
          identityKey: b64(await acc.identityKey()),
          pending: splitKeys(await acc.publishOneTimeKeys(OTK_BATCH)),
          available: 0,
          accountPickle: await acc.pickle(keys.pickleKey),
          pendingClaims: {},
          createdAt: new Date().toISOString(),
        };
      } finally {
        await rel(acc);
      }
      // секреты раньше записи устройства: иначе после сбоя остался бы нечитаемый pickle
      await secrets.put(userId, { pickleKey: b64(keys.pickleKey), historyKey: b64(keys.historyKey) });
      await store.put(devKey(userId), rec);
    } else if (!rec || !keys) {
      throw new Error('olm: device secure storage is incomplete; refusing to replace identity');
    }
    if (!rec.pendingClaims || typeof rec.pendingClaims !== 'object') {
      rec.pendingClaims = {};
      await store.put(devKey(userId), rec);
    }
    if (!isNew && rec.pending.length === 0 && typeof api.get === 'function') {
      try {
        const r = await api.get('/api/keys/olm/' + encodeURIComponent(rec.keyId) + '/otk-count');
        const n = r && r.data && r.data.availableOneTimeKeys;
        if (Number.isInteger(n)) rec.available = n;
      } catch (_) {
        /* остаётся локальная оценка */
      }
    }
    if (!isNew && rec.pending.length === 0 && rec.available < OTK_LOW_WATERMARK) {
      const acc = await OlmAccount.fromPickle(rec.accountPickle, keys.pickleKey);
      try {
        rec.pending = splitKeys(await acc.publishOneTimeKeys(OTK_BATCH));
        rec.accountPickle = await acc.pickle(keys.pickleKey);
      } finally {
        await rel(acc);
      }
      await store.put(devKey(userId), rec);
    }
    // pending сохранён до загрузки: после сбоя сети ключи не теряются
    if (rec.pending.length > 0) await uploadPending(userId, rec);
    return { rec, keys };
  }

  async function loadSession(keys, me, peer, peerKey) {
    const saved = await store.get(sessKey(me, peer, peerKey));
    if (!saved) return null;
    return { session: await OlmSession.fromPickle(saved.pickle, keys.pickleKey), saved };
  }

  async function saveSession(me, peer, peerKey, session, keys, peerIdentityKey) {
    await store.put(sessKey(me, peer, peerKey), {
      pickle: await session.pickle(keys.pickleKey),
      peerIdentityKey,
    });
  }

  async function doEncrypt(plaintext, { chatId, myUserId, participants } = {}) {
    if (typeof plaintext !== 'string' || plaintext.length === 0) throw new Error('olm: empty plaintext');
    if (!chatId || !myUserId || !Array.isArray(participants)) {
      throw new Error('olm: chatId, myUserId and participants are required');
    }
    const { rec, keys } = await ensureDevice(myUserId);
    const pt = utf8.encode(plaintext);
    const boxes = {};
    const types = {};

    boxes[myUserId] = b64(seal(pt, keys.historyKey));
    types[myUserId] = 1;

    const peers = new Map();
    for (const p of participants) {
      if (!p || !p.userId || String(p.userId) === String(myUserId)) continue;
      const uid = String(p.userId);
      if (!p.keyId || !p.identityKey) throw new Error('olm: participant ' + uid + ' needs keyId and identityKey');
      const prev = peers.get(uid);
      if (prev && prev.keyId !== p.keyId) {
        throw new Error('olm: olm-v1 supports one device per user, got several for ' + uid);
      }
      peers.set(uid, p);
    }

    for (const [uid, p] of peers) {
      const claimKey = uid + '|' + p.keyId;
      const loaded = await loadSession(keys, myUserId, uid, p.keyId);
      let session;
      if (loaded) {
        if (loaded.saved.peerIdentityKey !== p.identityKey) {
          await rel(loaded.session);
          throw new Error('olm: identity key of ' + uid + '/' + p.keyId + ' changed');
        }
        session = loaded.session;
        if (rec.pendingClaims[claimKey]) {
          delete rec.pendingClaims[claimKey];
          await store.put(devKey(myUserId), rec);
        }
      } else {
        let claimId = rec.pendingClaims[claimKey];
        if (!claimId) {
          claimId = hex(nacl.randomBytes(16));
          rec.pendingClaims[claimKey] = claimId;
          await store.put(devKey(myUserId), rec);
        }
        const res = await api.post('/api/chats/' + encodeURIComponent(chatId) + '/olm-claim', {
          userId: uid,
          keyId: p.keyId,
          claimId,
        });
        const c = res && res.data;
        if (!c || !c.identityKey || !c.oneTimeKey || c.claimId !== claimId) {
          throw new Error('olm: malformed or mismatched olm-claim response');
        }
        if (c.identityKey !== p.identityKey) {
          throw new Error('olm: claimed identity key of ' + uid + ' does not match the key list');
        }
        const acc = await OlmAccount.fromPickle(rec.accountPickle, keys.pickleKey);
        try {
          session = await acc.openOutbound(unb64(c.identityKey), unb64(c.oneTimeKey));
        } finally {
          await rel(acc);
        }
      }
      try {
        const msg = await session.encrypt(pt);
        boxes[uid] = b64(msg.bytes);
        types[uid] = msg.messageType;
        await saveSession(myUserId, uid, p.keyId, session, keys, p.identityKey);
        if (rec.pendingClaims[claimKey]) {
          delete rec.pendingClaims[claimKey];
          await store.put(devKey(myUserId), rec);
        }
      } finally {
        await rel(session);
      }
    }
    return { v: 1, alg: ALG, from: rec.keyId, boxes, types };
  }

  async function readCached(myUserId, messageId, keys) {
    if (!messageId) return null;
    const cached = await store.get(msgKey(myUserId, messageId));
    if (!cached) return null;
    const plain = open(unb64(cached), keys.historyKey);
    return plain ? utf8.decode(plain) : null;
  }

  async function acceptPreKey(rec, keys, senderIdentityKey, bytes) {
    const acc = await OlmAccount.fromPickle(rec.accountPickle, keys.pickleKey);
    try {
      const inbound = await acc.acceptInbound(unb64(senderIdentityKey), 0, bytes);
      const accountPickle = await acc.pickle(keys.pickleKey);
      return { plainBytes: inbound.plaintext, session: inbound.session, accountPickle };
    } finally {
      await rel(acc);
    }
  }

  async function doDecrypt(envelope, { myUserId, senderUserId, senderIdentityKey, messageId } = {}) {
    if (!myUserId || !senderUserId) throw new Error('olm: myUserId and senderUserId are required');
    if (!isOlmEnvelope(envelope)) return null;
    const boxB64 = envelope.boxes[myUserId];
    if (typeof boxB64 !== 'string') return null;
    const rec = await store.get(devKey(myUserId));
    const keys = rec && (await loadSecrets(myUserId));
    if (!rec || !keys) return null;
    const bytes = unb64(boxB64);
    const mine = String(senderUserId) === String(myUserId);

    if (mine) {
      if (envelope.from !== rec.keyId) return null; // бокс другого устройства
      const plain = open(bytes, keys.historyKey);
      if (!plain) throw new Error('olm: self-box authentication failed');
      return utf8.decode(plain);
    }

    const cached = await readCached(myUserId, messageId, keys);
    if (cached !== null) return cached;

    const type = envelope.types[myUserId];
    if (type !== 0 && type !== 1) return null;
    const peerKey = envelope.from;
    const loaded = await loadSession(keys, myUserId, senderUserId, peerKey);
    if (loaded && senderIdentityKey && loaded.saved.peerIdentityKey !== senderIdentityKey) {
      await rel(loaded.session);
      throw new Error('olm: identity key of sender changed');
    }
    if (!loaded && type !== 0) return null; // нет сессии для обычного сообщения

    let plainBytes = null;
    let session = loaded ? loaded.session : null;
    let accepted = false;
    let accountPickle = null;
    try {
      if (session) {
        try {
          plainBytes = await session.decrypt(type, bytes);
        } catch (err) {
          // type 0 при существующей сессии: возможно, отправитель начал новую
          if (type !== 0 || !senderIdentityKey) throw err;
          let next;
          try {
            next = await acceptPreKey(rec, keys, senderIdentityKey, bytes);
          } catch (e2) {
            throw err;
          }
          await rel(session);
          ({ plainBytes, session, accountPickle } = next);
          accepted = true;
        }
      } else {
        if (!senderIdentityKey) throw new Error('olm: senderIdentityKey is required to accept a pre-key message');
        ({ plainBytes, session, accountPickle } = await acceptPreKey(rec, keys, senderIdentityKey, bytes));
        accepted = true;
      }
      const identity = senderIdentityKey || (loaded && loaded.saved.peerIdentityKey);
      // кеш раньше сессии: если сохранение сессии прервётся, текст уже не потерян
      if (messageId) await store.put(msgKey(myUserId, messageId), b64(seal(plainBytes, keys.historyKey)));
      await saveSession(myUserId, senderUserId, peerKey, session, keys, identity);
      if (accepted) {
        rec.accountPickle = accountPickle;
        rec.available = Math.max(0, rec.available - 1);
        await store.put(devKey(myUserId), rec);
      }
    } finally {
      await rel(session);
    }
    return utf8.decode(plainBytes);
  }

  return {
    chooseAlg,
    ensureOlmDevice: (userId) =>
      locked(async () => {
        const { rec } = await ensureDevice(userId);
        return { keyId: rec.keyId, identityKey: rec.identityKey, availableOneTimeKeys: rec.available };
      }),
    encryptOlm: (plaintext, opts) => locked(() => doEncrypt(plaintext, opts)),
    decryptOlm: (envelope, opts) => locked(() => doDecrypt(envelope, opts)),
    // Закешированный открытый текст чужого или своего сообщения без сети и без ratchet.
    readCachedOlm: ({ myUserId, messageId }) =>
      locked(async () => {
        const keys = myUserId && messageId ? await loadSecrets(myUserId) : null;
        return keys ? readCached(myUserId, messageId, keys) : null;
      }),
  };
}

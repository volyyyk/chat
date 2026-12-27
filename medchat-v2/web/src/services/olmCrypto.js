/**
 * Olm E2E crypto (протокол "olm-v1"), web-клиент. Модуль без React и без
 * прямых зависимостей от api.js / IndexedDB: всё приходит через
 * createOlmCrypto({ api, store, wasm }), поэтому тестируется в Node.
 *
 * Конверт (фиксирован):
 *   { v:1, alg:"olm-v1", from:"<keyId отправителя>",
 *     boxes:{ "<userId>": "<base64 olm bytes>" }, types:{ "<userId>": 0|1 } }
 *
 * Бокс для самого отправителя (сервер требует бокс для каждого участника)
 * шифруется nacl.secretbox ключом истории УСТРОЙСТВА (32 случайных байта,
 * хранятся под wrapping key): base64(nonce[24] || secretbox). Ключ истории
 * есть только на устройстве-отправителе, поэтому другие устройства того же
 * пользователя этот бокс не прочтут: decryptOlm вернёт null (from != keyId
 * этого устройства). Это ограничение протокола olm-v1 (одно устройство
 * на userId в конверте).
 *
 * Хранилище (store: { get(key), put(key, value), delete(key) }, значения
 * JSON-совместимы). Секреты (pickle-ключ, ключ истории) лежат под
 * AES-GCM wrapping key (тот же приём, что в e2eCrypto.js):
 *   olm.wrapkey                          JWK wrapping key
 *   olm.device.<userId>                  аккаунт Olm, keyId, pickle аккаунта
 *   olm.session.<me>.<peerUser>.<peerKeyId>  { pickle, peerIdentityKey }
 *   olm.msg.<me>.<messageId>             кеш открытого текста (под wrapping key)
 *
 * Ограничения:
 * - Olm не расшифровывает одно и то же сообщение дважды (ratchet двигается).
 *   Если передан messageId, открытый текст кешируется здесь и повторный
 *   decryptOlm с тем же messageId возвращает его без новой расшифровки.
 * - Остаток OTK берётся с сервера (GET /api/keys/olm/:keyId/otk-count) при
 *   каждом ensureOlmDevice; если api.get нет или сеть недоступна, остаётся
 *   локальная оценка (ответ последней загрузки минус принятые pre-key).
 */

import nacl from "tweetnacl";

const OTK_BATCH = 50;
const OTK_LOW_WATERMARK = 20;
const WRAP_KEY = "olm.wrapkey";
const NONCE_LEN = 24;
const ALG = "olm-v1";

const textEnc = new TextEncoder();
const textDec = new TextDecoder("utf-8", { fatal: true });

// --- base64 / bytes ---

function b64(u8) {
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function unb64(s) {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) {
    throw new Error("olm: invalid base64");
  }
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function hex(u8) {
  return Array.from(u8, (x) => x.toString(16).padStart(2, "0")).join("");
}

function free(obj) {
  try {
    if (obj && typeof obj.free === "function") obj.free();
  } catch (e) {
    // освобождение уже освобождённого wasm-объекта безвредно
  }
}

// --- WASM loading ---

let wasmPromise = null;

/**
 * Лениво загружает WASM. Браузер: ESM-обвязка и .wasm из baseUrl ("/wasm/").
 * Node (тесты): CommonJS-сборка из core/olm-wasm/pkg-node.
 */
export function initOlm({ baseUrl = "/wasm/", nodePkgPath } = {}) {
  if (!wasmPromise) {
    wasmPromise = loadWasm(baseUrl, nodePkgPath).catch((e) => {
      wasmPromise = null;
      throw e;
    });
  }
  return wasmPromise;
}

async function loadWasm(baseUrl, nodePkgPath) {
  const isNode =
    typeof window === "undefined" &&
    typeof process !== "undefined" &&
    process.versions &&
    process.versions.node;
  if (isNode) {
    const { createRequire } = await import(/* @vite-ignore */ "node:module");
    const { fileURLToPath } = await import(/* @vite-ignore */ "node:url");
    const nodePath = await import(/* @vite-ignore */ "node:path");
    // Не new URL(..., import.meta.url): бандлер принял бы это за ассет и искал
    // бы файл при сборке (pkg-node в git не лежит, сборка CI падала).
    const path =
      nodePkgPath ||
      nodePath.resolve(
        nodePath.dirname(fileURLToPath(import.meta.url)),
        "../../../core/olm-wasm/pkg-node/medchat_olm_wasm.js"
      );
    return createRequire(import.meta.url)(path);
  }
  const base = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
  // Абсолютный URL: Vite обрабатывает динамический импорт относительной строки
  // даже с @vite-ignore и отвечает 500 на файл из public. Полный http(s)-адрес
  // бандлер оставляет как есть, поэтому dev и production ведут себя одинаково.
  const baseHref = new URL(base, window.location.origin).href;
  const mod = await import(/* @vite-ignore */ baseHref + "medchat_olm_wasm.js");
  await mod.default({ module_or_path: baseHref + "medchat_olm_wasm_bg.wasm" });
  return mod;
}

// --- wrapping key (AES-GCM), как в e2eCrypto.js ---

function createVault(raw, subtle) {
  let keyPromise = null;
  const getKey = () => {
    if (!keyPromise) {
      keyPromise = (async () => {
        const jwk = await raw.get(WRAP_KEY);
        const usages = ["encrypt", "decrypt"];
        if (jwk) {
          // повреждённый ключ не пересоздаём молча: данные были бы потеряны
          return subtle.importKey("jwk", jwk, { name: "AES-GCM", length: 256 }, false, usages);
        }
        const k = await subtle.generateKey({ name: "AES-GCM", length: 256 }, true, usages);
        await raw.put(WRAP_KEY, await subtle.exportKey("jwk", k));
        return k;
      })().catch((e) => {
        keyPromise = null;
        throw e;
      });
    }
    return keyPromise;
  };
  return {
    async wrap(bytes) {
      const iv = nacl.randomBytes(12);
      const data = await subtle.encrypt({ name: "AES-GCM", iv }, await getKey(), bytes);
      return { iv: b64(iv), data: b64(new Uint8Array(data)) };
    },
    async unwrap(w) {
      const data = await subtle.decrypt(
        { name: "AES-GCM", iv: unb64(w.iv) },
        await getKey(),
        unb64(w.data)
      );
      return new Uint8Array(data);
    },
  };
}

// --- IndexedDB store для браузера ---

export function createIndexedDbStore(dbName = "medchat-olm") {
  const STORE = "olm";
  const open = () =>
    new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
    });
  const run = async (mode, fn) => {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const req = fn(db.transaction(STORE, mode).objectStore(STORE));
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve(req.result);
      });
    } finally {
      db.close();
    }
  };
  return {
    get: (k) => run("readonly", (s) => s.get(k)),
    put: (k, v) => run("readwrite", (s) => s.put(v, k)).then(() => undefined),
    delete: (k) => run("readwrite", (s) => s.delete(k)).then(() => undefined),
  };
}

// --- chooseAlg ---

/**
 * 'olm-v1' только если у каждого участника есть активный ключ olm-v1.
 * keysList: ответ GET /api/chats/:id/keys ([{userId, keyId, algorithm, isActive?}]).
 * participantUserIds (необязательно): участники без единого ключа в списке
 * тоже заставят вернуть 'x25519-box'.
 */
export function chooseAlg(keysList, participantUserIds) {
  if (!Array.isArray(keysList) || keysList.length === 0) return "x25519-box";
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
    for (const id of participantUserIds) if (!olmOnlyDevice(byUser.get(String(id)))) return "x25519-box";
  }
  if (byUser.size === 0) return "x25519-box";
  for (const list of byUser.values()) if (!olmOnlyDevice(list)) return "x25519-box";
  return ALG;
}

function isOlmEnvelope(e) {
  return !!(
    e &&
    typeof e === "object" &&
    e.v === 1 &&
    e.alg === ALG &&
    typeof e.from === "string" &&
    e.boxes &&
    typeof e.boxes === "object" &&
    e.types &&
    typeof e.types === "object"
  );
}

// --- фабрика ---

export function createOlmCrypto({ api, store, wasm, subtle } = {}) {
  if (!api || typeof api.post !== "function") throw new Error("olm: api.post is required");
  if (!store || typeof store.get !== "function") throw new Error("olm: store is required");
  const getWasm = () => (wasm ? Promise.resolve(wasm) : initOlm());
  const vault = createVault(store, subtle || globalThis.crypto.subtle);

  // все операции сериализуются: аккаунт и сессии меняются read-modify-write
  let chain = Promise.resolve();
  const locked = (fn) => {
    const p = chain.then(fn, fn);
    chain = p.catch(() => {});
    return p;
  };

  const devKey = (u) => "olm.device." + u;
  const devMarkerKey = (u) => "olm.device.marker." + u;
  const sessKey = (me, peer, peerKey) => "olm.session." + me + "." + peer + "." + peerKey;
  const msgKey = (me, messageId) => "olm.msg." + me + "." + messageId;

  async function uploadPending(userId, rec) {
    const res = await api.post("/api/keys/olm", {
      keyId: rec.keyId,
      identityKey: rec.identityKey,
      oneTimeKeys: rec.pending,
      deviceName: "web",
    });
    const reported = res && res.data && res.data.availableOneTimeKeys;
    rec.available = Number.isInteger(reported) ? reported : rec.available + rec.pending.length;
    rec.pending = [];
    await store.put(devKey(userId), rec);
  }

  async function ensureDevice(userId) {
    if (!userId) throw new Error("olm: userId is required");
    const W = await getWasm();
    let rec = await store.get(devKey(userId));
    const marker = await store.get(devMarkerKey(userId));
    if (!rec && marker) {
      throw new Error("olm: device record is missing while its initialization marker remains; refusing to replace identity");
    }
    const isNew = !rec;
    if (!rec) {
      const acc = new W.WasmOlmAccount();
      try {
        const pickleKey = nacl.randomBytes(32);
        const historyKey = nacl.randomBytes(32);
        rec = {
          keyId: "olm-" + hex(nacl.randomBytes(12)),
          identityKey: b64(acc.identityKey()),
          pending: splitKeys(acc.publishOneTimeKeys(OTK_BATCH)),
          available: 0,
          accountPickle: acc.pickle(pickleKey),
          pickleKey: await vault.wrap(pickleKey),
          historyKey: await vault.wrap(historyKey),
          pendingClaims: {},
          createdAt: new Date().toISOString(),
        };
      } finally {
        free(acc);
      }
      // Marker is written first: if saving the device record fails, the next
      // launch must not silently mint a replacement identity.
      await store.put(devMarkerKey(userId), { version: 1 });
      await store.put(devKey(userId), rec);
    } else if (!marker) {
      await store.put(devMarkerKey(userId), { version: 1 });
    }
    if (!rec.pendingClaims || typeof rec.pendingClaims !== "object") {
      rec.pendingClaims = {};
      await store.put(devKey(userId), rec);
    }
    if (!isNew && rec.pending.length === 0) {
      // реальный остаток с сервера (учитывает claim без отправленного сообщения);
      // при ошибке сети остаётся локальная оценка
      if (typeof api.get === "function") {
        try {
          const r = await api.get("/api/keys/olm/" + encodeURIComponent(rec.keyId) + "/otk-count");
          const n = r && r.data && r.data.availableOneTimeKeys;
          if (Number.isInteger(n)) rec.available = n;
        } catch (_) {
          /* оставляем локальную оценку */
        }
      }
    }
    if (rec.pending.length === 0 && rec.available < OTK_LOW_WATERMARK && !isNew) {
      const pickleKey = await vault.unwrap(rec.pickleKey);
      const acc = W.WasmOlmAccount.fromPickle(rec.accountPickle, pickleKey);
      try {
        rec.pending = splitKeys(acc.publishOneTimeKeys(OTK_BATCH));
        rec.accountPickle = acc.pickle(pickleKey);
      } finally {
        free(acc);
      }
      await store.put(devKey(userId), rec);
    }
    // pending сохранён до загрузки: после сбоя сети ключи не теряются
    if (rec.pending.length > 0) await uploadPending(userId, rec);
    return rec;
  }

  const publicDevice = (rec) => ({
    keyId: rec.keyId,
    identityKey: rec.identityKey,
    availableOneTimeKeys: rec.available,
  });

  async function loadSession(W, rec, me, peer, peerKey) {
    const saved = await store.get(sessKey(me, peer, peerKey));
    if (!saved) return null;
    const pickleKey = await vault.unwrap(rec.pickleKey);
    return { session: W.WasmOlmSession.fromPickle(saved.pickle, pickleKey), saved, pickleKey };
  }

  async function saveSession(me, peer, peerKey, session, pickleKey, peerIdentityKey) {
    await store.put(sessKey(me, peer, peerKey), {
      pickle: session.pickle(pickleKey),
      peerIdentityKey,
    });
  }

  async function doEncrypt(plaintext, { chatId, myUserId, participants } = {}) {
    if (typeof plaintext !== "string" || plaintext.length === 0) throw new Error("olm: empty plaintext");
    if (!chatId || !myUserId || !Array.isArray(participants)) {
      throw new Error("olm: chatId, myUserId and participants are required");
    }
    const W = await getWasm();
    const rec = await ensureDevice(myUserId);
    const pickleKey = await vault.unwrap(rec.pickleKey);
    const pt = textEnc.encode(plaintext);
    const boxes = {};
    const types = {};

    // self-box (history key устройства)
    const historyKey = await vault.unwrap(rec.historyKey);
    const nonce = nacl.randomBytes(NONCE_LEN);
    const sealed = nacl.secretbox(pt, nonce, historyKey);
    const selfBox = new Uint8Array(NONCE_LEN + sealed.length);
    selfBox.set(nonce, 0);
    selfBox.set(sealed, NONCE_LEN);
    boxes[myUserId] = b64(selfBox);
    types[myUserId] = 1;

    const peers = new Map();
    for (const p of participants) {
      if (!p || !p.userId || String(p.userId) === String(myUserId)) continue;
      const uid = String(p.userId);
      if (!p.keyId || !p.identityKey) throw new Error("olm: participant " + uid + " needs keyId and identityKey");
      const prev = peers.get(uid);
      if (prev && prev.keyId !== p.keyId) {
        throw new Error("olm: olm-v1 supports one device per user, got several for " + uid);
      }
      peers.set(uid, p);
    }

    for (const [uid, p] of peers) {
      const claimKey = uid + "|" + p.keyId;
      let loaded = await loadSession(W, rec, myUserId, uid, p.keyId);
      let session;
      if (loaded) {
        if (loaded.saved.peerIdentityKey !== p.identityKey) {
          free(loaded.session);
          throw new Error("olm: identity key of " + uid + "/" + p.keyId + " changed");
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
          // Persist before network I/O: retry after a lost response must reuse it.
          await store.put(devKey(myUserId), rec);
        }
        const res = await api.post("/api/chats/" + encodeURIComponent(chatId) + "/olm-claim", {
          userId: uid,
          keyId: p.keyId,
          claimId,
        });
        const c = res && res.data;
        if (!c || !c.identityKey || !c.oneTimeKey || c.claimId !== claimId) {
          throw new Error("olm: malformed or mismatched olm-claim response");
        }
        if (c.identityKey !== p.identityKey) {
          throw new Error("olm: claimed identity key of " + uid + " does not match the key list");
        }
        const acc = W.WasmOlmAccount.fromPickle(rec.accountPickle, pickleKey);
        try {
          session = acc.openOutbound(unb64(c.identityKey), unb64(c.oneTimeKey));
        } finally {
          free(acc);
        }
      }
      try {
        const msg = session.encrypt(pt);
        try {
          boxes[uid] = b64(msg.bytes);
          types[uid] = msg.messageType;
        } finally {
          free(msg);
        }
        await saveSession(myUserId, uid, p.keyId, session, pickleKey, p.identityKey);
        if (rec.pendingClaims[claimKey]) {
          delete rec.pendingClaims[claimKey];
          await store.put(devKey(myUserId), rec);
        }
      } finally {
        free(session);
      }
    }
    return { v: 1, alg: ALG, from: rec.keyId, boxes, types };
  }

  async function doDecrypt(envelope, { myUserId, senderUserId, senderIdentityKey, messageId } = {}) {
    if (!myUserId || !senderUserId) throw new Error("olm: myUserId and senderUserId are required");
    if (!isOlmEnvelope(envelope)) return null;
    const boxB64 = envelope.boxes[myUserId];
    if (typeof boxB64 !== "string") return null;
    const rec = await store.get(devKey(myUserId));
    if (!rec) return null;
    const bytes = unb64(boxB64);

    // Olm не расшифровывает сообщение дважды: открытый текст чужих сообщений
    // кешируется под wrapping key по id сообщения (иначе история теряется
    // после перезагрузки страницы).
    const cacheKey = messageId ? msgKey(myUserId, messageId) : null;
    if (cacheKey && String(senderUserId) !== String(myUserId)) {
      const cached = await store.get(cacheKey);
      if (cached) return textDec.decode(await vault.unwrap(cached));
    }

    if (String(senderUserId) === String(myUserId)) {
      if (envelope.from !== rec.keyId) return null; // бокс другого устройства
      if (bytes.length < NONCE_LEN + nacl.secretbox.overheadLength) throw new Error("olm: self-box too short");
      const historyKey = await vault.unwrap(rec.historyKey);
      const plain = nacl.secretbox.open(bytes.subarray(NONCE_LEN), bytes.subarray(0, NONCE_LEN), historyKey);
      if (!plain) throw new Error("olm: self-box authentication failed");
      return textDec.decode(plain);
    }

    const type = envelope.types[myUserId];
    if (type !== 0 && type !== 1) return null;
    const W = await getWasm();
    const peerKey = envelope.from;
    const loaded = await loadSession(W, rec, myUserId, senderUserId, peerKey);
    if (loaded && senderIdentityKey && loaded.saved.peerIdentityKey !== senderIdentityKey) {
      free(loaded.session);
      throw new Error("olm: identity key of sender changed");
    }
    if (!loaded && type !== 0) return null; // нет сессии для обычного сообщения

    const pickleKey = loaded ? loaded.pickleKey : await vault.unwrap(rec.pickleKey);
    let plainBytes = null;
    let session = loaded ? loaded.session : null;
    let accepted = false;
    let accountPickle = null;
    try {
      if (session) {
        try {
          plainBytes = session.decrypt(type, bytes);
        } catch (err) {
          // type 0 при существующей сессии: возможно, отправитель начал новую
          if (type !== 0 || !senderIdentityKey) throw err;
          try {
            ({ plainBytes, session, accountPickle } = acceptPreKey(W, rec, pickleKey, senderIdentityKey, bytes, session));
            accepted = true;
          } catch (e2) {
            throw err;
          }
        }
      } else {
        if (!senderIdentityKey) throw new Error("olm: senderIdentityKey is required to accept a pre-key message");
        ({ plainBytes, session, accountPickle } = acceptPreKey(W, rec, pickleKey, senderIdentityKey, bytes, null));
        accepted = true;
      }
      const identity = senderIdentityKey || (loaded && loaded.saved.peerIdentityKey);
      // кеш пишем раньше сессии: если сохранение сессии прервётся, текст уже не потерян
      if (cacheKey) await store.put(cacheKey, await vault.wrap(plainBytes));
      await saveSession(myUserId, senderUserId, peerKey, session, pickleKey, identity);
      if (accepted) {
        // аккаунт потерял использованный OTK: сохраняем pickle до выдачи текста
        rec.accountPickle = accountPickle;
        rec.available = Math.max(0, rec.available - 1);
        await store.put(devKey(myUserId), rec);
      }
    } finally {
      free(session);
    }
    return textDec.decode(plainBytes);
  }

  function acceptPreKey(W, rec, pickleKey, senderIdentityKey, bytes, oldSession) {
    const acc = W.WasmOlmAccount.fromPickle(rec.accountPickle, pickleKey);
    let inbound;
    try {
      inbound = acc.acceptInbound(unb64(senderIdentityKey), 0, bytes);
      const plainBytes = inbound.plaintext;
      const session = inbound.takeSession();
      const accountPickle = acc.pickle(pickleKey);
      if (oldSession) free(oldSession);
      return { plainBytes, session, accountPickle };
    } finally {
      free(inbound);
      free(acc);
    }
  }

  return {
    chooseAlg,
    ensureOlmDevice: (userId) => locked(async () => publicDevice(await ensureDevice(userId))),
    encryptOlm: (plaintext, opts) => locked(() => doEncrypt(plaintext, opts)),
    decryptOlm: (envelope, opts) => locked(() => doDecrypt(envelope, opts)),
  };
}

function splitKeys(bytes) {
  const out = [];
  for (let i = 0; i + 32 <= bytes.length; i += 32) out.push(b64(bytes.subarray(i, i + 32)));
  return out;
}

// --- экземпляр по умолчанию для страниц ---

let defaultInstance = null;

/** Вызывается один раз при старте: configureOlm({ api, store: createIndexedDbStore() }). */
export function configureOlm(deps) {
  defaultInstance = createOlmCrypto(deps);
  return defaultInstance;
}

function inst() {
  if (!defaultInstance) throw new Error("olm: call configureOlm({ api, store }) first");
  return defaultInstance;
}

export const ensureOlmDevice = (userId) => inst().ensureOlmDevice(userId);
export const encryptOlm = (plaintext, opts) => inst().encryptOlm(plaintext, opts);
export const decryptOlm = (envelope, opts) => inst().decryptOlm(envelope, opts);

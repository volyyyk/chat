/**
 * Double Ratchet (web-клиент) — JS-порт core/src/ratchet.rs.
 *
 * Wire-формат байт-в-байт как у core: header (dh_pub 32 || pn u32 LE ||
 * n u32 LE) || nonce (12) || AES-256-GCM ciphertext (тег 16 в конце).
 * Роль в диалоге детерминирована сравнением keyId (меньший — инициатор),
 * как в desktop/src-tauri/src/main.rs (ensure_ratchet_session).
 *
 * ХРАНЕНИЕ: состояние сессии содержит секреты (dh_self.secret_key, цепочки,
 * skip-store). Оно шифруется AES-256-GCM ключом-обёрткой из IndexedDB
 * (та же схема, что e2eCrypto.js: JWK обёртки + iv/data, base64url).
 * В localStorage лежит только пользовательская настройка ratchet-режима.
 */

import nacl from "tweetnacl";
import { bytesToBase64, base64ToBytes, utf8Encode, utf8Decode } from "./e2eCrypto";

const DB_NAME = "medchat-e2e-ratchet";
const DB_VERSION = 1;
const STORE_NAME = "ratchetSessions";
const WRAPPING_KEY_ID = "__wrapping_key__";
const PREF_PREFIX = "medchat.ratchet.";

const KEY_SIZE = 32;
const AEAD_NONCE_SIZE = 12;
const AEAD_TAG_SIZE = 16;
const HEADER_SIZE = KEY_SIZE + 4 + 4;
const MAX_SKIP = 2000;
const MAX_SKIPPED_KEYS = 500;
const SESSION_CACHE_LIMIT = 64;

class RatchetError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "RatchetError";
    this.code = code;
  }
}

// --- байтовые хелперы ---

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function randomBytes(length) {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

function u32le(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function readU32le(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function bytesToBase64Url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function base64UrlToBytes(str) {
  return base64ToBytes(str.replace(/-/g, "+").replace(/_/g, "/"));
}

// --- примитивы ---

async function hmacSha256(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const out = await crypto.subtle.sign("HMAC", cryptoKey, data);
  return new Uint8Array(out);
}

// KDF_RK: (new_root = HMAC(rk, dh||0x01), new_chain = HMAC(rk, dh||0x02))
async function kdfRk(rootKey, dhOut) {
  const first = await hmacSha256(rootKey, concatBytes(dhOut, Uint8Array.of(0x01)));
  const second = await hmacSha256(rootKey, concatBytes(dhOut, Uint8Array.of(0x02)));
  return [first, second];
}

// KDF_CK: (next_chain = HMAC(ck, 0x01), message_key = HMAC(ck, 0x02))
async function kdfCk(chainKey) {
  const next = await hmacSha256(chainKey, Uint8Array.of(0x01));
  const messageKey = await hmacSha256(chainKey, Uint8Array.of(0x02));
  return [next, messageKey];
}

async function aeadEncrypt(messageKey, nonce, plaintext) {
  const key = await crypto.subtle.importKey("raw", messageKey, { name: "AES-GCM" }, false, [
    "encrypt",
  ]);
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext);
  return new Uint8Array(out);
}

async function aeadDecrypt(messageKey, nonce, ciphertext) {
  try {
    const key = await crypto.subtle.importKey("raw", messageKey, { name: "AES-GCM" }, false, [
      "decrypt",
    ]);
    const out = await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext);
    return new Uint8Array(out);
  } catch (error) {
    throw new RatchetError("AEAD", "ratchet: authentication failed");
  }
}

function generateKeypair() {
  const secretKey = nacl.randomBytes(KEY_SIZE);
  return { secretKey, publicKey: nacl.scalarMult.base(secretKey) };
}

// --- header / wire ---

function serializeHeader(dhPub, pn, n) {
  return concatBytes(dhPub, u32le(pn), u32le(n));
}

function parseHeader(bytes) {
  if (!bytes || bytes.length < HEADER_SIZE) {
    throw new RatchetError("BAD_HEADER", "ratchet: header too short");
  }
  const dh = bytes.slice(0, KEY_SIZE);
  return {
    dh,
    pn: readU32le(bytes, KEY_SIZE),
    n: readU32le(bytes, KEY_SIZE + 4),
  };
}

function parseWire(wire) {
  if (!wire || wire.length < HEADER_SIZE + AEAD_NONCE_SIZE) {
    throw new RatchetError("BAD_HEADER", "ratchet: wire too short");
  }
  const header = wire.slice(0, HEADER_SIZE);
  const { dh, pn, n } = parseHeader(header);
  return {
    header,
    dh,
    pn,
    n,
    nonce: wire.slice(HEADER_SIZE, HEADER_SIZE + AEAD_NONCE_SIZE),
    ciphertext: wire.slice(HEADER_SIZE + AEAD_NONCE_SIZE),
  };
}

// --- состояние ---

function skipKey(dhPub, n) {
  return bytesToBase64(dhPub) + ":" + n;
}

function copyState(state) {
  return {
    sessionKey: state.sessionKey,
    rootKey: state.rootKey.slice(),
    dhSelf: {
      secretKey: state.dhSelf.secretKey.slice(),
      publicKey: state.dhSelf.publicKey.slice(),
    },
    dhRemote: state.dhRemote ? state.dhRemote.slice() : null,
    chainSend: state.chainSend ? state.chainSend.slice() : null,
    chainRecv: state.chainRecv ? state.chainRecv.slice() : null,
    sendCount: state.sendCount,
    recvCount: state.recvCount,
    prevSendCount: state.prevSendCount,
    skipped: new Map(state.skipped),
  };
}

function commitState(target, candidate) {
  target.rootKey = candidate.rootKey;
  target.dhSelf = candidate.dhSelf;
  target.dhRemote = candidate.dhRemote;
  target.chainSend = candidate.chainSend;
  target.chainRecv = candidate.chainRecv;
  target.sendCount = candidate.sendCount;
  target.recvCount = candidate.recvCount;
  target.prevSendCount = candidate.prevSendCount;
  target.skipped = candidate.skipped;
}

// --- skip-store ---

async function skipMessageKeys(state, until) {
  if (!state.chainRecv) return;
  if (until - state.recvCount > MAX_SKIP) {
    throw new RatchetError("OUT_OF_ORDER", "ratchet: too many skipped messages");
  }
  while (state.recvCount < until) {
    if (state.skipped.size >= MAX_SKIPPED_KEYS) {
      throw new RatchetError("OUT_OF_ORDER", "ratchet: skipped key store full");
    }
    const [nextChain, messageKey] = await kdfCk(state.chainRecv);
    state.chainRecv = nextChain;
    if (!state.dhRemote) {
      throw new RatchetError("NOT_READY", "ratchet: no remote ratchet key");
    }
    state.skipped.set(skipKey(state.dhRemote, state.recvCount), messageKey);
    state.recvCount += 1;
  }
}

async function decryptInner(state, message) {
  const { dh, pn, n, nonce, ciphertext } = message;

  const storedKey = state.skipped.get(skipKey(dh, n));
  if (storedKey) {
    state.skipped.delete(skipKey(dh, n));
    return aeadDecrypt(storedKey, nonce, ciphertext);
  }

  if (!state.dhRemote || !bytesEqual(state.dhRemote, dh)) {
    await skipMessageKeys(state, pn);

    const dhOut = nacl.scalarMult(state.dhSelf.secretKey, dh);
    let [root, chainRecv] = await kdfRk(state.rootKey, dhOut);
    state.rootKey = root;
    state.chainRecv = chainRecv;
    state.recvCount = 0;
    state.dhRemote = dh;

    state.dhSelf = generateKeypair();
    const dhOut2 = nacl.scalarMult(state.dhSelf.secretKey, dh);
    [root, chainRecv] = await kdfRk(state.rootKey, dhOut2);
    state.rootKey = root;
    state.chainSend = chainRecv;
    state.prevSendCount = state.sendCount;
    state.sendCount = 0;
  }

  if (n > state.recvCount) {
    await skipMessageKeys(state, n);
  }
  if (n < state.recvCount) {
    throw new RatchetError("OUT_OF_ORDER", "ratchet: message already consumed");
  }

  if (!state.chainRecv) {
    throw new RatchetError("NOT_READY", "ratchet: no receive chain");
  }
  const [nextChain, messageKey] = await kdfCk(state.chainRecv);
  state.chainRecv = nextChain;
  state.recvCount += 1;

  return aeadDecrypt(messageKey, nonce, ciphertext);
}

// --- IndexedDB (сессии; секреты только здесь, не в localStorage) ---

const memoryBlobs = new Map();
let memoryWrappingKey = null;

function hasIndexedDB() {
  return typeof indexedDB !== "undefined";
}

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
  });
}

async function dbGet(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const request = tx.objectStore(STORE_NAME).get(key);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function dbPut(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const request = tx.objectStore(STORE_NAME).put(value, key);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve();
  });
}

async function getOrCreateWrappingKey() {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    throw new Error("Шифрование недоступно: откройте MedChat по HTTPS (или на localhost)");
  }

  if (!hasIndexedDB()) {
    if (!memoryWrappingKey) {
      memoryWrappingKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
    }
    return memoryWrappingKey;
  }

  const stored = await dbGet(WRAPPING_KEY_ID);
  if (stored) {
    return crypto.subtle.importKey(
      "jwk",
      stored,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, [
    "encrypt",
    "decrypt",
  ]);
  await dbPut(WRAPPING_KEY_ID, await crypto.subtle.exportKey("jwk", key));
  return key;
}

async function wrapBytes(wrappingKey, raw) {
  const iv = randomBytes(AEAD_NONCE_SIZE);
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wrappingKey, raw);
  return { iv: bytesToBase64Url(iv), data: bytesToBase64Url(new Uint8Array(encrypted)) };
}

async function unwrapBytes(wrappingKey, wrapped) {
  const iv = base64UrlToBytes(wrapped.iv);
  const data = base64UrlToBytes(wrapped.data);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, wrappingKey, data);
  return new Uint8Array(decrypted);
}

// --- сериализация состояния ---

function encodeState(state) {
  return {
    v: 1,
    rootKey: bytesToBase64(state.rootKey),
    dhSelfSk: bytesToBase64(state.dhSelf.secretKey),
    dhSelfPk: bytesToBase64(state.dhSelf.publicKey),
    dhRemote: state.dhRemote ? bytesToBase64(state.dhRemote) : null,
    chainSend: state.chainSend ? bytesToBase64(state.chainSend) : null,
    chainRecv: state.chainRecv ? bytesToBase64(state.chainRecv) : null,
    sendCount: state.sendCount,
    recvCount: state.recvCount,
    prevSendCount: state.prevSendCount,
    skipped: Array.from(state.skipped, ([key, messageKey]) => [key, bytesToBase64(messageKey)]),
  };
}

function decodeState(sessionKey, blob) {
  if (!blob || blob.v !== 1) {
    throw new RatchetError("BAD_SESSION", "ratchet: unsupported session blob");
  }
  return {
    sessionKey,
    rootKey: base64ToBytes(blob.rootKey),
    dhSelf: {
      secretKey: base64ToBytes(blob.dhSelfSk),
      publicKey: base64ToBytes(blob.dhSelfPk),
    },
    dhRemote: blob.dhRemote ? base64ToBytes(blob.dhRemote) : null,
    chainSend: blob.chainSend ? base64ToBytes(blob.chainSend) : null,
    chainRecv: blob.chainRecv ? base64ToBytes(blob.chainRecv) : null,
    sendCount: blob.sendCount,
    recvCount: blob.recvCount,
    prevSendCount: blob.prevSendCount,
    skipped: new Map((blob.skipped || []).map(([key, messageKey]) => [key, base64ToBytes(messageKey)])),
  };
}

async function saveSession(state) {
  if (!state || !state.sessionKey) {
    throw new Error("ratchet: у сессии нет sessionKey — создайте её через ensureSession");
  }
  const wrappingKey = await getOrCreateWrappingKey();
  const plain = utf8Encode(JSON.stringify(encodeState(state)));
  const wrapped = await wrapBytes(wrappingKey, plain);
  const record = { v: 1, alg: "aes-256-gcm", iv: wrapped.iv, data: wrapped.data };

  if (hasIndexedDB()) {
    await dbPut(state.sessionKey, record);
  } else {
    memoryBlobs.set(state.sessionKey, record);
  }
  cachePut(state.sessionKey, state);
  return state.sessionKey;
}

async function loadSession(sessionKey) {
  const record = hasIndexedDB() ? await dbGet(sessionKey) : memoryBlobs.get(sessionKey);
  if (!record) return null;

  if (!record.iv || !record.data) {
    throw new RatchetError("BAD_SESSION", "ratchet: session blob повреждён");
  }
  const wrappingKey = await getOrCreateWrappingKey();
  let plain;
  try {
    plain = await unwrapBytes(wrappingKey, record);
  } catch (error) {
    throw new RatchetError("BAD_SESSION", "ratchet: не удалось расшифровать сессию");
  }
  const state = decodeState(sessionKey, JSON.parse(utf8Decode(plain)));
  cachePut(sessionKey, state);
  return state;
}

// --- LRU-кеш сессий в памяти (64, как в iOS) ---

const sessionCache = new Map();

function cachePut(sessionKey, state) {
  if (!sessionKey) return;
  if (sessionCache.has(sessionKey)) sessionCache.delete(sessionKey);
  sessionCache.set(sessionKey, state);
  while (sessionCache.size > SESSION_CACHE_LIMIT) {
    sessionCache.delete(sessionCache.keys().next().value);
  }
}

function cacheGet(sessionKey) {
  if (!sessionCache.has(sessionKey)) return null;
  const state = sessionCache.get(sessionKey);
  sessionCache.delete(sessionKey);
  sessionCache.set(sessionKey, state);
  return state;
}

// --- публичный API ---

function ratchetEnabled(chatId) {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(PREF_PREFIX + chatId) === "1";
}

function setRatchetEnabled(chatId, on) {
  if (typeof localStorage === "undefined") return;
  if (on) {
    localStorage.setItem(PREF_PREFIX + chatId, "1");
  } else {
    localStorage.removeItem(PREF_PREFIX + chatId);
  }
}

function roleForKeyIds(myKeyId, remoteKeyId) {
  return String(myKeyId) < String(remoteKeyId);
}

function sessionStorageKey({ chatId, remoteUserId, remoteKeyId }) {
  return `ratchet.${chatId}.${remoteUserId}.${remoteKeyId}`;
}

function normalizeKeypair(pair) {
  if (!pair) return null;
  const secretKey =
    pair.secretKey instanceof Uint8Array ? pair.secretKey.slice() : base64ToBytes(pair.secretKey);
  const publicKey =
    pair.publicKey instanceof Uint8Array ? pair.publicKey.slice() : base64ToBytes(pair.publicKey);
  if (secretKey.length !== KEY_SIZE || publicKey.length !== KEY_SIZE) {
    throw new Error("ratchet: identity keypair должен быть 32+32 байта");
  }
  return { secretKey, publicKey };
}

async function ensureSession({
  ss,
  chatId,
  remoteUserId,
  remoteKeyId,
  myKeyId,
  remoteIdentityPubB64,
  isInitiator,
  myIdentityKeypair,
} = {}) {
  if (!ss || ss.length !== KEY_SIZE) {
    throw new Error("ratchet: shared secret должен быть 32 байта");
  }
  if (!chatId || !remoteUserId || !remoteKeyId) {
    throw new Error("ratchet: нужны chatId, remoteUserId и remoteKeyId");
  }

  const sessionKey = sessionStorageKey({ chatId, remoteUserId, remoteKeyId });
  const cached = cacheGet(sessionKey);
  if (cached) return cached;

  const persisted = await loadSession(sessionKey);
  if (persisted) return persisted;

  const initiator =
    typeof isInitiator === "boolean" ? isInitiator : roleForKeyIds(myKeyId, remoteKeyId);

  let state;
  if (initiator) {
    if (!remoteIdentityPubB64) {
      throw new Error("ratchet: инициатору нужен remoteIdentityPubB64");
    }
    const remotePub = base64ToBytes(remoteIdentityPubB64);
    if (remotePub.length !== KEY_SIZE) {
      throw new Error("ratchet: remote identity public key должен быть 32 байта");
    }
    // desktop: init_initiator(ss, their_public) — ratchet-ключ собеседника
    // при первом ratchet-шаге это его identity-ключ из реестра UserKey.
    const dhSelf = generateKeypair();
    const dhOut = nacl.scalarMult(dhSelf.secretKey, remotePub);
    const [rootKey, chainSend] = await kdfRk(ss, dhOut);
    state = {
      sessionKey,
      rootKey,
      dhSelf,
      dhRemote: remotePub,
      chainSend,
      chainRecv: null,
      sendCount: 0,
      recvCount: 0,
      prevSendCount: 0,
      skipped: new Map(),
    };
  } else {
    // init_responder(ss, my_identity_keypair): отвечающий стартует со своей
    // identity-парой, иначе DH с первым ratchet-ключом инициатора не сойдётся.
    const myPair = normalizeKeypair(myIdentityKeypair);
    if (!myPair) {
      throw new Error("ratchet: отвечающему нужен myIdentityKeypair (identity-ключ устройства)");
    }
    state = {
      sessionKey,
      rootKey: ss.slice(),
      dhSelf: myPair,
      dhRemote: null,
      chainSend: null,
      chainRecv: null,
      sendCount: 0,
      recvCount: 0,
      prevSendCount: 0,
      skipped: new Map(),
    };
  }

  cachePut(sessionKey, state);
  return state;
}

async function ratchetEncrypt(session, plaintext) {
  if (!session || !session.chainSend) {
    throw new RatchetError("NOT_READY", "ratchet: отправка невозможна до первого входящего");
  }

  const [nextChain, messageKey] = await kdfCk(session.chainSend);
  session.chainSend = nextChain;

  const n = session.sendCount;
  session.sendCount += 1;

  const header = serializeHeader(session.dhSelf.publicKey, session.prevSendCount, n);
  const nonce = randomBytes(AEAD_NONCE_SIZE);
  const ciphertext = await aeadEncrypt(messageKey, nonce, utf8Encode(String(plaintext)));
  const wire = concatBytes(header, nonce, ciphertext);

  cachePut(session.sessionKey, session);
  return {
    dh: bytesToBase64(session.dhSelf.publicKey),
    pn: session.prevSendCount,
    n,
    wireB64: bytesToBase64(wire),
    state: session,
  };
}

async function ratchetDecrypt(session, wireB64) {
  if (!session) {
    throw new RatchetError("BAD_SESSION", "ratchet: нет сессии");
  }
  const wire = typeof wireB64 === "string" ? base64ToBytes(wireB64) : wireB64;
  const message = parseWire(wire);

  // Как в ratchet.rs: мутации идут в копию, коммит — только после успешной
  // AEAD-аутентификации. Ошибка не съедает skipped-ключ и не двигает счётчики.
  const candidate = copyState(session);
  const plaintext = await decryptInner(candidate, message);
  commitState(session, candidate);

  cachePut(session.sessionKey, session);
  return { plaintextString: utf8Decode(plaintext), state: session };
}

const _internals = {
  kdfRk,
  kdfCk,
  hmacSha256,
  parseWire,
  serializeHeader,
  generateKeypair,
  encodeState,
  decodeState,
  HEADER_SIZE,
  AEAD_NONCE_SIZE,
  AEAD_TAG_SIZE,
  MAX_SKIP,
  MAX_SKIPPED_KEYS,
};

export {
  ratchetEnabled,
  setRatchetEnabled,
  roleForKeyIds,
  ensureSession,
  ratchetEncrypt,
  ratchetDecrypt,
  saveSession,
  loadSession,
  sessionStorageKey,
  RatchetError,
  _internals,
};

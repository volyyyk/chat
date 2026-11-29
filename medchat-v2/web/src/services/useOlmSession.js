/**
 * React hook для работы с OlmSession (WASM vodozemac).
 * Хранит pickle сессии в IndexedDB, поддерживает сериализацию между перезагрузками.
 * Использует medchat-olm-wasm.wasm (feature `olm` + wasm-bindgen).
 */
import { useState, useEffect, useCallback, useRef } from "react";
import { bytesToBase64, base64ToBytes } from "./e2eCrypto";

const OLM_WASM_PATH = process.env.REACT_APP_OLM_WASM_PATH || "/medchat_olm_wasm_bg.wasm";
const SESSION_PICKLE_KEY = (userId, chatId) => `olm.session.${userId}.${chatId}`;
const ACCOUNT_PICKLE_KEY = (userId) => `olm.account.${userId}`;

let wasmModule = null;
let WasmOlmAccount = null;
let WasmOlmSession = null;

async function loadWasm() {
  if (wasmModule) return wasmModule;
  try {
    const response = await fetch(OLM_WASM_PATH);
    const wasmBytes = await response.arrayBuffer();
    wasmModule = await WebAssembly.instantiate(wasmBytes, {});
    // wasm-bindgen generates wrapper at runtime
    const init = (await import("./pkg/medchat_olm_wasm.js")).default;
    await init(wasmModule);
    const exports = await import("./pkg/medchat_olm_wasm.js");
    WasmOlmAccount = exports.WasmOlmAccount;
    WasmOlmSession = exports.WasmOlmSession;
    return wasmModule;
  } catch (e) {
    console.error("Failed to load Olm WASM:", e);
    throw e;
  }
}

/** IndexedDB helpers for pickle storage (secure storage for WASM state) */
const DB_NAME = "medchat-olm";
const DB_STORE = "olm_pickles";

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result);
    req.onupgradeneeded = (e) => {
      e.target.result.createObjectStore(DB_STORE, { keyPath: "id" });
    };
  });
}

async function dbGet(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readonly");
    const store = tx.objectStore(DB_STORE);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result?.value || null);
    req.onerror = () => reject(req.error);
  });
}

async function dbPut(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    const store = tx.objectStore(DB_STORE);
    const req = store.put({ id: key, value });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function dbDelete(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    const store = tx.objectStore(DB_STORE);
    const req = store.delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

/**
 * Хук для управления Olm-сессией между участниками чата.
 * @param {string} userId - текущий пользователь
 * @param {string} chatId - ID чата
 * @returns {object} { createSession, encrypt, decrypt, getIdentityKey, clearSession }
 */
export function useOlmSession(userId, chatId) {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(null);
  const sessionRef = useRef(null);
  const accountRef = useRef(null);
  const pickleKeyRef = useRef(null);

  // При монтировании пытаемся загрузить сохранённую сессию
  useEffect(() => {
    if (!userId || !chatId) return;
    let cancelled = false;

    async function init() {
      try {
        await loadWasm();
        const pickle = await dbGet(SESSION_PICKLE_KEY(userId, chatId));
        if (pickle) {
          const key = new Uint8Array(pickle.key);
          accountRef.current = WasmOlmAccount.fromPickle(pickle.account, key);
          sessionRef.current = WasmOlmSession.fromPickle(pickle.session, key);
          pickleKeyRef.current = key;
        }
        if (!cancelled) setReady(true);
      } catch (e) {
        if (!cancelled) setError(e.message);
      }
    }
    init();

    return () => {
      cancelled = true;
    };
  }, [userId, chatId]);

  /** Сохранить pickle сессии в IndexedDB */
  const persistSession = useCallback(async (account, session, key) => {
    const pickle = {
      account: account.pickle(key),
      session: session.pickle(key),
      key: Array.from(key),
    };
    sessionRef.current = session;
    accountRef.current = account;
    pickleKeyRef.current = key;
    await dbPut(SESSION_PICKLE_KEY(userId, chatId), pickle);
  }, [userId, chatId]);

  /** Создать новую сессию по identity/key от собеседника */
  const createSession = useCallback(async (theirIdentityKey, theirOtk) => {
    if (!WasmOlmAccount) await loadWasm();
    const account = new WasmOlmAccount();
    const theirIdentity = base64ToBytes(theirIdentityKey);
    const theirOtkBytes = base64ToBytes(theirOtk);
    const session = account.openOutbound(
      theirIdentity,
      theirOtkBytes
    );
    const key = new Uint8Array(32).map(() => Math.floor(Math.random() * 256));
    await persistSession(account, session, key);
    return session;
  }, [persistSession]);

  /** Принять входящее сообщение и извлечь сессию */
  const acceptInbound = useCallback(async (theirIdentityKey, msgType, msgBytes) => {
    if (!WasmOlmAccount) await loadWasm();
    const account = new WasmOlmAccount();
    const theirIdentity = base64ToBytes(theirIdentityKey);
    const result = account.acceptInbound(theirIdentity, msgType, msgBytes);
    const session = result.takeSession();
    const plaintext = Array.from(result.plaintext);
    const key = new Uint8Array(32).map(() => Math.floor(Math.random() * 256));
    await persistSession(account, session, key);
    return { session, plaintext };
  }, [persistSession]);

  /** Получить identity key текущего пользователя */
  const getIdentityKey = useCallback(() => {
    if (!accountRef.current) return null;
    return accountRef.current.identityKey();
  }, []);

  /** Зашифровать сообщение через активную сессию */
  const encrypt = useCallback(async (plaintext) => {
    if (!sessionRef.current) throw new Error("No active session");
    const encoder = new TextEncoder();
    const msg = sessionRef.current.encrypt(encoder.encode(plaintext));
    return {
      message_type: msg.messageType,
      bytes: bytesToBase64(Array.from(msg.bytes)),
    };
  }, []);

  /** Расшифровать сообщение через активную сессию */
  const decrypt = useCallback(async (msgType, msgBytes) => {
    if (!sessionRef.current) throw new Error("No active session");
    const decoder = new TextDecoder();
    const plain = sessionRef.current.decrypt(msgType, base64ToBytes(msgBytes));
    return decoder.decode(plain);
  }, []);

  /** Очистить сохранённую сессию */
  const clearSession = useCallback(async () => {
    const key = SESSION_PICKLE_KEY(userId, chatId);
    await dbDelete(key);
    sessionRef.current = null;
    accountRef.current = null;
    pickleKeyRef.current = null;
  }, [userId, chatId]);

  return { ready, error, createSession, acceptInbound, getIdentityKey, encrypt, decrypt, clearSession };
}

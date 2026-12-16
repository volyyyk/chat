/**
 * Web runtime for MLS (OpenMLS wasm loaded via initOlm from /wasm/):
 * device id in IndexedDB, KeyPackage publication once per device and a
 * request adapter that keeps the server error code (EPOCH_MISMATCH etc.).
 * When the wasm build has no mlsInvoke (older asset), every entry returns null.
 */

import { api } from "./api";
import { createIndexedDbStore, initOlm } from "./olmCrypto";
import { bytesToBase64, createMlsClient, utf8Encode } from "./mlsClient.mjs";

const DEVICE_KEY = "mls.deviceId";
const REGISTERED_MARKER = (userId, deviceId) => `mls.registered.${userId}.${deviceId}`;

let wasmPromise = null;
let storePromise = null;
let cached = null;

function getStore() {
  if (!storePromise) storePromise = Promise.resolve(createIndexedDbStore("loomed-mls"));
  return storePromise;
}

function getWasm() {
  if (!wasmPromise) {
    wasmPromise = initOlm()
      .then((wasm) => (wasm && typeof wasm.mlsInvoke === "function" ? wasm : null))
      .catch(() => null);
  }
  return wasmPromise;
}

function randomUuidLike() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function ensureMlsDeviceId(store) {
  const existing = await store.get(DEVICE_KEY);
  if (typeof existing === "string" && existing.length > 0) return existing;
  const id = bytesToBase64(utf8Encode(randomUuidLike()));
  await store.set(DEVICE_KEY, id);
  return id;
}

export function relayRequest(path, { method = "GET", body } = {}) {
  if (method === "GET") return api.get(path);
  return api.post(path, body);
}

// Group chats use MLS as their only E2E transport, so it is on by default and
// can only be disabled explicitly for a diagnostic build.
export const MLS_ENABLED = import.meta.env.VITE_MLS !== "0";

export async function getMlsClient(userId) {
  if (!MLS_ENABLED || !userId) return null;
  if (cached && cached.userId === userId) return cached;
  const wasm = await getWasm();
  if (!wasm) return null;
  const store = await getStore();
  const deviceId = await ensureMlsDeviceId(store);
  try {
    const client = createMlsClient({
      invoke: (json) => wasm.mlsInvoke(json),
      request: relayRequest,
      store,
      userId,
      deviceId,
    });
    cached = { userId, deviceId, client, store };
    return cached;
  } catch (e) {
    return null;
  }
}

/** Publishes this device's KeyPackage once per installation and user. */
export async function ensureMlsRegistered(userId) {
  const ctx = await getMlsClient(userId);
  if (!ctx) return null;
  const marker = REGISTERED_MARKER(userId, ctx.deviceId);
  if (await ctx.store.get(marker)) return { skipped: true };
  try {
    const res = await ctx.client.publishKeyPackage();
    await ctx.store.set(marker, "1");
    return res;
  } catch (e) {
    return null;
  }
}

export function resetMlsRuntime() {
  cached = null;
}

/**
 * Device pairing service (web-клиент, §5.3).
 *
 * Протокол целиком на сервере: этот слой только держит последовательность
 * экранов и следит, чтобы секреты (код сопряжения, exchangeToken,
 * sealedPayload, эфемерные секреты) не попадали в логи и в trace.
 *
 * Канал: новое устройство до клейма генерирует эфемерную пару X25519
 * (только в памяти вкладки); публичная половина уходит в claim. Старое
 * устройство шифрует identity-бандл к этому ключу (nacl.box), сервер хранит
 * только ciphertext и отдаёт его ровно один раз вместе с обменом токена.
 */

import { api } from "./api";
import {
  getLocalKeyPair,
  ensureRegisteredKey,
  exportIdentityBundle,
  importIdentityBundle,
} from "./e2eCrypto";
import { traceEvent } from "./trace";
import nacl from "tweetnacl";

const unwrap = (response) => (response && response.data !== undefined ? response.data : response);

// Старое устройство: создать сессию и получить QR.
export async function createPairingSession(userId) {
  const started = Date.now();
  const pair = await getLocalKeyPair(userId);
  if (!pair) {
    throw new Error("Локальный E2E-ключ не найден: устройство не может инициировать сопряжение");
  }
  const data = unwrap(await api.post("/api/devices/pairing/sessions", {
    initiatorKeyId: pair.keyId,
    oldEphemeralPublicKey: pair.publicKey,
  }));
  traceEvent({
    component: "pairing",
    eventType: "pairing.session_created",
    result: "ok",
    durationMs: Date.now() - started,
  });
  return data;
}

// Старое устройство: состояние сессии (poll статуса клейма).
export async function getPairingStatus(pairingId) {
  return unwrap(await api.get(
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}`
  ));
}

/**
 * Новое устройство: сгенерировать эфемерную channel-пару (в памяти) и
 * занять код. Возвращает claim-ответ и секретную половину пары — её хранит
 * вызывающий экран и отдаёт в exchangePairing.
 */
export async function claimPairing({ code, newDeviceName }) {
  const started = Date.now();
  const channel = nacl.box.keyPair();
  const newKeyId = "pair-" +
    bytesToBase64(nacl.randomBytes(8)).replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  const data = unwrap(await api.post(
    "/api/devices/pairing/claim",
    {
      code,
      newKeyId,
      newDeviceName,
      newEphemeralPublicKey: bytesToBase64(channel.publicKey),
    },
    { auth: false }
  ));
  traceEvent({
    component: "pairing",
    eventType: "pairing.claimed",
    result: "ok",
    durationMs: Date.now() - started,
  });
  return { claim: data, channelSecretKey: bytesToBase64(channel.secretKey), newKeyId };
}

// Новое устройство: узнать, подтвердил ли инициатор (публичный poll по коду).
export async function pollPairing(code) {
  return unwrap(await api.post("/api/devices/pairing/poll", { code }, { auth: false }));
}

// Новое устройство: карточка сессии до клейма (без секретов).
export async function previewPairing(code) {
  return unwrap(await api.post("/api/devices/pairing/preview", { code }, { auth: false }));
}

/**
 * Старое устройство: подтвердить клейм. Шифрует identity-бандл X25519-боксом
 * к эфемерному ключу нового устройства; сервер получает только ciphertext.
 */
export async function approvePairing({ userId, pairingId, newEphemeralPublicKey }) {
  const started = Date.now();
  const pair = await getLocalKeyPair(userId);
  if (!pair) throw new Error("Локальный E2E-ключ не найден");
  const bundle = await exportIdentityBundle(userId);
  if (!bundle) throw new Error("Identity-бандл недоступен: подтверждение невозможно");

  const recipientPk = base64ToBytes(newEphemeralPublicKey);
  if (recipientPk.length !== nacl.box.publicKeyLength) {
    throw new Error("Публичный ключ нового устройства некорректен");
  }
  const ephemeral = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const boxed = nacl.box(
    new TextEncoder().encode(JSON.stringify(bundle)),
    nonce,
    recipientPk,
    ephemeral.secretKey
  );
  const sealedPayload = JSON.stringify({
    v: 1,
    alg: "x25519-box",
    epk: bytesToBase64(ephemeral.publicKey),
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(boxed),
  });

  const data = unwrap(await api.post(
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/approve`,
    { initiatorKeyId: pair.keyId, sealedPayload }
  ));
  traceEvent({
    component: "pairing",
    eventType: "pairing.approved",
    result: "ok",
    durationMs: Date.now() - started,
  });
  return data;
}

// Старое устройство: отклонить клейм.
export async function rejectPairing({ userId, pairingId }) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) throw new Error("Локальный E2E-ключ не найден");
  return api.post(
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/reject`,
    { initiatorKeyId: pair.keyId }
  );
}

/**
 * Новое устройство: обменять exchangeToken на сессию и расшифрованный
 * identity-бандл, импортировать бандл в локальное хранилище. В trace идёт
 * только результат, без содержимого.
 */
export async function exchangePairing({ exchangeToken, channelSecretKey, userId }) {
  const started = Date.now();
  const raw = await api.post(
    "/api/devices/pairing/exchange",
    { exchangeToken },
    { auth: false }
  );
  const body = unwrap(raw);
  if (!body || !body.sealedPayload) throw new Error("Сервер не вернул запечатанный payload");

  const unsealed = unsealForDevice(body.sealedPayload, channelSecretKey);
  await importIdentityBundle(userId, unsealed);
  traceEvent({
    component: "pairing",
    eventType: "pairing.exchanged",
    result: "ok",
    durationMs: Date.now() - started,
  });
  return body;
}

// Новое устройство: зарегистрировать перенесённый ключ в реестре устройств.
export async function registerPairedKey(userId) {
  return ensureRegisteredKey(userId, { withPq: true });
}

// Старое устройство: отправить отчёт о переносе (только счётчики).
export async function submitTransferReport({ userId, pairingId, manifest }) {
  const pair = await getLocalKeyPair(userId);
  if (!pair) throw new Error("Локальный E2E-ключ не найден");
  return unwrap(await api.post(
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/transfer-report`,
    { initiatorKeyId: pair.keyId, manifest }
  ));
}

// Старое устройство: забрать отчёт о переносе.
export async function getTransferReport(pairingId) {
  return unwrap(await api.get(
    `/api/devices/pairing/sessions/${encodeURIComponent(pairingId)}/transfer-report`
  ));
}

// --- local helpers (байты не покидают модуль) ---

function base64ToBytes(str) {
  const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function unsealForDevice(sealedPayload, channelSecretKeyB64) {
  const sealed = JSON.parse(sealedPayload);
  if (!sealed || sealed.v !== 1 || sealed.alg !== "x25519-box" ||
      !sealed.epk || !sealed.nonce || !sealed.ciphertext) {
    throw new Error("Неизвестный формат запечатанного payload");
  }
  const plaintext = nacl.box.open(
    base64ToBytes(sealed.ciphertext),
    base64ToBytes(sealed.nonce),
    base64ToBytes(sealed.epk),
    base64ToBytes(channelSecretKeyB64)
  );
  if (!plaintext) throw new Error("Не удалось расшифровать payload сопряжения");
  return JSON.parse(new TextDecoder().decode(plaintext));
}

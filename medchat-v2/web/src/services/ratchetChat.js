// Double Ratchet в web-клиенте: прослойка между ChatPage и ratchetService.
// Desktop/iOS/Android кладут ratchet-wire внутрь обычного E2E-конверта как
// { "t": "r1", "k": <keyId отправителя>, "w": <wire base64> }; здесь то же
// самое для браузера. Любая ошибка ratchet не ломает чат — вызывающий код
// откатывается на обычный x25519-box и показывает честную плашку.
import nacl from "tweetnacl";
import { getLocalKeyPair, base64ToBytes } from "./e2eCrypto";
import { ensureSession, ratchetEncrypt, ratchetDecrypt, saveSession } from "./ratchetService";

// Участник для ratchet-сессии: только чат один-на-один на x25519-box.
export function ratchetPeerFor({ alg, complete, latest, participants }, myUserId) {
  if (!complete || alg !== "x25519-box") return null;
  const others = (participants || []).filter((uid) => String(uid) !== String(myUserId));
  if (others.length !== 1) return null;
  const remote = latest[String(others[0])];
  const mine = latest[String(myUserId)];
  if (!remote || !remote.publicKey || !remote.keyId || !mine || !mine.keyId) return null;
  return {
    remoteUserId: String(others[0]),
    remoteKeyId: remote.keyId,
    remotePublicKey: remote.publicKey,
    myKeyId: mine.keyId,
  };
}

export function parseRatchetPayload(plain) {
  if (typeof plain !== "string" || plain.indexOf("{") !== 0) return null;
  try {
    const parsed = JSON.parse(plain);
    if (parsed && parsed.t === "r1" && typeof parsed.k === "string" && typeof parsed.w === "string") {
      return parsed;
    }
  } catch (e) {
    // не ratchet-payload
  }
  return null;
}

async function openSession({ chatId, myUserId, remoteUserId, remoteKeyId, remotePublicKey }) {
  const mine = await getLocalKeyPair(myUserId);
  if (!mine || !mine.secretKey) {
    throw new Error("ratchet: identity-ключ этого устройства недоступен");
  }
  const sharedSecret = nacl.scalarMult(base64ToBytes(mine.secretKey), base64ToBytes(remotePublicKey));
  return ensureSession({
    ss: sharedSecret,
    chatId,
    remoteUserId,
    remoteKeyId,
    myKeyId: mine.keyId,
    remoteIdentityPubB64: remotePublicKey,
    myIdentityKeypair: mine,
  });
}

// plaintext -> строка payload для E2E-конверта. Бросает, если сессия не готова.
export async function encryptRatchetPayload({ chatId, myUserId, peer, text }) {
  const session = await openSession({ chatId, myUserId, ...peer });
  const result = await ratchetEncrypt(session, text);
  await saveSession(result.state);
  return JSON.stringify({ t: "r1", k: peer.myKeyId, w: result.wireB64 });
}

// payload -> plaintext. peer — ключ ОТПРАВИТЕЛЯ (userId/keyId/publicKey).
export async function decryptRatchetPayload({ chatId, myUserId, payload, sender }) {
  if (!sender || !sender.publicKey) {
    throw new Error("ratchet: нет ключа отправителя в реестре чата");
  }
  const session = await openSession({
    chatId,
    myUserId,
    remoteUserId: sender.userId,
    remoteKeyId: payload.k,
    remotePublicKey: sender.publicKey,
  });
  const result = await ratchetDecrypt(session, payload.w);
  await saveSession(result.state);
  return result.plaintextString;
}

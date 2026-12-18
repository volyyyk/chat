/**
 * MCF2 file-message payload and per-device key wrapping.
 *
 * Pure module (no api/IndexedDB imports) so node tests can exercise it.
 * Payload format is shared with the mobile client: JSON { mc: 2, t, k, m? }.
 * Legacy single-secretbox files carry a 32-byte key; MCF2 files carry the
 * 48-byte FileKey material (key || chunk prefix).
 */
import nacl from 'tweetnacl';

export const MCF2_KEY_MATERIAL_LEN = 48;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[b0 >> 2];
    out += B64[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? B64[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? B64[b2 & 63] : '=';
  }
  return out;
}

export function base64ToBytes(value) {
  if (typeof value !== 'string') throw new Error('base64 value must be a string');
  const clean = value.replace(/\s+/g, '');
  if (clean.length % 4 !== 0) throw new Error('invalid base64 length');
  const out = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64.indexOf(clean[i]);
    const c1 = B64.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : B64.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : B64.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error('invalid base64 character');
    out.push((c0 << 2) | (c1 >> 4));
    if (clean[i + 2] !== '=') out.push(((c1 & 15) << 4) | (c2 >> 2));
    if (clean[i + 3] !== '=') out.push(((c2 & 3) << 6) | c3);
  }
  return new Uint8Array(out);
}

export function parseFileMessageContent(plain) {
  if (typeof plain !== 'string' || plain.indexOf('{') !== 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(plain);
  } catch (e) {
    return null;
  }
  if (!parsed || parsed.mc !== 2 || typeof parsed.t !== 'string') return null;
  let fileKey = null;
  let mcf2Key = null;
  if (typeof parsed.k === 'string') {
    try {
      const k = base64ToBytes(parsed.k);
      if (k.length === nacl.secretbox.keyLength) fileKey = k;
      else if (k.length === MCF2_KEY_MATERIAL_LEN) mcf2Key = k;
    } catch (e) {
      fileKey = null;
      mcf2Key = null;
    }
  }
  return {
    text: parsed.t,
    fileKey,
    mcf2Key,
    mimeType: typeof parsed.m === 'string' ? parsed.m : null,
    hasFileKey: fileKey !== null || mcf2Key !== null,
  };
}

export function buildFileMessageContent(name, fileKeyMaterial, mimeType) {
  if (!fileKeyMaterial) return null;
  const payload = { mc: 2, t: String(name || 'Файл'), k: bytesToBase64(fileKeyMaterial) };
  if (mimeType && typeof mimeType === 'string') payload.m = mimeType;
  return JSON.stringify(payload);
}

export function wrapFileKeyForDevices(keyMaterial, devices) {
  if (!(keyMaterial instanceof Uint8Array) || keyMaterial.length === 0) return [];
  const entries = [];
  for (const device of devices || []) {
    if (!device || !device.keyId || !device.publicKey) continue;
    let recipientPk;
    try {
      recipientPk = base64ToBytes(device.publicKey);
    } catch (e) {
      continue;
    }
    if (recipientPk.length !== nacl.box.publicKeyLength) continue;
    const ephemeral = nacl.box.keyPair();
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const box = nacl.box(keyMaterial, nonce, recipientPk, ephemeral.secretKey);
    const wrapped = new Uint8Array(nonce.length + box.length);
    wrapped.set(nonce, 0);
    wrapped.set(box, nonce.length);
    entries.push({
      keyId: String(device.keyId),
      alg: 'x25519-box',
      epk: bytesToBase64(ephemeral.publicKey),
      wrappedKey: bytesToBase64(wrapped),
    });
  }
  return entries;
}

export function unwrapFileKeyFromDevice(entry, secretKey) {
  if (!entry || !entry.epk || !entry.wrappedKey || !(secretKey instanceof Uint8Array)) return null;
  try {
    const epk = base64ToBytes(entry.epk);
    const wrapped = base64ToBytes(entry.wrappedKey);
    const nonce = wrapped.slice(0, nacl.box.nonceLength);
    const box = wrapped.slice(nacl.box.nonceLength);
    const opened = nacl.box.open(box, nonce, epk, secretKey);
    return opened ? new Uint8Array(opened) : null;
  } catch (e) {
    return null;
  }
}

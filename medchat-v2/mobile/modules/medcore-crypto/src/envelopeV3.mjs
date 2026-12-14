/**
 * Envelope v3 (client) — signed AEAD envelope with an optional hybrid
 * post-quantum mode.
 *
 * This is the JavaScript implementation of the contract defined and tested in
 * `medchat-v2/core/src/pq_envelope.rs`. Rust is the reference; this module must
 * stay byte-compatible with it, and `__tests__/envelopeV3.test.mjs` proves it
 * against `core/test-vectors/envelope_v3.json` (Rust-generated) and against a
 * JS-generated fixture that the Rust test opens in the other direction.
 *
 * Why not just call the Rust core here? React Native/Hermes cannot run the
 * WebAssembly build, and the UniFFI native build needs the Android NDK and
 * Xcode. The primitives below are the same ones the Rust core uses, so the
 * formats interop; the native path can be added later without changing the
 * wire format.
 *
 * Crypto: X25519 (classic) or X25519 + ML-KEM-768 (hybrid) -> HKDF-SHA256 ->
 * XChaCha20-Poly1305 with canonical AAD, plus an Ed25519 signature over
 * AAD || ciphertext so the relay and the receiver can both check the sender.
 */

import { x25519, ed25519 } from '@noble/curves/ed25519';
import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { ml_kem768 } from '@noble/post-quantum/ml-kem';

export const ENVELOPE_V3 = 3;
export const X25519_LEN = 32;
export const NONCE_LEN = 24;
export const SIG_LEN = 64;
export const MLKEM768_CT_LEN = 1088;
export const MLKEM768_EK_LEN = 1184;
export const MLKEM768_DK_LEN = 2400;
export const PQ_WIRE_VERSION = 1;
export const PQ_PUBLIC_KEY_LEN = X25519_LEN + MLKEM768_EK_LEN;
export const PQ_CIPHERTEXT_LEN = 1 + X25519_LEN + MLKEM768_CT_LEN;

const KDF_INFO_PREFIX = utf8('medchat/envelope/v3');
const AAD_PREFIX = utf8('medchat/aad/v3');
const PQ_HKDF_SALT = utf8('medchat/pq-hybrid/v1');
const PQ_HKDF_INFO = utf8('X25519-MLKEM768 shared secret');
const MODE_CLASSIC = 1;
const MODE_HYBRID = 2;

export const ALG_CLASSIC = 'x25519-xchacha20poly1305-ed25519';
export const ALG_HYBRID = 'pqxdh-mlkem768-x25519-xchacha20poly1305-ed25519';

export class EnvelopeError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'EnvelopeError';
    this.code = code;
  }
}

function utf8(value) {
  return new TextEncoder().encode(value);
}

export function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) {
    throw new EnvelopeError('Malformed', 'invalid hex');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value) {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(value, 'base64'));
  }
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function u64be(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), false);
  return out;
}

function lp(field) {
  return concat(u32be(field.length), field);
}

function modeOf(alg) {
  if (alg === ALG_CLASSIC) return { mode: 'classic', tag: MODE_CLASSIC };
  if (alg === ALG_HYBRID) return { mode: 'hybrid', tag: MODE_HYBRID };
  throw new EnvelopeError('UnknownMode', `unknown alg ${alg}`);
}

function randomBytes(length, random) {
  if (random) return random;
  const out = new Uint8Array(length);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  throw new EnvelopeError('NoRandomness', 'crypto.getRandomValues is unavailable');
}

/** Canonical AAD bytes; every implementation must produce the same bytes. */
export function aadBytes(envelope) {
  if (envelope.v !== ENVELOPE_V3) {
    throw new EnvelopeError('UnsupportedVersion', `unsupported version ${envelope.v}`);
  }
  const { tag } = modeOf(envelope.alg);
  const hasPqct = typeof envelope.pqct === 'string' && envelope.pqct.length > 0;
  if ((tag === MODE_HYBRID) !== hasPqct) {
    throw new EnvelopeError('ModeMismatch', 'alg and pqct disagree');
  }
  const epk = fromBase64(envelope.epk);
  const nonce = fromBase64(envelope.nonce);
  const pqct = hasPqct ? fromBase64(envelope.pqct) : new Uint8Array(0);
  if (epk.length !== X25519_LEN) throw new EnvelopeError('Malformed', 'epk length');
  if (nonce.length !== NONCE_LEN) throw new EnvelopeError('Malformed', 'nonce length');

  return concat(
    AAD_PREFIX,
    new Uint8Array([0, tag]),
    lp(utf8(envelope.chat)),
    lp(utf8(envelope.fromUser)),
    lp(utf8(envelope.from)),
    lp(utf8(envelope.to)),
    lp(epk),
    lp(pqct),
    u64be(envelope.seq),
    lp(nonce)
  );
}

function signedBytes(envelope) {
  return concat(aadBytes(envelope), lp(fromBase64(envelope.ct)));
}

function kdfContext(envelope, tag) {
  return concat(
    KDF_INFO_PREFIX,
    new Uint8Array([0, tag]),
    lp(utf8(envelope.chat)),
    lp(utf8(envelope.fromUser)),
    lp(utf8(envelope.from)),
    lp(utf8(envelope.to))
  );
}

function deriveKey(material, context) {
  return hkdf(sha256, material, new Uint8Array(32), context, 32);
}

/** PQ hybrid shared secret exactly as `pq.rs::derive_shared_secret` builds it. */
function pqHybridSecret(dhSecret, mlkemSecret) {
  return hkdf(sha256, concat(dhSecret, mlkemSecret), PQ_HKDF_SALT, PQ_HKDF_INFO, 32);
}

/**
 * Seal `plaintext`.
 *
 * @param {object} params
 * @param {{userId: string, keyId: string, signingSecretKey: Uint8Array}} params.sender
 * @param {string} params.recipientKeyId
 * @param {{x25519: Uint8Array, pq?: Uint8Array}} params.recipient  published keys
 * @param {string} params.chatId
 * @param {number} params.seq  per-device monotonic counter
 * @param {'classic'|'hybrid'} [params.mode]
 * @param {string|Uint8Array} params.plaintext
 * @param {{ephemeral?: Uint8Array, nonce?: Uint8Array}} [params.randomness]
 */
export function seal(params) {
  const {
    sender,
    recipientKeyId,
    recipient,
    chatId,
    seq,
    mode = 'classic',
    plaintext,
    randomness = {},
  } = params;

  if (!sender?.userId || !sender?.keyId || !sender?.signingSecretKey) {
    throw new EnvelopeError('InvalidArgument', 'sender identity is incomplete');
  }
  if (!recipientKeyId || !chatId) {
    throw new EnvelopeError('InvalidArgument', 'recipientKeyId and chatId are required');
  }
  if (mode === 'hybrid' && !(recipient?.pq instanceof Uint8Array)) {
    throw new EnvelopeError(
      'Kem',
      'hybrid mode needs a published PQ key for the recipient; refusing to fall back to classic'
    );
  }
  if (!(recipient?.x25519 instanceof Uint8Array) || recipient.x25519.length !== X25519_LEN) {
    throw new EnvelopeError('InvalidArgument', 'recipient x25519 key is required');
  }

  let material;
  let epk;
  let pqct = null;
  if (mode === 'hybrid') {
    const ephemeralSecret = randomBytes(X25519_LEN, randomness.ephemeral);
    epk = x25519.getPublicKey(ephemeralSecret);
    const dh = x25519.getSharedSecret(ephemeralSecret, recipient.x25519);
    if (recipient.pq.length !== MLKEM768_EK_LEN) {
      throw new EnvelopeError('Kem', 'published PQ key has the wrong length');
    }
    const encapsulated = ml_kem768.encapsulate(recipient.pq);
    material = pqHybridSecret(dh, encapsulated.sharedSecret);
    pqct = toBase64(concat(new Uint8Array([PQ_WIRE_VERSION]), epk, encapsulated.cipherText));
  } else {
    const ephemeralSecret = randomBytes(X25519_LEN, randomness.ephemeral);
    epk = x25519.getPublicKey(ephemeralSecret);
    material = x25519.getSharedSecret(ephemeralSecret, recipient.x25519);
  }

  const envelope = {
    v: ENVELOPE_V3,
    alg: mode === 'hybrid' ? ALG_HYBRID : ALG_CLASSIC,
    chat: chatId,
    fromUser: sender.userId,
    from: sender.keyId,
    to: recipientKeyId,
    seq,
    epk: toBase64(epk),
    nonce: '',
    ct: '',
    sig: '',
  };
  if (pqct) envelope.pqct = pqct;

  const tag = mode === 'hybrid' ? MODE_HYBRID : MODE_CLASSIC;
  const key = deriveKey(material, kdfContext(envelope, tag));
  const nonce = randomBytes(NONCE_LEN, randomness.nonce);
  envelope.nonce = toBase64(nonce);

  const body =
    typeof plaintext === 'string' ? utf8(plaintext) : plaintext;
  if (!(body instanceof Uint8Array)) {
    throw new EnvelopeError('InvalidArgument', 'plaintext must be a string or Uint8Array');
  }
  const ct = xchacha20poly1305(key, nonce, aadBytes(envelope)).encrypt(body);
  envelope.ct = toBase64(ct);
  envelope.sig = toBase64(ed25519.sign(signedBytes(envelope), sender.signingSecretKey));
  return envelope;
}

/** Verify the sender's Ed25519 signature. The relay runs this too. */
export function verifyEnvelope(envelope, senderSigningPublicKey) {
  const sig = fromBase64(envelope.sig || '');
  if (sig.length !== SIG_LEN) throw new EnvelopeError('Malformed', 'sig length');
  const ok = ed25519.verify(sig, signedBytes(envelope), senderSigningPublicKey);
  if (!ok) throw new EnvelopeError('BadSignature', 'signature does not verify');
  return true;
}

/**
 * Verify, authenticate and decrypt an envelope.
 *
 * @param {object} params
 * @param {object} params.envelope
 * @param {{x25519Secret: Uint8Array, pqSecret?: Uint8Array}} params.recipient
 * @param {Uint8Array} params.senderSigningPublicKey
 * @param {boolean} [params.requireHybrid]
 */
export function open(params) {
  const { envelope, recipient, senderSigningPublicKey, requireHybrid = false } = params;
  if (envelope?.v !== ENVELOPE_V3) {
    throw new EnvelopeError('UnsupportedVersion', `unsupported version ${envelope?.v}`);
  }
  const { mode, tag } = modeOf(envelope.alg);
  if (mode === 'classic' && (requireHybrid || recipient?.pqSecret)) {
    throw new EnvelopeError(
      'DowngradeRejected',
      'classic envelope for a recipient that supports the PQ mode'
    );
  }
  verifyEnvelope(envelope, senderSigningPublicKey);

  const epk = fromBase64(envelope.epk);
  let material;
  if (mode === 'hybrid') {
    const wire = fromBase64(envelope.pqct);
    if (wire[0] !== PQ_WIRE_VERSION) {
      throw new EnvelopeError('ModeMismatch', `pq wire version ${wire[0]}`);
    }
    if (wire.length !== PQ_CIPHERTEXT_LEN) throw new EnvelopeError('Malformed', 'pqct length');
    for (let i = 0; i < X25519_LEN; i++) {
      if (wire[1 + i] !== epk[i]) {
        throw new EnvelopeError('ModeMismatch', 'epk does not match the PQ ciphertext');
      }
    }
    if (!(recipient?.pqSecret instanceof Uint8Array)) {
      throw new EnvelopeError('DowngradeRejected', 'no PQ secret key on this device');
    }
    const dh = x25519.getSharedSecret(recipient.x25519Secret, epk);
    const mlkemSecret = ml_kem768.decapsulate(
      wire.subarray(1 + X25519_LEN),
      recipient.pqSecret
    );
    material = pqHybridSecret(dh, mlkemSecret);
  } else {
    if (epk.length !== X25519_LEN) throw new EnvelopeError('Malformed', 'epk length');
    material = x25519.getSharedSecret(recipient.x25519Secret, epk);
  }

  const key = deriveKey(material, kdfContext(envelope, tag));
  const nonce = fromBase64(envelope.nonce);
  try {
    return xchacha20poly1305(key, nonce, aadBytes(envelope)).decrypt(fromBase64(envelope.ct));
  } catch {
    throw new EnvelopeError('OpenFailed', 'ciphertext did not authenticate');
  }
}

/** Sliding replay window, identical to `pq_envelope::ReplayWindow`. */
export class ReplayWindow {
  constructor() {
    this.highest = 0n;
    this.bitmap = 0n;
    this.seenAny = false;
  }

  static get WINDOW() {
    return 64n;
  }

  checkAndMark(seq) {
    const value = BigInt(seq);
    if (!this.seenAny) {
      this.seenAny = true;
      this.highest = value;
      this.bitmap = 1n;
      return true;
    }
    if (value > this.highest) {
      const shift = value - this.highest;
      this.bitmap = shift >= ReplayWindow.WINDOW ? 1n : (this.bitmap << shift) | 1n;
      this.highest = value;
      return true;
    }
    const behind = this.highest - value;
    if (behind >= ReplayWindow.WINDOW) return false;
    const bit = 1n << behind;
    if ((this.bitmap & bit) !== 0n) return false;
    this.bitmap |= bit;
    return true;
  }

  toJSON() {
    return {
      highest: this.highest.toString(),
      bitmap: this.bitmap.toString(),
      seenAny: this.seenAny,
    };
  }

  static fromJSON(value) {
    const window = new ReplayWindow();
    window.highest = BigInt(value.highest);
    window.bitmap = BigInt(value.bitmap);
    window.seenAny = Boolean(value.seenAny);
    return window;
  }
}

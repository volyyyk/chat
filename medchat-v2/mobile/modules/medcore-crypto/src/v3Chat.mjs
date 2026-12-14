/**
 * Device fan-out for envelope v3 (mobile client).
 *
 * Same contract as the web module in `web/src/services/v3Chat.js`: the relay
 * verifier, the Rust core and both clients must agree byte for byte, so this
 * file mirrors the web implementation and the parity test opens envelopes
 * across the two.
 *
 * `envelopeV3.mjs` seals one envelope for one device. A chat message has to
 * reach every active device of every participant, so this module builds the
 * per-device bundle the relay accepts (`{ v: 3, envelopes: [...] }`), picks the
 * mode per recipient (hybrid for devices that published an ML-KEM key, classic
 * otherwise) and opens incoming envelopes with replay protection.
 *
 * Fail-closed rules, all of which are downgrade or delivery paths if relaxed:
 *   * every active device of every participant except the sender must appear
 *     exactly once — a missing device would silently stop receiving messages;
 *   * a device that published a PQ key always gets a hybrid envelope, and a
 *     caller asking for hybrid mode gets an error instead of a classic fallback;
 *   * a classic envelope addressed to a device that holds a PQ secret key is
 *     rejected on open (see `open()` in envelopeV3.mjs);
 *   * `seq` is per sender and monotonic, and a repeated or too-old `seq` is
 *     rejected before the plaintext reaches the UI.
 */

import { x25519, ed25519 } from '@noble/curves/ed25519';
import { ml_kem768 } from '@noble/post-quantum/ml-kem';
import {
  ENVELOPE_V3,
  EnvelopeError,
  MLKEM768_DK_LEN,
  MLKEM768_EK_LEN,
  ReplayWindow,
  open,
  seal,
  verifyEnvelope,
} from './envelopeV3.mjs';

const X25519_LEN = 32;

export class V3ChatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'V3ChatError';
    this.code = code;
  }
}

function isBytes(value) {
  return value instanceof Uint8Array;
}

function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(value) {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(value, 'base64'));
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Generate the material one device needs for v3: an X25519 exchange key (the
 * one already used as `publicKey`), an Ed25519 signing key and, optionally, an
 * ML-KEM-768 key for the hybrid mode. Secrets stay on the device.
 */
export function createDeviceIdentity({ withPq = false, randomness = {} } = {}) {
  const x25519SecretKey = randomness.x25519SecretKey || x25519.utils.randomSecretKey();
  const signingSecretKey = randomness.signingSecretKey || ed25519.utils.randomSecretKey();
  let pq = null;
  if (randomness.pq) {
    // Restoring a stored identity: the ML-KEM public key cannot be recomputed
    // from the secret key here, so both halves travel together.
    pq = { secretKey: randomness.pq.secretKey, publicKey: randomness.pq.publicKey };
  } else if (withPq) {
    const keyPair = ml_kem768.keygen();
    pq = { secretKey: keyPair.secretKey, publicKey: keyPair.publicKey };
  }
  return {
    x25519SecretKey,
    publicKey: x25519.getPublicKey(x25519SecretKey),
    signingSecretKey,
    signingPublicKey: ed25519.getPublicKey(signingSecretKey),
    pq,
  };
}

/** Public halves of an identity in the shape `POST /api/keys` expects. */
export function publishedIdentity(identity) {
  if (!identity?.publicKey || !identity?.signingPublicKey) {
    throw new V3ChatError('InvalidIdentity', 'identity is missing its exchange or signing key');
  }
  if (identity.pq && !identity.pq.publicKey) {
    // The ML-KEM public half cannot be recomputed from the secret, so a stored
    // identity without it must be regenerated rather than published half-empty.
    throw new V3ChatError('InvalidIdentity', 'PQ key has no public half');
  }
  const pqPublicKey = identity.pq
    ? toBase64(concat(identity.publicKey, identity.pq.publicKey))
    : null;
  return {
    publicKey: toBase64(identity.publicKey),
    signingPublicKey: toBase64(identity.signingPublicKey),
    pqPublicKey,
  };
}

/** Serialised identity for the encrypted client vault. */
export function serializeIdentity(identity) {
  return {
    x25519SecretKey: toBase64(identity.x25519SecretKey),
    signingSecretKey: toBase64(identity.signingSecretKey),
    pqSecretKey: identity.pq ? toBase64(identity.pq.secretKey) : null,
    pqPublicKey: identity.pq?.publicKey ? toBase64(identity.pq.publicKey) : null,
  };
}

export function deserializeIdentity(value) {
  if (!value?.x25519SecretKey || !value?.signingSecretKey) {
    throw new V3ChatError('InvalidIdentity', 'stored identity is incomplete');
  }
  const x25519SecretKey = fromBase64(value.x25519SecretKey);
  const pqSecretKey = value.pqSecretKey ? fromBase64(value.pqSecretKey) : null;
  const pqPublicKey = value.pqPublicKey ? fromBase64(value.pqPublicKey) : null;
  if (x25519SecretKey.length !== X25519_LEN) {
    throw new V3ChatError('InvalidIdentity', 'stored exchange key has the wrong length');
  }
  if (pqSecretKey && pqSecretKey.length !== MLKEM768_DK_LEN) {
    throw new V3ChatError('InvalidIdentity', 'stored PQ key has the wrong length');
  }
  if (pqPublicKey && pqPublicKey.length !== MLKEM768_EK_LEN) {
    throw new V3ChatError('InvalidIdentity', 'stored PQ public key has the wrong length');
  }
  return {
    x25519SecretKey,
    publicKey: x25519.getPublicKey(x25519SecretKey),
    signingSecretKey: fromBase64(value.signingSecretKey),
    signingPublicKey: ed25519.getPublicKey(fromBase64(value.signingSecretKey)),
    pq: pqSecretKey && pqPublicKey ? { secretKey: pqSecretKey, publicKey: pqPublicKey } : null,
    // A record written before the public half was stored: the caller has to
    // regenerate instead of publishing a PQ key it cannot address envelopes to.
    pqIncomplete: Boolean(pqSecretKey && !pqPublicKey),
  };
}

/**
 * Recipients of one message: every active device of the chat except the
 * sender's own device. Duplicate or malformed devices are an error, not a
 * silent skip — a device that is not in the bundle stops receiving messages.
 */
export function selectRecipients(devices, senderKeyId) {
  if (!Array.isArray(devices)) {
    throw new V3ChatError('InvalidDevice', 'device list is required');
  }
  const seen = new Set();
  const recipients = [];
  for (const device of devices) {
    if (!device?.keyId || !device?.publicKey) {
      throw new V3ChatError('InvalidDevice', 'device is missing keyId or publicKey');
    }
    if (device.keyId === senderKeyId) continue;
    if (seen.has(device.keyId)) {
      throw new V3ChatError('InvalidDevice', `device ${device.keyId} is listed twice`);
    }
    seen.add(device.keyId);
    recipients.push(device);
  }
  if (recipients.length === 0) {
    throw new V3ChatError('NoDevices', 'no other active device to encrypt for');
  }
  return recipients;
}

function recipientMaterial(device) {
  const x25519Public = fromBase64(device.publicKey);
  if (x25519Public.length !== X25519_LEN) {
    throw new V3ChatError('InvalidDevice', `device ${device.keyId} has a malformed exchange key`);
  }
  if (!device.pqPublicKey) return { x25519: x25519Public };
  const hybrid = fromBase64(device.pqPublicKey);
  if (hybrid.length !== X25519_LEN + ml_kem768.publicKeyLen) {
    throw new V3ChatError('InvalidDevice', `device ${device.keyId} has a malformed PQ key`);
  }
  // The published hybrid key carries the same X25519 key; a mismatch means the
  // directory was tampered with, so refuse instead of encrypting to two keys.
  for (let i = 0; i < X25519_LEN; i += 1) {
    if (hybrid[i] !== x25519Public[i]) {
      throw new V3ChatError(
        'MismatchedKeys',
        `device ${device.keyId} published an X25519 key that does not match its PQ key`
      );
    }
  }
  return { x25519: x25519Public, pq: hybrid.subarray(X25519_LEN) };
}

/**
 * Build the v3 bundle for one message.
 *
 * @param {object} params
 * @param {string} params.chatId
 * @param {{userId: string, keyId: string, signingSecretKey: Uint8Array}} params.sender
 * @param {Array<{userId: string, keyId: string, publicKey: string, pqPublicKey?: string|null}>} params.devices
 * @param {string|Uint8Array} params.plaintext
 * @param {number} params.seq monotonic per sender
 * @param {boolean} [params.requireHybrid] fail instead of falling back to classic
 */
export function buildDeviceBundle(params) {
  const { chatId, sender, devices, plaintext, seq, requireHybrid = false } = params;
  if (!chatId) throw new V3ChatError('InvalidArgument', 'chatId is required');
  if (!sender?.userId || !sender?.keyId || !isBytes(sender?.signingSecretKey)) {
    throw new V3ChatError('InvalidIdentity', 'sender identity is incomplete');
  }
  if (!Number.isInteger(seq) || seq < 1) {
    throw new V3ChatError('InvalidArgument', 'seq must be a positive integer');
  }
  const recipients = selectRecipients(devices, sender.keyId);
  if (requireHybrid) {
    const classicOnly = recipients.filter((device) => !device.pqPublicKey);
    if (classicOnly.length > 0) {
      throw new V3ChatError(
        'DowngradeRejected',
        'hybrid mode needs a PQ key from every device, missing: '
          + classicOnly.map((device) => device.keyId).join(', ')
      );
    }
  }

  const envelopes = recipients.map((device) =>
    seal({
      sender,
      recipientKeyId: device.keyId,
      recipient: recipientMaterial(device),
      chatId,
      seq,
      mode: device.pqPublicKey ? 'hybrid' : 'classic',
      plaintext,
    })
  );

  return { v: ENVELOPE_V3, envelopes };
}

/** Devices in a bundle, for a client-side coverage check before sending. */
export function coveredDeviceIds(bundle) {
  return (bundle?.envelopes || []).map((envelope) => envelope.to);
}

/**
 * Open one incoming envelope addressed to this device.
 *
 * `guard` is a `ChatReplayGuard`; when given, a repeated or too-old `seq` from
 * the same sender is rejected. The window is marked only after the ciphertext
 * authenticated, so a tampered message cannot burn a sequence number.
 */
export function openDeviceEnvelope(params) {
  const { envelope, identity, senderSigningPublicKey, guard } = params;
  if (!identity?.x25519SecretKey) {
    throw new V3ChatError('InvalidIdentity', 'this device has no exchange key');
  }
  if (params.keyId && envelope?.to !== params.keyId) {
    throw new V3ChatError('WrongDevice', 'envelope is addressed to another device');
  }
  const signingKey = typeof senderSigningPublicKey === 'string'
    ? fromBase64(senderSigningPublicKey)
    : senderSigningPublicKey;
  const plaintext = open({
    envelope,
    recipient: {
      x25519Secret: identity.x25519SecretKey,
      pqSecret: identity.pq?.secretKey,
    },
    senderSigningPublicKey: signingKey,
  });
  if (guard) {
    if (!guard.checkAndMark(params.chatId || envelope.chat, envelope.from, envelope.seq)) {
      throw new V3ChatError('Replay', `seq ${envelope.seq} was already used for this sender`);
    }
  }
  return new TextDecoder().decode(plaintext);
}

/**
 * Per-sender replay state, keyed by chat and sending device. `toJSON()` feeds
 * the encrypted client vault; `fromJSON()` restores it after a restart so a
 * reload cannot replay old messages.
 */
export class ChatReplayGuard {
  constructor(state = {}) {
    this.windows = new Map();
    for (const [key, value] of Object.entries(state)) {
      this.windows.set(key, ReplayWindow.fromJSON(value));
    }
  }

  static key(chatId, from) {
    return `${chatId}:${from}`;
  }

  windowFor(chatId, from) {
    const key = ChatReplayGuard.key(chatId, from);
    let window = this.windows.get(key);
    if (!window) {
      window = new ReplayWindow();
      this.windows.set(key, window);
    }
    return window;
  }

  checkAndMark(chatId, from, seq) {
    return this.windowFor(chatId, from).checkAndMark(seq);
  }

  toJSON() {
    const out = {};
    for (const [key, window] of this.windows) out[key] = window.toJSON();
    return out;
  }
}

/** Verify an envelope's signature without decrypting (relay parity check). */
export function checkSenderSignature(envelope, senderSigningPublicKey) {
  const key = typeof senderSigningPublicKey === 'string'
    ? fromBase64(senderSigningPublicKey)
    : senderSigningPublicKey;
  try {
    verifyEnvelope(envelope, key);
    return true;
  } catch (error) {
    if (error instanceof EnvelopeError) return false;
    throw error;
  }
}

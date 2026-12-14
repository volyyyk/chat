/**
 * Chunked file encryption (MCF2) — JavaScript client.
 *
 * Web copy of the mobile module (`mobile/modules/medcore-crypto/src/
 * fileCrypto.mjs`), both a mirror of `medchat-v2/core/src/file_crypto.rs`:
 * the same nonce layout
 * (16-byte per-file prefix || u64 big-endian chunk index), the same AAD
 * (file id, index, plaintext length) and the same XChaCha20-Poly1305 chunks.
 * `scripts/fileCrypto.test.mjs` and the mobile test pin both copies to the
 * same Rust vectors, so a chunk uploaded from mobile opens in web and back.
 *
 * The relay only ever stores these ciphertext chunks plus a manifest of sizes;
 * the per-file key travels to each device inside an envelope v3 message.
 */

import { xchacha20poly1305 } from '@noble/ciphers/chacha';
import { EnvelopeError } from './envelopeV3.mjs';

export const FILE_FORMAT_VERSION = 2;
export const FILE_KEY_LEN = 32;
export const CHUNK_PREFIX_LEN = 16;
export const CHUNK_NONCE_LEN = CHUNK_PREFIX_LEN + 8;
export const TAG_LEN = 16;
export const DEFAULT_CHUNK_SIZE = 1024 * 1024;

const AAD_PREFIX = new TextEncoder().encode('medchat/file/v2');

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

function random(length) {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export class FileCryptoError extends EnvelopeError {
  constructor(code, message) {
    super(code, message);
    this.name = 'FileCryptoError';
  }
}

export class FileKey {
  constructor(key, prefix) {
    if (key.length !== FILE_KEY_LEN) throw new FileCryptoError('Malformed', 'file key length');
    if (prefix.length !== CHUNK_PREFIX_LEN) {
      throw new FileCryptoError('Malformed', 'chunk prefix length');
    }
    this.key = key;
    this.prefix = prefix;
  }

  static generate() {
    return new FileKey(random(FILE_KEY_LEN), random(CHUNK_PREFIX_LEN));
  }

  static fromParts(key, prefix) {
    return new FileKey(key, prefix);
  }

  /** 48 bytes (key || prefix) for the envelope that hands the file to a device. */
  export() {
    return concat(this.key, this.prefix);
  }

  static import(bytes) {
    if (bytes.length !== FILE_KEY_LEN + CHUNK_PREFIX_LEN) {
      throw new FileCryptoError('Malformed', 'file key material length');
    }
    return new FileKey(bytes.slice(0, FILE_KEY_LEN), bytes.slice(FILE_KEY_LEN));
  }

  nonce(index) {
    return concat(this.prefix, u64be(index));
  }

  aad(fileId, index, plainLen) {
    return concat(
      AAD_PREFIX,
      new Uint8Array([0]),
      lp(new TextEncoder().encode(fileId)),
      u64be(index),
      u64be(plainLen)
    );
  }

  encryptChunk(fileId, index, plaintext) {
    const body = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : plaintext;
    if (!(body instanceof Uint8Array)) {
      throw new FileCryptoError('Malformed', 'chunk must be bytes');
    }
    if (body.length === 0 || body.length > DEFAULT_CHUNK_SIZE) {
      throw new FileCryptoError('ChunkMismatch', 'chunk exceeds the size limit');
    }
    return xchacha20poly1305(this.key, this.nonce(index), this.aad(fileId, index, body.length))
      .encrypt(body);
  }

  decryptChunk(fileId, index, ciphertext) {
    if (!(ciphertext instanceof Uint8Array) || ciphertext.length < TAG_LEN + 1) {
      throw new FileCryptoError('ChunkMismatch', 'ciphertext is too short');
    }
    const plainLen = ciphertext.length - TAG_LEN;
    try {
      return xchacha20poly1305(
        this.key,
        this.nonce(index),
        this.aad(fileId, index, plainLen)
      ).decrypt(ciphertext);
    } catch {
      throw new FileCryptoError('ChunkAuthFailed', 'chunk did not authenticate');
    }
  }
}

/** Structural checks the relay can do without any key material. */
export function validateManifest(manifest) {
  if (manifest?.v !== FILE_FORMAT_VERSION) {
    throw new FileCryptoError('CompleteManifestInvalid', 'version');
  }
  if (!(manifest.chunkSize > 0) || manifest.chunkSize > DEFAULT_CHUNK_SIZE) {
    throw new FileCryptoError('CompleteManifestInvalid', 'chunkSize');
  }
  if (!(manifest.totalChunks > 0)) {
    throw new FileCryptoError('CompleteManifestInvalid', 'totalChunks');
  }
  if (manifest.plainSize > manifest.totalChunks * manifest.chunkSize) {
    throw new FileCryptoError('CompleteManifestInvalid', 'plainSize');
  }
  const keys = Array.isArray(manifest.wrappedKeys) ? manifest.wrappedKeys : [];
  if (!keys.some((entry) => typeof entry?.keyId === 'string' && entry.keyId.length > 0)) {
    throw new FileCryptoError('CompleteManifestInvalid', 'wrappedKeys');
  }
  return true;
}

export function expectedChunkLen(manifest, index) {
  if (index < 0 || index >= manifest.totalChunks) {
    throw new FileCryptoError('ChunkOutOfRange', `chunk ${index}`);
  }
  const start = index * manifest.chunkSize;
  const remaining = Math.max(0, manifest.plainSize - start);
  return Math.min(remaining, manifest.chunkSize) + TAG_LEN;
}

/** Which chunks a resumed download still needs. */
export function downloadPlan(totalChunks, present) {
  const seen = new Array(totalChunks).fill(false);
  for (const index of present) {
    if (Number.isInteger(index) && index >= 0 && index < totalChunks) seen[index] = true;
  }
  const missing = [];
  seen.forEach((done, index) => {
    if (!done) missing.push(index);
  });
  return { complete: missing.length === 0, missing };
}

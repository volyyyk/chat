'use strict';

/**
 * Resumable chunked file transport (MCF2).
 *
 * The server stores opaque encrypted chunks plus a structural manifest of
 * sizes (no key material, no plaintext). Chunk index, length and the file id
 * are authenticated by the client's AEAD (see core/src/file_crypto.rs), so a
 * relay cannot shuffle, truncate or move chunks between files without the
 * recipient failing to decrypt.
 */

const CHUNK_FORMAT_VERSION = 2;
const CHUNK_SIZE_LIMIT = 1024 * 1024;
const TAG_LEN = 16;
const MAX_TOTAL_CHUNKS = 100000;
const MAX_CHUNKED_FILE_BYTES = (() => {
  const configured = Number.parseInt(process.env.MAX_CHUNKED_FILE_BYTES || '', 10);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : 2 * 1024 * 1024 * 1024;
})();
const CHUNK_PREFIX = '.chunks/';
const MANIFEST_MAX_JSON_BYTES = 64 * 1024;

const ALLOWED_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo',
  'audio/mpeg', 'audio/wav', 'audio/ogg',
  'audio/m4a', 'audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/webm',
  'application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain', 'application/json', 'application/xml', 'application/octet-stream',
  'application/zip', 'application/x-rar-compressed', 'application/x-7z-compressed', 'application/gzip',
];

function deriveFileType(mimeType) {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (mimeType.startsWith('application/pdf')) return 'document';
  if (mimeType.startsWith('application/zip') || mimeType.startsWith('application/x-rar')) return 'archive';
  return 'document';
}

function manifestError(reason) {
  const error = new Error(`Complete manifest invalid: ${reason}`);
  error.code = 'CompleteManifestInvalid';
  return error;
}

function isPositiveSafeInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

/** Structural checks the relay can do without any key material. */
function validateChunkManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw manifestError('manifest');
  }
  if (manifest.v !== CHUNK_FORMAT_VERSION) throw manifestError('version');
  if (!isPositiveSafeInt(manifest.chunkSize) || manifest.chunkSize > CHUNK_SIZE_LIMIT) {
    throw manifestError('chunkSize');
  }
  if (!isPositiveSafeInt(manifest.totalChunks) || manifest.totalChunks > MAX_TOTAL_CHUNKS) {
    throw manifestError('totalChunks');
  }
  if (!isPositiveSafeInt(manifest.plainSize) || manifest.plainSize > MAX_CHUNKED_FILE_BYTES) {
    throw manifestError('plainSize');
  }
  if (manifest.totalChunks !== Math.ceil(manifest.plainSize / manifest.chunkSize)) {
    throw manifestError('totalChunks');
  }
  const keys = Array.isArray(manifest.wrappedKeys) ? manifest.wrappedKeys : [];
  if (!keys.some((entry) => typeof entry?.keyId === 'string' && entry.keyId.length > 0)) {
    throw manifestError('wrappedKeys');
  }
  let serialized;
  try {
    serialized = JSON.stringify(manifest);
  } catch {
    throw manifestError('manifest');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MANIFEST_MAX_JSON_BYTES) {
    throw manifestError('manifest');
  }
  return true;
}

function normalizeChunkManifest(manifest) {
  validateChunkManifest(manifest);
  return {
    v: CHUNK_FORMAT_VERSION,
    chunkSize: manifest.chunkSize,
    totalChunks: manifest.totalChunks,
    plainSize: manifest.plainSize,
    wrappedKeys: manifest.wrappedKeys
      .filter((entry) => typeof entry?.keyId === 'string' && entry.keyId.length > 0)
      .map((entry) => {
        const copy = { keyId: String(entry.keyId).slice(0, 200) };
        if (typeof entry.alg === 'string') copy.alg = entry.alg.slice(0, 64);
        if (typeof entry.epk === 'string') copy.epk = entry.epk.slice(0, 128);
        if (typeof entry.wrappedKey === 'string') copy.wrappedKey = entry.wrappedKey;
        return copy;
      }),
  };
}

function expectedChunkLen(manifest, index) {
  if (!Number.isInteger(index) || index < 0 || index >= manifest.totalChunks) {
    const error = new Error(`Chunk out of range: ${index}`);
    error.code = 'ChunkOutOfRange';
    throw error;
  }
  const remaining = Math.max(0, manifest.plainSize - index * manifest.chunkSize);
  return Math.min(remaining, manifest.chunkSize) + TAG_LEN;
}

function totalCipherSize(manifest) {
  return manifest.plainSize + manifest.totalChunks * TAG_LEN;
}

function chunkObjectKey(storagePath, index) {
  return `${storagePath}${CHUNK_PREFIX}${String(index).padStart(6, '0')}`;
}

function chunkPrefix(storagePath) {
  return `${storagePath}${CHUNK_PREFIX}`;
}

function parseChunkIndex(key, storagePath) {
  const prefix = chunkPrefix(storagePath);
  const name = typeof key === 'string' ? key : key?.Key || key?.name;
  if (typeof name !== 'string' || !name.startsWith(prefix)) return null;
  const suffix = name.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return null;
  return Number.parseInt(suffix, 10);
}

function listPresentChunkIndexes(objects, storagePath) {
  const indexes = new Set();
  for (const object of objects || []) {
    const index = parseChunkIndex(object, storagePath);
    if (index !== null) indexes.add(index);
  }
  return [...indexes].sort((a, b) => a - b);
}

/** Which chunks a resumed upload or download still needs. */
function downloadPlan(totalChunks, present) {
  const seen = new Array(totalChunks).fill(false);
  for (const index of present || []) {
    if (Number.isInteger(index) && index >= 0 && index < totalChunks) seen[index] = true;
  }
  const missing = [];
  seen.forEach((done, index) => {
    if (!done) missing.push(index);
  });
  return { complete: missing.length === 0, missing };
}

function isChunkedFile(file) {
  return !!(file && file.metadata && typeof file.metadata === 'object' && file.metadata.chunked
    && typeof file.metadata.chunked === 'object');
}

/**
 * Remove every stored chunk of a chunked file. Used by deletion and expiry
 * paths; no-op for ordinary single-object files.
 */
async function removeChunkObjects(minioClient, bucket, storagePath) {
  if (!minioClient || typeof minioClient.listObjects !== 'function') return 0;
  const objects = await minioClient.listObjects(bucket, chunkPrefix(storagePath));
  for (const object of objects) {
    const key = object.Key || object.name;
    if (key) await minioClient.removeObject(bucket, key);
  }
  return objects.length;
}

module.exports = {
  CHUNK_FORMAT_VERSION,
  CHUNK_SIZE_LIMIT,
  TAG_LEN,
  MAX_TOTAL_CHUNKS,
  MAX_CHUNKED_FILE_BYTES,
  ALLOWED_MIME_TYPES,
  deriveFileType,
  validateChunkManifest,
  normalizeChunkManifest,
  expectedChunkLen,
  totalCipherSize,
  chunkObjectKey,
  chunkPrefix,
  listPresentChunkIndexes,
  downloadPlan,
  isChunkedFile,
  removeChunkObjects,
};

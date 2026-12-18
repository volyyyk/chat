/**
 * Resumable MCF2 transfer driver.
 *
 * Pure transport logic built on top of `fileCrypto.mjs`: the relay only sees
 * ciphertext chunks plus a structural manifest, so this module never sends a
 * file key or plaintext. Every chunk is authenticated against the server
 * assigned file id and its index, so a resuming transfer can safely skip
 * chunks the server already holds and still detect a tampered or truncated
 * download on the recipient's side.
 */
import {
  DEFAULT_CHUNK_SIZE,
  FILE_FORMAT_VERSION,
  FileCryptoError,
  FileKey,
  validateManifest,
  expectedChunkLen,
  downloadPlan,
} from './fileCrypto.mjs';

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 300;

export function buildChunkManifest(plainSize, {
  chunkSize = DEFAULT_CHUNK_SIZE,
  wrappedKeys,
} = {}) {
  if (!Number.isSafeInteger(plainSize) || plainSize < 1) {
    throw new FileCryptoError('Malformed', 'plain size must be a positive integer');
  }
  const manifest = {
    v: FILE_FORMAT_VERSION,
    chunkSize,
    totalChunks: Math.ceil(plainSize / chunkSize),
    plainSize,
    wrappedKeys,
  };
  validateManifest(manifest);
  return manifest;
}

function isRetryableError(error) {
  if (!error) return false;
  if (error.status === 429) return true;
  if (typeof error.status === 'number') return error.status >= 500;
  return true;
}

async function withRetry(operation, { maxAttempts = DEFAULT_MAX_ATTEMPTS, retryDelayMs = DEFAULT_RETRY_DELAY_MS } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (!isRetryableError(error) || attempt === maxAttempts) throw error;
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
      }
    }
  }
  throw lastError;
}

function assertBytes(value) {
  if (!(value instanceof Uint8Array)) {
    throw new FileCryptoError('Malformed', 'chunk payload must be bytes');
  }
}

/**
 * Encrypt and upload missing chunks of `bytes`, resuming from chunks the
 * server already reports as stored. Adapters: listUploaded(fileId),
 * putChunk(fileId, index, ciphertext), completeUpload(fileId).
 */
export async function uploadChunkedFile({
  fileId,
  bytes,
  key,
  manifest,
  listUploaded,
  putChunk,
  completeUpload,
  onProgress,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
}) {
  validateManifest(manifest);
  if (!(key instanceof FileKey)) {
    throw new FileCryptoError('Malformed', 'file key is required');
  }
  if (!(bytes instanceof Uint8Array)) {
    throw new FileCryptoError('Malformed', 'file bytes are required');
  }
  if (bytes.length !== manifest.plainSize) {
    throw new FileCryptoError('ChunkMismatch', 'file length does not match manifest');
  }
  const present = await listUploaded(fileId);
  const plan = downloadPlan(manifest.totalChunks, present);
  const retry = { maxAttempts, retryDelayMs };
  for (const index of plan.missing) {
    const start = index * manifest.chunkSize;
    const end = Math.min(start + manifest.chunkSize, manifest.plainSize);
    const ciphertext = key.encryptChunk(fileId, index, bytes.subarray(start, end));
    if (ciphertext.length !== expectedChunkLen(manifest, index)) {
      throw new FileCryptoError('ChunkMismatch', 'encrypted chunk length mismatch');
    }
    await withRetry(() => putChunk(fileId, index, ciphertext), retry);
    if (typeof onProgress === 'function') onProgress(index, manifest.totalChunks);
  }
  const completion = await withRetry(() => completeUpload(fileId), retry);
  if (!completion || completion.complete !== true) {
    throw new FileCryptoError('ChunkMismatch', 'server did not confirm the upload');
  }
  return { fileId, chunks: manifest.totalChunks };
}

/**
 * Download, authenticate and reassemble a chunked file. Every chunk is
 * authenticated against the file id, its index and its length, so a chunk
 * that was swapped, truncated or replayed fails before assembly completes.
 * Adapter: fetchChunk(fileId, index) returning ciphertext bytes.
 */
export async function downloadChunkedFile({
  fileId,
  manifest,
  key,
  fetchChunk,
  onProgress,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
}) {
  validateManifest(manifest);
  if (!(key instanceof FileKey)) {
    throw new FileCryptoError('Malformed', 'file key is required');
  }
  const retry = { maxAttempts, retryDelayMs };
  const output = new Uint8Array(manifest.plainSize);
  let offset = 0;
  for (let index = 0; index < manifest.totalChunks; index += 1) {
    const ciphertext = await withRetry(() => fetchChunk(fileId, index), retry);
    assertBytes(ciphertext);
    if (ciphertext.length !== expectedChunkLen(manifest, index)) {
      throw new FileCryptoError('ChunkMismatch', 'chunk length does not match manifest');
    }
    const plain = key.decryptChunk(fileId, index, ciphertext);
    if (offset + plain.length > manifest.plainSize) {
      throw new FileCryptoError('ChunkMismatch', 'decrypted data exceeds manifest size');
    }
    output.set(plain, offset);
    offset += plain.length;
    if (typeof onProgress === 'function') onProgress(index, manifest.totalChunks);
  }
  if (offset !== manifest.plainSize) {
    throw new FileCryptoError('ChunkMismatch', 'assembled length does not match manifest');
  }
  return output;
}

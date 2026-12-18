/**
 * MCF2 chunked file API adapter over `api.js`.
 *
 * The browser holds the FileKey; the server only receives ciphertext chunks.
 * A transfer can be interrupted at any chunk and resumed later: the server
 * reports which chunk indexes it already stored.
 */
import { api } from './api.js';
import { FileKey } from './fileCrypto.mjs';
import { buildChunkManifest, uploadChunkedFile, downloadChunkedFile } from './chunkedFile.mjs';

async function listStoredChunks(fileId) {
  const data = await api.get(`/api/files/${encodeURIComponent(fileId)}/chunks`);
  return Array.isArray(data?.chunks) ? data.chunks : [];
}

function chunkPath(fileId, index) {
  return `/api/files/${encodeURIComponent(fileId)}/chunks/${index}`;
}

/**
 * Encrypt `bytes` with `key` and upload them as an MCF2 chunked file.
 * `wrappedKeys` describes how recipients obtain the file key (opaque to the
 * server; never contains the bare key).
 */
export async function uploadMcf2File({
  bytes,
  key,
  wrappedKeys,
  originalFilename,
  mimeType,
  chatId = null,
  messageId = null,
  category = 'document',
  description = null,
  tags = [],
  autoDelete = false,
  deleteAfterDays = 3,
  onProgress,
  maxAttempts,
  retryDelayMs,
}) {
  const fileKey = key instanceof FileKey ? key : FileKey.import(key);
  const manifest = buildChunkManifest(bytes.length, { wrappedKeys });
  const init = await api.post('/api/files/chunked', {
    chatId,
    messageId,
    originalFilename,
    mimeType,
    manifest,
    category,
    description,
    tags,
    autoDelete,
    deleteAfterDays,
  });
  const fileId = init.id;
  await uploadChunkedFile({
    fileId,
    bytes,
    key: fileKey,
    manifest,
    listUploaded: listStoredChunks,
    putChunk: async (id, index, ciphertext) => {
      await api.putBytes(chunkPath(id, index), ciphertext);
    },
    completeUpload: (id) => api.post(`/api/files/${encodeURIComponent(id)}/chunks/complete`, {}),
    onProgress,
    maxAttempts,
    retryDelayMs,
  });
  return { id: fileId, manifest };
}

/** Download and decrypt a chunked file, resuming from already stored chunks. */
export async function downloadMcf2File({ fileId, manifest, key, onProgress, maxAttempts, retryDelayMs }) {
  const fileKey = key instanceof FileKey ? key : FileKey.import(key);
  const list = await api.get(`/api/files/${encodeURIComponent(fileId)}/chunks`);
  const serverManifest = list?.manifest || manifest;
  const bytes = await downloadChunkedFile({
    fileId,
    manifest: serverManifest,
    key: fileKey,
    fetchChunk: async (id, index) => {
      const { blob } = await api.bytes(chunkPath(id, index));
      return new Uint8Array(await blob.arrayBuffer());
    },
    onProgress,
    maxAttempts,
    retryDelayMs,
  });
  return { bytes, manifest: serverManifest };
}

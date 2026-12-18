/**
 * MCF2 chunked file API adapter for the mobile client (fetch-based).
 *
 * Mirrors `web/src/services/mcf2Transport.js`: the device holds the FileKey,
 * the relay only receives ciphertext chunks and a structural manifest. A
 * transfer interrupted at any chunk resumes from the indexes the server
 * already reports as stored.
 */
import '../utils/secureRandomPolyfill';
import { API_BASE_URL } from '../config/config';
import { FileKey } from '../../modules/medcore-crypto/src/fileCrypto.mjs';
import {
  buildChunkManifest,
  uploadChunkedFile,
  downloadChunkedFile,
} from '../../modules/medcore-crypto/src/chunkedFile.mjs';

function toArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function chunkPath(fileId, index) {
  return `/api/files/${encodeURIComponent(fileId)}/chunks/${index}`;
}

function createClient(token) {
  const authHeaders = token ? { Authorization: 'Bearer ' + token } : {};

  const requestJson = async (method, path, body) => {
    const response = await fetch(API_BASE_URL + path, {
      method,
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error((data && (data.message || data.error)) || 'Ошибка сервера (' + response.status + ')');
      error.status = response.status;
      throw error;
    }
    return data;
  };

  const putBytes = async (path, bytes) => {
    const response = await fetch(API_BASE_URL + path, {
      method: 'PUT',
      headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
      body: toArrayBuffer(bytes),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const error = new Error((data && (data.message || data.error)) || 'Ошибка загрузки фрагмента (' + response.status + ')');
      error.status = response.status;
      throw error;
    }
    return response.json().catch(() => null);
  };

  const getBytes = async (path) => {
    const response = await fetch(API_BASE_URL + path, {
      method: 'GET',
      headers: authHeaders,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const error = new Error((data && (data.message || data.error)) || 'Ошибка скачивания фрагмента (' + response.status + ')');
      error.status = response.status;
      throw error;
    }
    return new Uint8Array(await response.arrayBuffer());
  };

  return { requestJson, putBytes, getBytes };
}

/**
 * Encrypt `bytes` with `key` and upload them as an MCF2 chunked file.
 * `wrappedKeys` describes how recipients obtain the file key (opaque to the
 * server; never contains the bare key).
 */
export async function uploadMcf2File({
  token,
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
  visibility,
  onProgress,
  maxAttempts,
  retryDelayMs,
}) {
  const client = createClient(token);
  const fileKey = key instanceof FileKey ? key : FileKey.import(key);
  const manifest = buildChunkManifest(bytes.length, { wrappedKeys });
  const initBody = {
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
  };
  if (visibility) initBody.visibility = visibility;
  const init = await client.requestJson('POST', '/api/files/chunked', initBody);
  const fileId = init.id;
  await uploadChunkedFile({
    fileId,
    bytes,
    key: fileKey,
    manifest,
    listUploaded: async (id) => {
      const data = await client.requestJson('GET', `/api/files/${encodeURIComponent(id)}/chunks`);
      return Array.isArray(data?.chunks) ? data.chunks : [];
    },
    putChunk: async (id, index, ciphertext) => {
      await client.putBytes(chunkPath(id, index), ciphertext);
    },
    completeUpload: (id) => client.requestJson('POST', `/api/files/${encodeURIComponent(id)}/chunks/complete`, {}),
    onProgress,
    maxAttempts,
    retryDelayMs,
  });
  return { id: fileId, manifest };
}

/** Download and decrypt a chunked file, resuming from already stored chunks. */
export async function downloadMcf2File({ token, fileId, manifest, key, onProgress, maxAttempts, retryDelayMs }) {
  const client = createClient(token);
  const fileKey = key instanceof FileKey ? key : FileKey.import(key);
  const list = await client.requestJson('GET', `/api/files/${encodeURIComponent(fileId)}/chunks`);
  const serverManifest = list?.manifest || manifest;
  const bytes = await downloadChunkedFile({
    fileId,
    manifest: serverManifest,
    key: fileKey,
    fetchChunk: (id, index) => client.getBytes(chunkPath(id, index)),
    onProgress,
    maxAttempts,
    retryDelayMs,
  });
  return { bytes, manifest: serverManifest };
}

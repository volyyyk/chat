import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildChunkManifest,
  uploadChunkedFile,
  downloadChunkedFile,
} from '../src/services/chunkedFile.mjs';
import { FileKey, FileCryptoError, DEFAULT_CHUNK_SIZE } from '../src/services/fileCrypto.mjs';
import nacl from 'tweetnacl';
import {
  buildFileMessageContent,
  parseFileMessageContent,
  wrapFileKeyForDevices,
  unwrapFileKeyFromDevice,
} from '../src/services/mcf2Message.mjs';

const FILE_ID = '11111111-2222-4333-8444-555555555555';
const WRAPPED = [{ keyId: 'envelope-key-1', alg: 'x25519-box', wrappedKey: 'opaque' }];

function makeBytes(length, seed = 7) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 31 + seed) % 256;
  return out;
}

function makeStore() {
  return new Map();
}

function adapters(store, { failOnce = new Set() } = {}) {
  return {
    listUploaded: async () => [...store.keys()],
    putChunk: async (fileId, index, ciphertext) => {
      if (failOnce.has(index)) {
        failOnce.delete(index);
        const error = new Error('network');
        throw error;
      }
      store.set(index, new Uint8Array(ciphertext));
    },
    completeUpload: async () => ({ complete: true }),
  };
}

test('manifest rejects chunk sizes above the 1 MiB protocol cap and canonicalizes count', () => {
  const manifest = buildChunkManifest(2500, { chunkSize: 1000, wrappedKeys: WRAPPED });
  assert.equal(manifest.v, 2);
  assert.equal(manifest.totalChunks, 3);
  assert.equal(manifest.plainSize, 2500);
  assert.throws(
    () => buildChunkManifest(2500, { chunkSize: DEFAULT_CHUNK_SIZE + 1, wrappedKeys: WRAPPED }),
    (error) => error instanceof FileCryptoError
  );
  assert.throws(
    () => buildChunkManifest(2500, { chunkSize: 1000, wrappedKeys: [] }),
    (error) => error instanceof FileCryptoError
  );
});

test('upload encrypts chunks, resumes from stored ones and retries transient chunk failures', async () => {
  const bytes = makeBytes(150, 3);
  const key = FileKey.generate();
  const manifest = buildChunkManifest(bytes.length, { chunkSize: 64, wrappedKeys: WRAPPED });
  const store = makeStore();
  store.set(1, new Uint8Array(64 + 16));

  const uploaded = [];
  const adaptersFixed = adapters(store, { failOnce: new Set([2]) });
  const progress = [];
  const result = await uploadChunkedFile({
    fileId: FILE_ID,
    bytes,
    key,
    manifest,
    ...adaptersFixed,
    putChunk: async (fileId, index, ciphertext) => {
      uploaded.push({ index, length: ciphertext.length });
      await adaptersFixed.putChunk(fileId, index, ciphertext);
    },
    retryDelayMs: 1,
    onProgress: (index, total) => progress.push([index, total]),
  });

  assert.deepEqual(result, { fileId: FILE_ID, chunks: 3 });
  // Chunk 1 was already on the server: only 0 and 2 are uploaded.
  assert.deepEqual(uploaded.map((item) => item.index), [0, 2, 2]);
  assert.equal(uploaded[0].length, 64 + 16);
  assert.equal(uploaded[1].length, 22 + 16);
  assert.equal(store.get(0).length, 80);
  assert.equal(store.get(2).length, 38);
  assert.deepEqual(progress, [[0, 3], [2, 3]]);
  // The uploaded chunk is ciphertext, not plaintext.
  assert.notDeepEqual(store.get(0).slice(0, 10), bytes.slice(0, 10));
});

test('download reassembles the exact original bytes in order', async () => {
  const bytes = makeBytes(150, 5);
  const key = FileKey.generate();
  const manifest = buildChunkManifest(bytes.length, { chunkSize: 64, wrappedKeys: WRAPPED });
  const store = makeStore();
  await uploadChunkedFile({ fileId: FILE_ID, bytes, key, manifest, ...adapters(store), retryDelayMs: 1 });

  const fetched = [];
  const assembled = await downloadChunkedFile({
    fileId: FILE_ID,
    manifest,
    key,
    fetchChunk: async (_fileId, index) => {
      fetched.push(index);
      return store.get(index);
    },
    retryDelayMs: 1,
  });
  assert.deepEqual(assembled, bytes);
  assert.deepEqual(fetched, [0, 1, 2]);
});

test('download retries a transient chunk fetch failure', async () => {
  const bytes = makeBytes(150, 9);
  const key = FileKey.generate();
  const manifest = buildChunkManifest(bytes.length, { chunkSize: 64, wrappedKeys: WRAPPED });
  const store = makeStore();
  await uploadChunkedFile({ fileId: FILE_ID, bytes, key, manifest, ...adapters(store), retryDelayMs: 1 });

  let failedOnce = false;
  const assembled = await downloadChunkedFile({
    fileId: FILE_ID,
    manifest,
    key,
    fetchChunk: async (_fileId, index) => {
      if (index === 1 && !failedOnce) {
        failedOnce = true;
        const error = new Error('network');
        error.status = 503;
        throw error;
      }
      return store.get(index);
    },
    retryDelayMs: 1,
  });
  assert.deepEqual(assembled, bytes);
  assert.equal(failedOnce, true);
});

test('tampered ciphertext fails authentication and truncated chunks fail length checks', async () => {
  const bytes = makeBytes(150, 11);
  const key = FileKey.generate();
  const manifest = buildChunkManifest(bytes.length, { chunkSize: 64, wrappedKeys: WRAPPED });
  const store = makeStore();
  await uploadChunkedFile({ fileId: FILE_ID, bytes, key, manifest, ...adapters(store), retryDelayMs: 1 });

  const tampered = new Map(store);
  const bad = new Uint8Array(tampered.get(1));
  bad[5] ^= 0x01;
  tampered.set(1, bad);
  await assert.rejects(
    downloadChunkedFile({
      fileId: FILE_ID,
      manifest,
      key,
      fetchChunk: async (_fileId, index) => tampered.get(index),
      retryDelayMs: 1,
    }),
    (error) => error instanceof FileCryptoError && error.code === 'ChunkAuthFailed'
  );

  const truncated = new Map(store);
  truncated.set(2, truncated.get(2).slice(0, -1));
  await assert.rejects(
    downloadChunkedFile({
      fileId: FILE_ID,
      manifest,
      key,
      fetchChunk: async (_fileId, index) => truncated.get(index),
      retryDelayMs: 1,
    }),
    (error) => error instanceof FileCryptoError && error.code === 'ChunkMismatch'
  );
});

test('upload refuses bytes that do not match the manifest size', async () => {
  const key = FileKey.generate();
  const manifest = buildChunkManifest(150, { chunkSize: 64, wrappedKeys: WRAPPED });
  await assert.rejects(
    uploadChunkedFile({
      fileId: FILE_ID,
      bytes: makeBytes(149),
      key,
      manifest,
      ...adapters(makeStore()),
      retryDelayMs: 1,
    }),
    (error) => error instanceof FileCryptoError && error.code === 'ChunkMismatch'
  );
});

test('file message carries the 48-byte MCF2 key and manifest wraps it per device', () => {
  const key = FileKey.generate();
  const material = key.export();
  assert.equal(material.length, 48);

  const content = buildFileMessageContent('анализ.pdf', material, 'application/pdf');
  const parsed = parseFileMessageContent(content);
  assert.equal(parsed.text, 'анализ.pdf');
  assert.equal(parsed.mimeType, 'application/pdf');
  assert.deepEqual(parsed.mcf2Key, material);
  assert.equal(parsed.fileKey, null);
  assert.equal(parsed.hasFileKey, true);

  const device = nacl.box.keyPair();
  const entries = wrapFileKeyForDevices(material, [
    { keyId: 'dev-1', publicKey: Buffer.from(device.publicKey).toString('base64') },
    { keyId: 'dev-2', publicKey: 'not-a-valid-key' },
  ]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].keyId, 'dev-1');
  assert.equal(entries[0].alg, 'x25519-box');
  assert.ok(entries[0].epk);
  assert.deepEqual(unwrapFileKeyFromDevice(entries[0], device.secretKey), material);
  assert.equal(unwrapFileKeyFromDevice(entries[0], nacl.box.keyPair().secretKey), null);
});

test('legacy 32-byte file message still parses as secretbox key', () => {
  const legacyKey = nacl.randomBytes(32);
  const content = JSON.stringify({ mc: 2, t: 'photo.jpg', k: Buffer.from(legacyKey).toString('base64'), m: 'image/jpeg' });
  const parsed = parseFileMessageContent(content);
  assert.deepEqual(parsed.fileKey, legacyKey);
  assert.equal(parsed.mcf2Key, null);
  assert.equal(parsed.hasFileKey, true);
});

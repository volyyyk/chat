// Контракт файловых чанков MCF2: JS обязан шифровать байт-в-байт как Rust.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  DEFAULT_CHUNK_SIZE,
  FileKey,
  downloadPlan,
  expectedChunkLen,
  validateManifest,
} from '../fileCrypto.mjs';
import {
  buildChunkManifest,
  uploadChunkedFile,
  downloadChunkedFile,
} from '../chunkedFile.mjs';
import {
  buildFileMessageContent,
  parseFileMessageContent,
  wrapFileKeyForDevices,
  unwrapFileKeyFromDevice,
} from '../mcf2Message.mjs';
import nacl from 'tweetnacl';

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(
  readFileSync(resolve(here, '../../../../../core/test-vectors/file_crypto.json'), 'utf8')
);

const key = FileKey.import(Buffer.from(vectors.fileKeyHex, 'hex'));

test('чанки шифруются идентично Rust', () => {
  for (const chunk of vectors.chunks) {
    const plain = Buffer.from(chunk.plaintextBase64, 'base64');
    const ciphertext = key.encryptChunk(vectors.fileId, chunk.index, plain);
    assert.equal(
      Buffer.from(ciphertext).toString('base64'),
      chunk.ciphertextBase64,
      `chunk ${chunk.index}`
    );
  }
});

test('расшифровка и sha256 по всему файлу совпадают с Rust', () => {
  const hash = createHash('sha256');
  for (const chunk of vectors.chunks) {
    const ciphertext = Buffer.from(chunk.ciphertextBase64, 'base64');
    hash.update(ciphertext);
    const plain = key.decryptChunk(vectors.fileId, chunk.index, ciphertext);
    assert.equal(Buffer.from(plain).toString('base64'), chunk.plaintextBase64);
  }
  assert.equal(hash.digest('hex'), vectors.ciphertextSha256);
});

test('чанк, перенесённый в другой файл или индекс, не расшифровывается', () => {
  const chunk = vectors.chunks[0];
  const ciphertext = Buffer.from(chunk.ciphertextBase64, 'base64');
  assert.throws(
    () => key.decryptChunk('file-other', chunk.index, ciphertext),
    (e) => e.code === 'ChunkAuthFailed'
  );
  assert.throws(
    () => key.decryptChunk(vectors.fileId, chunk.index + 1, ciphertext),
    (e) => e.code === 'ChunkAuthFailed'
  );
});

test('ключ экспортируется и импортируется без потерь (48 байт)', () => {
  const exported = key.export();
  assert.equal(exported.length, 48);
  const restored = FileKey.import(exported);
  const chunk = vectors.chunks[1];
  const ciphertext = Buffer.from(chunk.ciphertextBase64, 'base64');
  assert.equal(
    Buffer.from(restored.decryptChunk(vectors.fileId, chunk.index, ciphertext)).toString('base64'),
    chunk.plaintextBase64
  );
});

test('манифест валидируется теми же правилами, что в Rust', () => {
  assert.equal(validateManifest(vectors.manifest), true);
  assert.throws(
    () => validateManifest({ ...vectors.manifest, plainSize: 10 ** 9 }),
    (e) => e.code === 'CompleteManifestInvalid'
  );
  assert.throws(
    () => validateManifest({ ...vectors.manifest, wrappedKeys: [] }),
    (e) => e.code === 'CompleteManifestInvalid'
  );
});

test('ожидаемая длина чанка и план докачки', () => {
  assert.equal(expectedChunkLen(vectors.manifest, 0), vectors.manifest.plainSize + 16);
  assert.throws(
    () => expectedChunkLen(vectors.manifest, 99),
    (e) => e.code === 'ChunkOutOfRange'
  );
  const plan = downloadPlan(3, [0, 2]);
  assert.equal(plan.complete, false);
  assert.deepEqual(plan.missing, [1]);
  assert.equal(downloadPlan(3, [0, 1, 2]).complete, true);
});

test('MCF2-транспорт возобновляет загрузку после обрыва и расшифровывает файл', async () => {
  const fileId = '11111111-2222-3333-4444-555555555555';
  const plainSize = 2500000;
  const plain = new Uint8Array(plainSize);
  for (let i = 0; i < plainSize; i += 1) plain[i] = i % 251;
  const fileKey = FileKey.generate();
  const manifest = buildChunkManifest(plainSize, {
    wrappedKeys: [{ keyId: 'device-a', alg: 'x25519-box', epk: 'AA==', wrappedKey: 'AA==' }],
  });
  assert.ok(manifest.totalChunks >= 2);
  const stored = new Map();
  stored.set(0, fileKey.encryptChunk(fileId, 0, plain.subarray(0, manifest.chunkSize)));
  let dropped = false;
  const putIndexes = [];
  let completeCalls = 0;
  await uploadChunkedFile({
    fileId,
    bytes: plain,
    key: fileKey,
    manifest,
    listUploaded: async () => Array.from(stored.keys()),
    putChunk: async (_id, index, ciphertext) => {
      putIndexes.push(index);
      if (index === 1 && !dropped) {
        dropped = true;
        throw Object.assign(new Error('dropped'), { status: 503 });
      }
      stored.set(index, ciphertext);
    },
    completeUpload: async () => {
      completeCalls += 1;
      return { complete: true };
    },
    retryDelayMs: 1,
  });
  assert.equal(dropped, true);
  assert.equal(putIndexes.includes(0), false, 'already stored chunk must not be re-uploaded');
  assert.equal(stored.size, manifest.totalChunks);
  assert.equal(completeCalls, 1);
  const downloaded = await downloadChunkedFile({
    fileId,
    manifest,
    key: fileKey,
    fetchChunk: async (_id, index) => stored.get(index),
    retryDelayMs: 1,
  });
  assert.equal(Buffer.compare(Buffer.from(downloaded), Buffer.from(plain)), 0);
});

test('MCF2-сообщение несёт 48-байтный ключ, упакованный под устройство', () => {
  const fileKey = FileKey.generate();
  const device = nacl.box.keyPair();
  const wrapped = wrapFileKeyForDevices(fileKey.export(), [
    { keyId: 'device-a', publicKey: Buffer.from(device.publicKey).toString('base64') },
  ]);
  assert.equal(wrapped.length, 1);
  const opened = unwrapFileKeyFromDevice(wrapped[0], device.secretKey);
  assert.equal(Buffer.compare(Buffer.from(opened), Buffer.from(fileKey.export())), 0);
  const stranger = nacl.box.keyPair();
  assert.equal(unwrapFileKeyFromDevice(wrapped[0], stranger.secretKey), null);

  const content = buildFileMessageContent('снимок.png', fileKey.export(), 'image/png');
  const parsed = parseFileMessageContent(content);
  assert.equal(parsed.text, 'снимок.png');
  assert.equal(parsed.fileKey, null);
  assert.equal(parsed.mcf2Key.length, 48);
  assert.equal(Buffer.compare(Buffer.from(parsed.mcf2Key), Buffer.from(fileKey.export())), 0);
  // legacy 32-byte key still parses as a single-secretbox file
  const legacy = parseFileMessageContent(buildFileMessageContent('старый.bin', new Uint8Array(32).fill(7), ''));
  assert.equal(legacy.fileKey.length, 32);
  assert.equal(legacy.mcf2Key, null);
});

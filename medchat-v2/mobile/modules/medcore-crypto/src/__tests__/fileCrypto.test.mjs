// Контракт файловых чанков MCF2: JS обязан шифровать байт-в-байт как Rust.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  FileKey,
  downloadPlan,
  expectedChunkLen,
  validateManifest,
} from '../fileCrypto.mjs';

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

// Контракт файловых чанков MCF2 для web: те же Rust-векторы, что у mobile.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { FileKey, downloadPlan, validateManifest } from '../src/services/fileCrypto.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(
  readFileSync(resolve(here, '../../core/test-vectors/file_crypto.json'), 'utf8')
);
const key = FileKey.import(Buffer.from(vectors.fileKeyHex, 'hex'));

test('web: чанки шифруются байт-в-байт как в Rust', () => {
  for (const chunk of vectors.chunks) {
    const plain = Buffer.from(chunk.plaintextBase64, 'base64');
    assert.equal(
      Buffer.from(key.encryptChunk(vectors.fileId, chunk.index, plain)).toString('base64'),
      chunk.ciphertextBase64,
      `chunk ${chunk.index}`
    );
  }
});

test('web: расшифровка чужим fileId отклоняется, план докачки работает', () => {
  const chunk = vectors.chunks[0];
  assert.throws(
    () => key.decryptChunk('file-other', chunk.index, Buffer.from(chunk.ciphertextBase64, 'base64')),
    (e) => e.code === 'ChunkAuthFailed'
  );
  assert.deepEqual(downloadPlan(3, [0]).missing, [1, 2]);
  assert.equal(validateManifest(vectors.manifest), true);
});

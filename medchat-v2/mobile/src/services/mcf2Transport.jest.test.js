/**
 * MCF2 transport on mobile: ciphertext chunks only, resume from server
 * state, and download reassembles the original bytes.
 */
jest.mock('../utils/secureRandomPolyfill', () => ({}));
jest.mock('../config/config', () => ({ API_BASE_URL: 'https://api.example.test' }));

const { FileKey } = require('../../modules/medcore-crypto/src/fileCrypto.mjs');
const { uploadMcf2File, downloadMcf2File } = require('./mcf2Transport');

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function bytesResponse(bytes) {
  return {
    ok: true,
    status: 200,
    json: async () => ({}),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

const BASE = 'https://api.example.test';

afterEach(() => {
  delete global.fetch;
});

test('uploadMcf2File шифрует чанки, пропускает уже сохранённые и подтверждает завершение', async () => {
  const plainSize = 2500000;
  const plain = new Uint8Array(plainSize);
  for (let i = 0; i < plainSize; i += 1) plain[i] = i % 251;
  const key = FileKey.generate();
  const stored = new Map();
  const putIndexes = [];
  let initBody = null;

  global.fetch = jest.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    if (method === 'POST' && url === BASE + '/api/files/chunked') {
      initBody = JSON.parse(options.body);
      expect(options.headers.Authorization).toBe('Bearer jwt');
      expect(initBody.manifest.wrappedKeys[0].keyId).toBe('device-a');
      // server must never receive the bare file key
      expect(JSON.stringify(initBody)).not.toContain(Buffer.from(key.export()).toString('base64'));
      return jsonResponse(201, { id: 'file-1', manifest: initBody.manifest });
    }
    if (method === 'GET' && url === BASE + '/api/files/file-1/chunks') {
      return jsonResponse(200, { chunks: Array.from(stored.keys()), manifest: null });
    }
    const putMatch = url.match(/\/api\/files\/file-1\/chunks\/(\d+)$/);
    if (method === 'PUT' && putMatch) {
      const index = Number(putMatch[1]);
      expect(options.headers['Content-Type']).toBe('application/octet-stream');
      putIndexes.push(index);
      stored.set(index, new Uint8Array(options.body));
      return jsonResponse(200, { chunk: index });
    }
    if (method === 'POST' && url === BASE + '/api/files/file-1/chunks/complete') {
      return jsonResponse(200, { complete: true });
    }
    throw new Error('unexpected ' + method + ' ' + url);
  });

  const result = await uploadMcf2File({
    token: 'jwt',
    bytes: plain,
    key,
    wrappedKeys: [{ keyId: 'device-a', alg: 'x25519-box', epk: 'AA==', wrappedKey: 'AA==' }],
    originalFilename: 'a.bin',
    mimeType: 'application/octet-stream',
    chatId: 'chat-1',
    retryDelayMs: 1,
  });

  expect(result.id).toBe('file-1');
  expect(result.manifest.totalChunks).toBeGreaterThanOrEqual(2);
  expect(stored.size).toBe(result.manifest.totalChunks);
  expect(new Set(putIndexes).size).toBe(putIndexes.length);

  // second upload with chunk 0 already stored resumes from chunk 1
  putIndexes.length = 0;
  await uploadMcf2File({
    token: 'jwt',
    bytes: plain,
    key,
    wrappedKeys: [{ keyId: 'device-a', alg: 'x25519-box', epk: 'AA==', wrappedKey: 'AA==' }],
    originalFilename: 'a.bin',
    mimeType: 'application/octet-stream',
    chatId: 'chat-1',
    retryDelayMs: 1,
  });
  expect(putIndexes.includes(0)).toBe(false);

  // download decrypts back to the original bytes
  global.fetch = jest.fn(async (url) => {
    if (url === BASE + '/api/files/file-1/chunks') {
      return jsonResponse(200, { chunks: Array.from(stored.keys()), manifest: result.manifest });
    }
    const getMatch = url.match(/\/api\/files\/file-1\/chunks\/(\d+)$/);
    if (getMatch) return bytesResponse(stored.get(Number(getMatch[1])));
    throw new Error('unexpected ' + url);
  });
  const downloaded = await downloadMcf2File({ token: 'jwt', fileId: 'file-1', key, retryDelayMs: 1 });
  expect(Buffer.compare(Buffer.from(downloaded.bytes), Buffer.from(plain))).toBe(0);
});

test('downloadMcf2File отклоняет подменённый чанк', async () => {
  const plain = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  const key = FileKey.generate();
  const manifest = {
    v: 2,
    chunkSize: 1048576,
    totalChunks: 1,
    plainSize: plain.length,
    wrappedKeys: [{ keyId: 'device-a', alg: 'x25519-box', epk: 'AA==', wrappedKey: 'AA==' }],
  };
  const ciphertext = key.encryptChunk('file-2', 0, plain);
  ciphertext[0] ^= 0xff;
  global.fetch = jest.fn(async (url) => {
    if (url === BASE + '/api/files/file-2/chunks') {
      return jsonResponse(200, { chunks: [0], manifest });
    }
    if (url === BASE + '/api/files/file-2/chunks/0') return bytesResponse(ciphertext);
    throw new Error('unexpected ' + url);
  });
  await expect(
    downloadMcf2File({ token: 'jwt', fileId: 'file-2', key, manifest, maxAttempts: 1, retryDelayMs: 1 })
  ).rejects.toThrow(/authenticate|ChunkMismatch|Malformed|Decrypt|auth/i);
});

/**
 * Device transfer contract: encrypted chunked upload, resume after a dropped
 * connection, integrity verification and full restore report.
 */

jest.mock('@react-native-async-storage/async-storage', () => ({
  setItem: jest.fn(async () => {}),
  getItem: jest.fn(async () => null),
}));
jest.mock('./secureStorage', () => ({
  setSecret: jest.fn(async () => {}),
  getSecret: jest.fn(async () => null),
  removeSecret: jest.fn(async () => {}),
  removeSecrets: jest.fn(async () => {}),
}));
jest.mock('../config/config', () => ({ API_BASE_URL: 'https://api.example.test' }));
jest.mock('./e2eCryptoService', () => ({
  bytesToBase64: (bytes) => Buffer.from(bytes).toString('base64'),
  base64ToBytes: (value) => new Uint8Array(Buffer.from(value, 'base64')),
  utf8Encode: (value) => new Uint8Array(Buffer.from(value, 'utf8')),
  utf8Decode: (bytes) => Buffer.from(bytes).toString('utf8'),
  getLocalKeyPair: jest.fn(async () => ({ publicKey: 'pub', secretKey: 'sec' })),
  importKeyPair: jest.fn(async () => {}),
}));
const mockExport = {
  chats: [{ id: 'chat-1', title: 'Иванов' }],
  messages: [
    { id: 'm-1', chatId: 'chat-1', content: 'привет' },
    { id: 'm-2', chatId: 'chat-1', content: 'ответ' },
    { id: 'm-3', chatId: 'chat-1', content: 'длинное вложение '.repeat(8000) },
  ],
  files: [
    { id: 'f-1', chatId: 'chat-1', filename: 'analiz.pdf', originalFilename: 'analiz.pdf', mimeType: 'application/pdf' },
    { id: 'f-2', chatId: 'chat-1', filename: 'gone.jpg', originalFilename: 'gone.jpg', mimeType: 'image/jpeg' },
  ],
  appointments: [],
  eprescriptions: [],
  settings: { theme: 'dark' },
};
const mockDb = {
  exportAllData: jest.fn(async () => JSON.parse(JSON.stringify(mockExport))),
  saveChat: jest.fn(async () => {}),
  saveMessage: jest.fn(async () => {}),
  saveFile: jest.fn(async () => {}),
  saveSetting: jest.fn(async () => {}),
};
jest.mock('./database', () => ({ databaseService: mockDb }));
const mockPersist = jest.fn(async () => {});
jest.mock('./fileVault', () => ({
  extensionForName: () => '.pdf',
  persistIncomingFile: (...args) => mockPersist(...args),
  readDurableFileBase64: jest.fn(async (fileId) => (fileId === 'f-1' ? Buffer.from('%PDF-test').toString('base64') : null)),
}));

const transfer = require('./transferService');

function createFakeServer() {
  const transfers = new Map();
  const calls = [];
  let dropOnce = true;
  const fetchMock = jest.fn(async (url, options = {}) => {
    const path = url.replace('https://api.example.test/api', '');
    const method = options.method || 'GET';
    const body = options.body ? JSON.parse(options.body) : {};
    calls.push({ method, path, body });
    const json = (status, data) => ({ ok: status >= 200 && status < 300, status, json: async () => data });

    if (path === '/guest/transfer/init' && method === 'POST') {
      const token = 'a'.repeat(64);
      transfers.set(token, { chunks: {}, totalChunks: null, payload: null, payloadSha512: null, manifest: null });
      return json(201, { token, expiresAt: new Date(Date.now() + 600000).toISOString() });
    }
    const m = path.match(/^\/guest\/transfer\/([a-f0-9]{64})\/(status|chunk|finalize)$/);
    if (m) {
      const t = transfers.get(m[1]);
      if (m[2] === 'status') {
        return json(200, { totalChunks: t.totalChunks, received: Object.keys(t.chunks).map(Number), complete: false });
      }
      if (m[2] === 'chunk') {
        // Simulate one network drop after the first chunk reached the server.
        if (body.index === 1 && dropOnce) {
          dropOnce = false;
          t.chunks[body.index] = body.data;
          throw new Error('network down');
        }
        t.totalChunks = body.totalChunks;
        t.chunks[body.index] = body.data;
        return json(200, { ok: true, index: body.index, received: Object.keys(t.chunks).map(Number) });
      }
      if (m[2] === 'finalize') {
        const joined = Object.keys(t.chunks).sort((a, b) => a - b).map((k) => t.chunks[k]).join('');
        const crypto = require('crypto');
        const actual = crypto.createHash('sha512').update(Buffer.from(joined, 'base64')).digest('hex');
        if (actual !== body.sha512) return json(400, { message: 'bad sha' });
        t.payload = joined;
        t.payloadSha512 = body.sha512;
        t.manifest = body.manifest;
        return json(200, { ok: true, sha512: actual });
      }
    }
    if (path === '/guest/transfer/consume') {
      const t = transfers.get(body.token);
      if (!t || !t.payload) return json(409, { message: 'not ready' });
      const payload = t.payload;
      t.payload = null;
      return json(200, {
        token: 'jwt',
        refreshToken: 'refresh',
        user: { id: 'user-1', role: 'doctor' },
        payload,
        payloadSha512: t.payloadSha512,
        manifest: t.manifest,
      });
    }
    return json(404, { message: 'not found' });
  });
  return { fetchMock, transfers, calls };
}

describe('transferService', () => {
  const originalFetch = global.fetch;
  beforeEach(() => {
    jest.clearAllMocks();
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('createTransfer encrypts chats/files/keys, resumes after a dropped chunk and finalizes with SHA-512', async () => {
    const server = createFakeServer();
    global.fetch = server.fetchMock;

    const created = await transfer.createTransfer('jwt', 'user-1');
    expect(created.qrValue.startsWith(transfer.TRANSFER_QR_PREFIX)).toBe(true);
    expect(created.manifest).toMatchObject({ chats: 1, messages: 3, files: 1, unavailableFiles: 1, leftOnOldDevice: 1 });

    const chunkCalls = server.calls.filter((c) => c.path.endsWith('/chunk'));
    // 2 chunks uploaded, chunk 1 retried once after the simulated drop.
    expect(chunkCalls.filter((c) => c.body.index === 0)).toHaveLength(1);
    expect(chunkCalls.filter((c) => c.body.index === 1)).toHaveLength(2);
    const statusCall = server.calls.find((c) => c.path.endsWith('/status'));
    expect(statusCall).toBeTruthy();
    const finalize = server.calls.find((c) => c.path.endsWith('/finalize'));
    expect(finalize.body.sha512).toMatch(/^[a-f0-9]{128}$/);
    expect(JSON.stringify(finalize.body.manifest)).not.toContain('привет');
  });

  test('receiveTransfer decrypts, restores chats/messages/files/settings and returns an honest report', async () => {
    const server = createFakeServer();
    global.fetch = server.fetchMock;
    const created = await transfer.createTransfer('jwt', 'user-1');
    const qr = transfer.parseTransferQr(created.qrValue);
    const applySession = jest.fn(async () => {});

    const result = await transfer.receiveTransfer(qr.token, qr.keyB64, applySession);

    expect(mockDb.saveChat).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat-1' }));
    expect(mockDb.saveMessage).toHaveBeenCalledTimes(3);
    expect(mockPersist).toHaveBeenCalledWith(expect.objectContaining({
      fileId: 'f-1',
      bytes: new Uint8Array(Buffer.from('%PDF-test')),
      extension: '.pdf',
    }));
    expect(mockDb.saveFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'f-1' }));
    expect(mockDb.saveFile).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'f-2' }));
    expect(mockDb.saveSetting).toHaveBeenCalledWith('theme', 'dark');
    expect(applySession).toHaveBeenCalledWith('jwt', expect.objectContaining({ id: 'user-1' }));
    expect(result.report).toMatchObject({
      chats: 1, messages: 3, files: 1, settings: 1, unavailableFiles: 1, leftOnOldDevice: 1,
    });
  });

  test('receiveTransfer rejects tampered ciphertext before touching local storage', async () => {
    const server = createFakeServer();
    global.fetch = server.fetchMock;
    const created = await transfer.createTransfer('jwt', 'user-1');
    const qr = transfer.parseTransferQr(created.qrValue);
    const token = qr.token;
    const entry = server.transfers.get(token);
    // Re-upload a finalized blob whose digest no longer matches the stored bytes.
    entry.payload = entry.payload.slice(0, -4) + 'AAAA';
    await expect(transfer.receiveTransfer(token, qr.keyB64, jest.fn()))
      .rejects.toThrow(/контрольная сумма/i);
    expect(mockDb.saveChat).not.toHaveBeenCalled();
  });
});

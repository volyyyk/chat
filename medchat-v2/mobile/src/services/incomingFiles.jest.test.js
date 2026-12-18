/**
 * Приём файлов: ack уходит только после долговременной записи.
 *
 * Тест держит продуктовое правило: пока байты не легли в documentDirectory,
 * серверная копия остаётся единственной, и подтверждать её удаление нельзя.
 */

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///documents/',
  cacheDirectory: 'file:///cache/',
  EncodingType: { Base64: 'base64' },
  getInfoAsync: jest.fn(),
  makeDirectoryAsync: jest.fn(),
  writeAsStringAsync: jest.fn(),
  copyAsync: jest.fn(),
  deleteAsync: jest.fn(),
  downloadAsync: jest.fn(),
}));

jest.mock('./e2eCryptoService', () => ({
  bytesToBase64: (bytes) => Buffer.from(bytes).toString('base64'),
  fetchAndDecryptFile: jest.fn(),
  getLocalKeyPair: jest.fn(),
}));

jest.mock('./relayAck', () => ({
  ackFileSaved: jest.fn(),
}));

jest.mock('./mcf2Transport', () => ({
  downloadMcf2File: jest.fn(),
}));

const FileSystem = require('expo-file-system/legacy');
const { fetchAndDecryptFile, getLocalKeyPair } = require('./e2eCryptoService');
const { ackFileSaved } = require('./relayAck');
const { downloadMcf2File } = require('./mcf2Transport');
const incoming = require('./incomingFiles');
const vault = require('./fileVault');

const E2E_ITEM = {
  id: 'message-1',
  fileKey: 'file-key-material',
  file: { id: 'file-1', url: '/api/files/file-1/download', name: 'снимок.pdf', type: 'application/pdf' },
};

let written;

beforeEach(() => {
  jest.clearAllMocks();
  incoming.resetIncomingFilesCache();
  written = new Set();
  FileSystem.getInfoAsync.mockImplementation(async (uri) =>
    written.has(uri) ? { exists: true, size: 7 } : { exists: false }
  );
  FileSystem.makeDirectoryAsync.mockImplementation(async (uri) => {
    written.add(uri);
  });
  FileSystem.writeAsStringAsync.mockImplementation(async (uri) => {
    written.add(uri);
  });
  FileSystem.copyAsync.mockImplementation(async ({ to }) => {
    written.add(to);
  });
  FileSystem.deleteAsync.mockResolvedValue(undefined);
  getLocalKeyPair.mockResolvedValue({ keyId: 'device-a' });
  ackFileSaved.mockResolvedValue({ acked: true });
});

test('durableFileUri builds a safe app-private path', () => {
  expect(vault.durableFileUri('file-1', '.pdf')).toBe('file:///documents/e2e-files/file-1.pdf');
  // Path traversal and odd characters cannot escape the vault.
  expect(vault.durableFileUri('../../etc/passwd', '.sh')).toBe('file:///documents/e2e-files/....etcpasswd.sh');
  expect(vault.durableFileUri('file-2', 'exe')).toBe('file:///documents/e2e-files/file-2.bin');
  expect(() => vault.durableFileUri('', '.pdf')).toThrow(/requires a file id/);
});

test('an already saved file is opened without ack being resent', async () => {
  written.add('file:///documents/e2e-files/file-1.pdf');

  const uri = await incoming.ensureDeliveredFile({
    item: E2E_ITEM,
    token: 'jwt',
    userId: 'user-1',
    request: jest.fn(),
  });

  expect(uri).toBe('file:///documents/e2e-files/file-1.pdf');
  expect(fetchAndDecryptFile).not.toHaveBeenCalled();
  expect(ackFileSaved).toHaveBeenCalledTimes(1);
});

test('the ack is sent only after the bytes are verified on disk', async () => {
  fetchAndDecryptFile.mockResolvedValue(Uint8Array.from([1, 2, 3]));

  const request = jest.fn();
  const uri = await incoming.ensureDeliveredFile({ item: E2E_ITEM, token: 'jwt', userId: 'user-1', request });

  expect(uri).toBe('file:///documents/e2e-files/file-1.pdf');
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(
    'file:///documents/e2e-files/file-1.pdf',
    Buffer.from([1, 2, 3]).toString('base64'),
    { encoding: 'base64' }
  );
  expect(ackFileSaved).toHaveBeenCalledWith({ request, fileId: 'file-1', deviceKeyId: 'device-a' });
  expect(FileSystem.writeAsStringAsync.mock.invocationCallOrder[0]).toBeLessThan(
    ackFileSaved.mock.invocationCallOrder[0]
  );
});

test('a failed durable write sends no ack and leaves the file unsaved', async () => {
  // Запись «прошла» без ошибки, но байтов на диске нет — это всё равно провал.
  FileSystem.writeAsStringAsync.mockResolvedValue(undefined);
  fetchAndDecryptFile.mockResolvedValue(Uint8Array.from([9]));

  await expect(
    incoming.ensureDeliveredFile({ item: E2E_ITEM, token: 'jwt', userId: 'user-1', request: jest.fn() })
  ).rejects.toThrow(/durable write did not land/);

  expect(ackFileSaved).not.toHaveBeenCalled();
});

test('an undecryptable payload sends no ack', async () => {
  fetchAndDecryptFile.mockResolvedValue(null);

  const uri = await incoming.ensureDeliveredFile({ item: E2E_ITEM, token: 'jwt', userId: 'user-1', request: jest.fn() });

  expect(uri).toBeNull();
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
  expect(ackFileSaved).not.toHaveBeenCalled();
});

test('legacy plaintext files are moved into the vault before the ack', async () => {
  FileSystem.downloadAsync.mockResolvedValue({ uri: 'file:///cache/e2e-view-message-2.pdf' });

  const item = { id: 'message-2', file: { id: 'file-2', url: '/api/files/file-2/download', type: 'application/pdf' } };
  const uri = await incoming.ensureDeliveredFile({ item, token: 'jwt', request: jest.fn() });

  expect(uri).toBe('file:///documents/e2e-files/file-2.pdf');
  expect(FileSystem.copyAsync).toHaveBeenCalledWith({
    from: 'file:///cache/e2e-view-message-2.pdf',
    to: 'file:///documents/e2e-files/file-2.pdf',
  });
  // Legacy files have no device envelope: the ack names no device key.
  expect(ackFileSaved).toHaveBeenCalledWith(expect.objectContaining({ fileId: 'file-2', deviceKeyId: '' }));
});

test('a document is confirmed once, even if two delivery paths race', async () => {
  written.add('file:///documents/e2e-files/file-1.pdf');
  const request = jest.fn();

  await Promise.all([
    incoming.ensureDeliveredFile({ item: E2E_ITEM, token: 'jwt', userId: 'user-1', request }),
    incoming.ensureDeliveredFile({ item: E2E_ITEM, token: 'jwt', userId: 'user-1', request }),
  ]);

  expect(ackFileSaved).toHaveBeenCalledTimes(1);
});

test('bytes fetched by the doctor screen are saved before the ack', async () => {
  const request = jest.fn();

  const uri = await incoming.saveFetchedFile({
    item: E2E_ITEM,
    file: E2E_ITEM.file,
    userId: 'user-1',
    request,
    bytes: Uint8Array.from([4, 5, 6]),
  });

  expect(uri).toBe('file:///documents/e2e-files/file-1.pdf');
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(
    'file:///documents/e2e-files/file-1.pdf',
    Buffer.from([4, 5, 6]).toString('base64'),
    { encoding: 'base64' }
  );
  expect(FileSystem.writeAsStringAsync.mock.invocationCallOrder[0]).toBeLessThan(
    ackFileSaved.mock.invocationCallOrder[0]
  );
  expect(ackFileSaved).toHaveBeenCalledWith({ request, fileId: 'file-1', deviceKeyId: 'device-a' });
});

test('a failed durable write of fetched bytes sends no ack', async () => {
  FileSystem.writeAsStringAsync.mockResolvedValue(undefined);

  await expect(
    incoming.saveFetchedFile({
      item: E2E_ITEM,
      file: E2E_ITEM.file,
      userId: 'user-1',
      request: jest.fn(),
      bytes: Uint8Array.from([7]),
    })
  ).rejects.toThrow(/durable write did not land/);

  expect(ackFileSaved).not.toHaveBeenCalled();
});

test('existingDurableUri reports a saved copy without touching the network', async () => {
  written.add('file:///documents/e2e-files/file-1.pdf');

  await expect(incoming.existingDurableUri({ item: E2E_ITEM, file: E2E_ITEM.file })).resolves.toBe(
    'file:///documents/e2e-files/file-1.pdf'
  );
  expect(FileSystem.writeAsStringAsync).not.toHaveBeenCalled();
  expect(ackFileSaved).not.toHaveBeenCalled();
  expect(fetchAndDecryptFile).not.toHaveBeenCalled();
});

test('existingDurableUri returns null when nothing is on disk yet', async () => {
  await expect(incoming.existingDurableUri({ item: E2E_ITEM, file: E2E_ITEM.file })).resolves.toBeNull();
});

test('MCF2-вложение скачивается через chunk API и подтверждается после записи', async () => {
  const mcf2Key = new Uint8Array(48).fill(1);
  const mcf2Item = { ...E2E_ITEM, fileKey: null, mcf2Key };
  downloadMcf2File.mockResolvedValue({ bytes: Uint8Array.from([4, 5, 6]), manifest: null });
  const request = jest.fn();

  const uri = await incoming.ensureDeliveredFile({ item: mcf2Item, token: 'jwt', userId: 'user-1', request });

  expect(uri).toBe('file:///documents/e2e-files/file-1.pdf');
  expect(downloadMcf2File).toHaveBeenCalledWith({ token: 'jwt', fileId: 'file-1', key: mcf2Key });
  expect(fetchAndDecryptFile).not.toHaveBeenCalled();
  expect(FileSystem.writeAsStringAsync).toHaveBeenCalledWith(
    'file:///documents/e2e-files/file-1.pdf',
    Buffer.from([4, 5, 6]).toString('base64'),
    { encoding: 'base64' }
  );
  expect(ackFileSaved).toHaveBeenCalledWith({ request, fileId: 'file-1', deviceKeyId: 'device-a' });
  expect(FileSystem.writeAsStringAsync.mock.invocationCallOrder[0]).toBeLessThan(
    ackFileSaved.mock.invocationCallOrder[0]
  );
});

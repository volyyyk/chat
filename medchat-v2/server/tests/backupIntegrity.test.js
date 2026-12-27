/**
 * Чексуммы целостности бэкапов (этап 6): restoreBackup и verifyBackupPassword
 * сверяют SHA-256 шифротекста ДО расшифровки; createBackup фиксирует
 * metadata.checksum. Тест на моках моделей (без БД): реальный файл кладётся
 * в server/backups и удаляется после каждого кейса.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

jest.mock('../src/models', () => ({
  User: { findByPk: jest.fn() },
  File: { findAll: jest.fn() },
  Chat: {},
  Message: {},
  Backup: { findByPk: jest.fn(), create: jest.fn(), findAll: jest.fn(), count: jest.fn() },
  sequelize: { query: jest.fn(), transaction: jest.fn() },
}));
jest.mock('../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

const BackupService = require('../src/services/backupService');
const BackupController = require('../src/controllers/backupController');
const { sha256Hex } = require('../src/utils/checksum');
const { gzipCompress } = require('../src/utils/compress');
const models = require('../src/models');

const PASSWORD = 'Backup!Integrity123';
const BACKUP_DIR = path.join(__dirname, '..', 'backups');
const createdFiles = [];
let activeTransaction;

beforeEach(() => {
  activeTransaction = {
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
  };
  models.sequelize.transaction.mockResolvedValue(activeTransaction);
});

async function makeBackup(filename, options = {}) {
  const {
    withChecksum = true,
    corrupt = false,
    compressed = false,
    legacy = false,
    dataTypes = ['chats'],
    data = { chats: [] },
  } = options;
  const salt = crypto.randomBytes(32);
  const iterations = legacy ? 100000 : 600000;
  const { key, iv: nonce } = await BackupService.generateKey(PASSWORD, salt, iterations);
  const backupPayload = {
    version: legacy ? '1.0' : '2.0',
    ...(legacy ? { dataTypes } : { metadata: { dataTypes } }),
    ...Object.fromEntries(dataTypes.map((dataType) => [dataType, data[dataType] || []])),
  };
  let payload = Buffer.from(JSON.stringify(backupPayload), 'utf8');
  if (compressed) payload = gzipCompress(payload);

  let encrypted;
  let metadata = { salt: salt.toString('hex') };
  if (legacy) {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    encrypted = Buffer.concat([iv, cipher.update(payload), cipher.final()]);
    // No algorithm/iteration fields: this is the historical metadata shape.
  } else {
    encrypted = BackupService.encrypt(payload, key, nonce);
    metadata = {
      ...metadata,
      iv: nonce.toString('hex'),
      algorithm: 'aes-256-gcm',
      kdf: 'pbkdf2-sha256',
      iterations,
    };
  }

  // чексумма фиксируется ДО порчи: metadata.checksum описывает эталонный
  // шифротекст, а битый файл обязан разойтись с ним.
  const checksum = withChecksum ? sha256Hex(encrypted) : null;
  if (corrupt) {
    encrypted = Buffer.from(encrypted);
    encrypted[encrypted.length - 1] ^= 0xff;
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(path.join(BACKUP_DIR, filename), encrypted);
  createdFiles.push(filename);
  if (compressed) metadata.compressed = true;
  if (withChecksum) metadata.checksum = checksum;
  return {
    id: 'backup-integrity-test',
    userId: 'user-1',
    filename,
    metadata,
    dataTypes,
    restoreCount: 0,
    update: jest.fn(),
  };
}

afterEach(() => {
  for (const name of createdFiles) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, name)); } catch (_e) { /* уже нет */ }
  }
  createdFiles.length = 0;
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('backup path validation', () => {
  test('accepts generated backup names inside the backup directory', () => {
    expect(BackupService.getBackupPath('user-1_123.enc')).toBe(path.join(BACKUP_DIR, 'user-1_123.enc'));
  });

  test('rejects traversal and path separators from database filenames', () => {
    expect(() => BackupService.getBackupPath('../outside.enc')).toThrow('Invalid backup filename');
    expect(() => BackupService.getBackupPath('user-1\\\\outside.enc')).toThrow('Invalid backup filename');
  });
});

describe('backup data type scoping', () => {
  test('exports files by uploaderId rather than the nonexistent userId column', async () => {
    models.File.findAll.mockResolvedValue([{ toJSON: () => ({ id: 'file-1', uploaderId: 'user-1' }) }]);

    const result = await BackupService.exportData('files', 'user-1');

    expect(models.File.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { uploaderId: 'user-1' },
    }));
    expect(result).toEqual([{ id: 'file-1', uploaderId: 'user-1' }]);
  });

  test('restores only supported user settings fields', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    models.User.findByPk.mockResolvedValue({ update });

    const result = await BackupService.importData('settings', {
      notificationSettings: { push: true },
      backupSettings: { automatic: true },
      role: 'system_admin',
    }, 'user-1');

    expect(result).toEqual({ created: 0, updated: 1, errors: 0 });
    expect(update).toHaveBeenCalledWith({
      notificationSettings: { push: true },
      backupSettings: { automatic: true },
    }, {});
  });

  test('legacy contacts data is skipped instead of failing the whole restore', async () => {
    const result = await BackupService.importData('contacts', [{ id: 'legacy-chat' }], 'user-1');
    expect(result.skipped).toBe(true);
    expect(result.errors).toBe(0);
  });
});

describe('backup import security', () => {
  test('rejects generic JSON imports in production-like environments', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousAppEnv = process.env.APP_ENV;
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'production';
    const importSpy = jest.spyOn(BackupService, 'importData');
    const req = {
      body: { dataType: 'chats', data: [{ id: 'another-users-chat', title: 'tampered' }] },
      user: { id: 'user-1', role: 'patient' },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    try {
      await BackupController.import(req, res, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({
        statusCode: 403,
        code: 'BACKUP_IMPORT_DISABLED',
      }));
      expect(importSpy).not.toHaveBeenCalled();
      expect(res.status).not.toHaveBeenCalled();
    } finally {
      importSpy.mockRestore();
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousAppEnv === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = previousAppEnv;
    }
  });
});

describe('backup persistence', () => {
  beforeEach(() => {
    models.User.findByPk.mockResolvedValue({
      id: 'user-1',
      toJSON: () => ({ id: 'user-1', email: 'patient@example.test', passwordHash: 'must-not-be-exported' }),
    });
    jest.spyOn(BackupService, 'exportData').mockResolvedValue([{ id: 'chat-1' }]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('writes encrypted backup atomically with owner-only permissions before publishing the DB record', async () => {
    models.Backup.create.mockImplementation(async (record) => ({ id: 'backup-created', ...record }));
    const result = await BackupService.createBackup(
      'user-1',
      'Integrity test',
      null,
      PASSWORD,
      ['chats']
    );

    createdFiles.push(path.basename(result.path));
    expect(fs.existsSync(result.path)).toBe(true);
    // NTFS does not store POSIX permission bits, so this assertion is POSIX-only.
    if (process.platform !== 'win32') {
      expect(fs.statSync(result.path).mode & 0o777).toBe(0o600);
    }
    expect(result.backup.status).toBe('completed');
    expect(result.backup.encrypted).toBe(true);
    expect(result.backup.filename).toMatch(/^user-1_[0-9a-f-]+\.enc$/i);
    expect(result.backup.metadata.algorithm).toBe('aes-256-gcm');
    expect(result.backup.metadata.checksum).toBe(sha256Hex(fs.readFileSync(result.path)));
    expect(models.Backup.create).toHaveBeenCalledTimes(1);
  });

  test('a newly created encrypted backup restores the exact selected data types', async () => {
    models.Backup.create.mockImplementation(async (record) => ({ id: 'backup-roundtrip', ...record }));
    const created = await BackupService.createBackup(
      'user-1',
      'Round-trip test',
      null,
      PASSWORD,
      ['chats']
    );
    createdFiles.push(path.basename(created.path));

    const record = {
      ...created.backup,
      restoreCount: 0,
      update: jest.fn(),
    };
    models.Backup.findByPk.mockResolvedValue(record);
    const importSpy = jest.spyOn(BackupService, 'importData').mockResolvedValue({ created: 1 });

    const restored = await BackupService.restoreBackup(record.id, PASSWORD);

    expect(restored.success).toBe(true);
    expect(importSpy).toHaveBeenCalledTimes(1);
    expect(importSpy).toHaveBeenCalledWith('chats', [{ id: 'chat-1' }], 'user-1', activeTransaction);
    expect(activeTransaction.commit).toHaveBeenCalledTimes(1);
    expect(activeTransaction.rollback).not.toHaveBeenCalled();
  });

  test('removes ciphertext if the database record cannot be committed', async () => {
    const before = new Set(fs.readdirSync(BACKUP_DIR));
    models.Backup.create.mockRejectedValue(new Error('database unavailable'));

    await expect(BackupService.createBackup(
      'user-1',
      'Failed persistence',
      null,
      PASSWORD,
      ['chats']
    )).rejects.toThrow('database unavailable');

    const after = fs.readdirSync(BACKUP_DIR);
    expect(after.filter((filename) => !before.has(filename))).toEqual([]);
  });
});

describe('backup integrity (этап 6: SHA-256 чексуммы)', () => {
  test('positive: чексумма совпала — restore проходит до конца', async () => {
    const record = await makeBackup('int-ok.enc');
    models.Backup.findByPk.mockResolvedValue(record);
    models.User.findByPk.mockResolvedValue({ id: 'user-1' });
    jest.spyOn(BackupService, 'importData').mockResolvedValue({ created: 0, updated: 0, errors: 0 });
    const res = await BackupService.restoreBackup(record.id, PASSWORD);
    expect(res.success).toBe(true);
    expect(record.update).toHaveBeenCalled();
  });

  test('битый файл — 422 INTEGRITY_ERROR, до update дело не доходит', async () => {
    const record = await makeBackup('int-corrupt.enc', { corrupt: true });
    models.Backup.findByPk.mockResolvedValue(record);
    await expect(BackupService.restoreBackup(record.id, PASSWORD)).rejects.toMatchObject({
      statusCode: 422,
      code: 'INTEGRITY_ERROR',
    });
    expect(record.update).not.toHaveBeenCalled();
    // Integrity is checked before opening a transaction; corrupt ciphertext
    // must fail fast without acquiring database resources.
    expect(models.sequelize.transaction).not.toHaveBeenCalled();
    expect(activeTransaction.rollback).not.toHaveBeenCalled();
    expect(activeTransaction.commit).not.toHaveBeenCalled();
  });

  test('старый бэкап без чексуммы — проверка пропускается, restore работает', async () => {
    const record = await makeBackup('int-legacy.enc', { withChecksum: false });
    models.Backup.findByPk.mockResolvedValue(record);
    models.User.findByPk.mockResolvedValue({ id: 'user-1' });
    jest.spyOn(BackupService, 'importData').mockResolvedValue({ created: 0, updated: 0, errors: 0 });
    const res = await BackupService.restoreBackup(record.id, PASSWORD);
    expect(res.success).toBe(true);
  });

  test('сжатый бэкап (gzip до шифрования) — restore разжимает и проходит', async () => {
    const record = await makeBackup('int-gzip.enc', { compressed: true });
    models.Backup.findByPk.mockResolvedValue(record);
    models.User.findByPk.mockResolvedValue({ id: 'user-1' });
    jest.spyOn(BackupService, 'importData').mockResolvedValue({ created: 0, updated: 0, errors: 0 });
    const res = await BackupService.restoreBackup(record.id, PASSWORD);
    expect(res.success).toBe(true);
    expect(record.update).toHaveBeenCalled();
  });

  test('unencrypted ZIP backups are rejected in production', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(BackupService.createZipBackup('user-1', ['chats'])).rejects.toMatchObject({
        statusCode: 403,
        code: 'BACKUP_FORMAT_DISABLED',
      });
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
    }
  });

  test('unencrypted ZIP backups are rejected in isolated staging too', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    const previousAppEnv = process.env.APP_ENV;
    process.env.NODE_ENV = 'production';
    process.env.APP_ENV = 'staging';
    try {
      await expect(BackupService.createZipBackup('user-1', ['chats'])).rejects.toMatchObject({
        statusCode: 403,
        code: 'BACKUP_FORMAT_DISABLED',
      });
    } finally {
      if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousNodeEnv;
      if (previousAppEnv === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = previousAppEnv;
    }
  });

  test('reports a partial restore instead of marking the backup as restored', async () => {
    const record = await makeBackup('int-partial-restore.enc', {
      dataTypes: ['chats'],
      data: { chats: [{ id: 'chat-1' }] },
    });
    models.Backup.findByPk.mockResolvedValue(record);
    models.User.findByPk.mockResolvedValue({ id: 'user-1' });
    jest.spyOn(BackupService, 'importData').mockResolvedValue({ created: 0, updated: 0, errors: 1 });

    await expect(BackupService.restoreBackup(record.id, PASSWORD)).rejects.toMatchObject({
      statusCode: 422,
      code: 'BACKUP_RESTORE_PARTIAL',
      details: { failedDataTypes: ['chats'] },
    });
    expect(record.update).not.toHaveBeenCalled();
  });

  test('legacy AES-CBC backup without algorithm metadata remains restorable', async () => {
    const record = await makeBackup('int-legacy-cbc.enc', { legacy: true, dataTypes: ['chats'], data: { chats: [] } });
    models.Backup.findByPk.mockResolvedValue(record);
    models.User.findByPk.mockResolvedValue({ id: 'user-1' });
    jest.spyOn(BackupService, 'importData').mockResolvedValue({ created: 0, updated: 0, errors: 0 });
    const res = await BackupService.restoreBackup(record.id, PASSWORD);
    expect(res.success).toBe(true);
  });

  test('AES-GCM authentication rejects tampering even without a legacy checksum', async () => {
    const record = await makeBackup('int-gcm-tamper.enc', { withChecksum: false, corrupt: true });
    models.Backup.findByPk.mockResolvedValue(record);
    await expect(BackupService.restoreBackup(record.id, PASSWORD)).rejects.toMatchObject({
      statusCode: 401,
      code: 'AUTHENTICATION_ERROR',
    });
  });

  test('verifyBackupPassword: битый файл не валиден, целостный — валиден', async () => {
    const ok = await makeBackup('int-verify-ok.enc');
    const corrupted = await makeBackup('int-verify-bad.enc', { corrupt: true });
    expect((await BackupService.verifyBackupPassword(ok, PASSWORD)).valid).toBe(true);
    expect((await BackupService.verifyBackupPassword(corrupted, PASSWORD)).valid).toBe(false);
  });
});

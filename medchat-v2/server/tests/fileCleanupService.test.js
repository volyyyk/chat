'use strict';

jest.mock('../src/models', () => ({
  File: { findAll: jest.fn(), findOne: jest.fn(), count: jest.fn() },
}));
jest.mock('../src/config/minio', () => ({
  minioClient: { removeObject: jest.fn(), statObject: jest.fn() },
  bucketName: 'medchat-test',
}));

const { Op } = require('sequelize');
const models = require('../src/models');
const { minioClient } = require('../src/config/minio');
const FileCleanupService = require('../src/services/fileCleanupService');

describe('FileCleanupService.cleanupExpiredFiles', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    minioClient.removeObject.mockResolvedValue();
    minioClient.statObject.mockResolvedValue({ size: 10 });
  });

  test('uses deleteAt and a 3-day fallback only for autoDelete legacy rows', async () => {
    models.File.findAll.mockResolvedValue([]);

    await FileCleanupService.cleanupExpiredFiles();

    const query = models.File.findAll.mock.calls[0][0];
    const alternatives = query.where[Op.or];

    expect(alternatives).toHaveLength(2);
    expect(alternatives[0]).toHaveProperty('deleteAt');
    expect(alternatives[0].deleteAt[Op.lte]).toBeInstanceOf(Date);
    expect(alternatives[1]).toEqual(expect.objectContaining({
      autoDelete: true,
      deleteAt: null,
      createdAt: expect.objectContaining({ [Op.lte]: expect.any(Date) }),
    }));
    expect(alternatives.some((condition) => Object.hasOwn(condition, 'deleteAfterDays'))).toBe(false);
    expect(query.where.deleted).toBe(false);
  });

  test('deletes only rows returned as expired and marks them deleted after MinIO succeeds', async () => {
    const expired = {
      id: 'expired-1',
      filename: 'old.pdf',
      storagePath: 'user-1/old.pdf',
      update: jest.fn().mockResolvedValue(),
    };
    models.File.findAll.mockResolvedValue([expired]);

    const result = await FileCleanupService.cleanupExpiredFiles();

    expect(minioClient.removeObject).toHaveBeenCalledWith('medchat-test', 'user-1/old.pdf');
    expect(expired.update).toHaveBeenCalledWith(expect.objectContaining({
      deleted: true,
      deletionReason: 'Auto-delete after 3 days',
      deletedAt: expect.any(Date),
    }));
    expect(result).toEqual(expect.objectContaining({ success: true, deletedCount: 1, errors: [] }));
  });

  test('does not mark a row deleted if MinIO removal fails', async () => {
    const expired = {
      id: 'expired-2',
      filename: 'unavailable.pdf',
      storagePath: 'user-1/unavailable.pdf',
      update: jest.fn(),
    };
    minioClient.removeObject.mockRejectedValue(new Error('storage unavailable'));
    models.File.findAll.mockResolvedValue([expired]);

    const result = await FileCleanupService.cleanupExpiredFiles();

    expect(expired.update).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ success: false, deletedCount: 0 }));
    expect(result.errors).toHaveLength(1);
  });
});


describe('FileCleanupService manual file operations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    minioClient.removeObject.mockResolvedValue();
    minioClient.statObject.mockResolvedValue({ size: 10 });
  });

  test('denies a non-owner without evaluating an ambient request object', async () => {
    models.File.findOne.mockResolvedValue({
      id: 'file-1',
      ownerId: 'owner-1',
      storagePath: 'owner-1/file.pdf',
      destroy: jest.fn(),
    });

    const result = await FileCleanupService.manualDeleteFile('file-1', 'other-user', 'requested');

    expect(result).toEqual(expect.objectContaining({ success: false, message: 'Cannot delete this file' }));
    expect(minioClient.removeObject).not.toHaveBeenCalled();
  });

  test('allows a system admin to delete another user file', async () => {
    const destroy = jest.fn().mockResolvedValue();
    models.File.findOne.mockResolvedValue({
      id: 'file-2',
      ownerId: 'owner-1',
      storagePath: 'owner-1/file.pdf',
      destroy,
    });

    const result = await FileCleanupService.manualDeleteFile(
      'file-2',
      'admin-1',
      'admin request',
      ['system_admin']
    );

    expect(result.success).toBe(true);
    expect(minioClient.removeObject).toHaveBeenCalledWith('medchat-test', 'owner-1/file.pdf');
    expect(destroy).toHaveBeenCalled();
  });

  test('denies restoring another user file unless caller is system admin', async () => {
    const update = jest.fn();
    models.File.findOne.mockResolvedValue({
      id: 'file-3',
      ownerId: 'owner-1',
      storagePath: 'owner-1/file.pdf',
      update,
    });

    const result = await FileCleanupService.restoreFile('file-3', 'other-user');

    expect(result).toEqual(expect.objectContaining({ success: false, message: 'Cannot restore this file' }));
    expect(minioClient.statObject).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  test('does not restore a DB row when its MinIO object is missing', async () => {
    const update = jest.fn();
    models.File.findOne.mockResolvedValue({
      id: 'file-4',
      ownerId: 'owner-1',
      storagePath: 'owner-1/missing.pdf',
      update,
    });
    minioClient.statObject.mockRejectedValue(new Error('NoSuchKey'));

    const result = await FileCleanupService.restoreFile('file-4', 'owner-1');

    expect(result.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });
});


describe('FileCleanupService cleanup failure reporting', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    minioClient.removeObject.mockResolvedValue();
  });

  test('reports failure when doctor file cleanup cannot remove an object', async () => {
    minioClient.removeObject.mockRejectedValue(new Error('storage unavailable'));
    models.File.findAll.mockResolvedValue([{
      id: 'doctor-file-1',
      filename: 'report.pdf',
      storagePath: 'doctor-1/report.pdf',
      update: jest.fn(),
    }]);

    const result = await FileCleanupService.cleanupDoctorFiles('doctor-1', 3);

    expect(result.success).toBe(false);
    expect(result.deletedCount).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toEqual(expect.objectContaining({ fileId: 'doctor-file-1' }));
  });

  test('reports failure when temporary file cleanup cannot remove an object', async () => {
    minioClient.removeObject.mockRejectedValue(new Error('storage unavailable'));
    models.File.findAll.mockResolvedValue([{
      id: 'temp-file-1',
      filename: 'upload.tmp',
      storagePath: 'user-1/temp/upload.tmp',
      destroy: jest.fn(),
    }]);

    const result = await FileCleanupService.cleanupTempFiles();

    expect(result.success).toBe(false);
    expect(result.deletedCount).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toEqual(expect.objectContaining({ fileId: 'temp-file-1' }));
  });
});


describe('FileCleanupService.getCleanupStatistics', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.File.count.mockResolvedValue(0);
    models.File.findAll.mockResolvedValue([]);
  });

  test('uses deleteAt windows for custom retention and matches legacy cleanup fallback', async () => {
    await FileCleanupService.getCleanupStatistics();

    expect(models.File.count).toHaveBeenCalledTimes(4);
    const [oneDay, twoDays, expired] = models.File.count.mock.calls.map(([query]) => query.where);

    expect(oneDay.deleteAt[Op.gt]).toBeInstanceOf(Date);
    expect(oneDay.deleteAt[Op.lte]).toBeInstanceOf(Date);
    expect(twoDays.deleteAt[Op.gt]).toBe(oneDay.deleteAt[Op.lte]);
    expect(twoDays.deleteAt[Op.lte].getTime()).toBeGreaterThan(twoDays.deleteAt[Op.gt].getTime());

    const expiredAlternatives = expired[Op.or];
    expect(expiredAlternatives).toHaveLength(2);
    expect(expiredAlternatives[0].deleteAt[Op.lte]).toBeInstanceOf(Date);
    expect(expiredAlternatives[1]).toEqual(expect.objectContaining({
      autoDelete: true,
      deleteAt: null,
      createdAt: expect.objectContaining({ [Op.lte]: expect.any(Date) }),
    }));
  });
});

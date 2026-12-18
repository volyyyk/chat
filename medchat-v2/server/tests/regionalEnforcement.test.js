'use strict';

/**
 * Regional policy enforcement in sensitive controllers/services (no database).
 *
 * These tests pin that an unknown jurisdiction is denied with 403 POLICY_DENIED
 * and that requested retention ranges are validated against the regional profile.
 */

const FileController = require('../src/controllers/fileController');
const DeletionCommandController = require('../src/controllers/deletionCommandController');
const BackupController = require('../src/controllers/backupController');
const ChatController = require('../src/controllers/chatController');
const relayService = require('../src/services/relayService');
const { assertAllowed } = require('../src/regional/policyEngine');

function invoke(handler, req) {
  return new Promise((resolve) => {
    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    handler(req, res, (error) => resolve({ error, res }));
  });
}

describe('regional policy enforcement', () => {
  test('relay TTL follows the regional profile and rejects unknown jurisdictions', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    expect(relayService.relayExpiryFor('ru', now).toISOString()).toBe('2026-01-04T00:00:00.000Z');
    let denied = null;
    try {
      relayService.relayExpiryFor('zz', now);
    } catch (error) {
      denied = error;
    }
    expect(denied).not.toBeNull();
    expect(denied.status).toBe(403);
    expect(denied.code).toBe('POLICY_DENIED');
  });

  test('file upload rejects an unknown jurisdiction with 403 POLICY_DENIED', async () => {
    const { error } = await invoke(FileController.upload, {
      user: { id: 'u1', role: 'doctor', jurisdiction: 'zz' },
      body: { autoDelete: 'false', deleteAfterDays: '3' },
    });
    expect(error).toBeDefined();
    expect(error.status).toBe(403);
    expect(error.code).toBe('POLICY_DENIED');
  });

  test('file upload rejects retention outside the regional hard range', async () => {
    const { error } = await invoke(FileController.upload, {
      user: { id: 'u1', role: 'doctor', jurisdiction: 'ru' },
      body: { autoDelete: 'true', deleteAfterDays: '45' },
    });
    expect(error).toBeDefined();
    expect(error.status).toBe(403);
    expect(error.code).toBe('POLICY_DENIED');
  });

  test('file retention within the regional hard range is allowed', () => {
    const decision = assertAllowed('ru', 'file_retention', 14);
    expect(decision.allowed).toBe(true);
    expect(decision.value).toBe(14);
    expect(assertAllowed(undefined, 'file_retention', null).allowed).toBe(true);
  });

  test('deletion command rejects an unknown jurisdiction with 403 POLICY_DENIED', async () => {
    const { error } = await invoke(DeletionCommandController.create, {
      user: { id: 'u1', jurisdiction: 'zz' },
      params: { id: 'm1' },
      body: { signature: 's', commandId: 'c', initiatorDeviceKeyId: 'k', signedAt: '1' },
    });
    expect(error).toBeDefined();
    expect(error.status).toBe(403);
    expect(error.code).toBe('POLICY_DENIED');
  });

  test('backup create rejects an unknown jurisdiction with 403 POLICY_DENIED', async () => {
    const { error } = await invoke(BackupController.create, {
      user: { id: 'u1', jurisdiction: 'zz' },
      body: {},
    });
    expect(error).toBeDefined();
    expect(error.status).toBe(403);
    expect(error.code).toBe('POLICY_DENIED');
  });

  test('backup export rejects an unknown jurisdiction with 403 POLICY_DENIED', async () => {
    const { error } = await invoke(BackupController.export, {
      user: { id: 'u1', jurisdiction: 'zz' },
      body: {},
    });
    expect(error).toBeDefined();
    expect(error.status).toBe(403);
    expect(error.code).toBe('POLICY_DENIED');
  });

  test('chat creation rejects an unknown jurisdiction and out-of-range file retention', async () => {
    const unknown = await invoke(ChatController.create, {
      user: { id: 'u1', role: 'doctor', jurisdiction: 'zz' },
      body: { doctorId: 'd1', patientId: 'p1', fileRetentionDays: 3 },
    });
    expect(unknown.error).toBeDefined();
    expect(unknown.error.status).toBe(403);
    expect(unknown.error.code).toBe('POLICY_DENIED');

    const outOfRange = await invoke(ChatController.create, {
      user: { id: 'u1', role: 'doctor', jurisdiction: 'ru' },
      body: { doctorId: 'd1', patientId: 'p1', fileRetentionDays: 45 },
    });
    expect(outOfRange.error).toBeDefined();
    expect(outOfRange.error.status).toBe(403);
    expect(outOfRange.error.code).toBe('POLICY_DENIED');
  });

  test('MLS group creation rejects an unknown jurisdiction and out-of-range file retention', async () => {
    const unknown = await invoke(ChatController.createGroup, {
      user: { id: 'u1', role: 'doctor', jurisdiction: 'zz' },
      body: { participantUserIds: ['u2'] },
    });
    expect(unknown.error).toBeDefined();
    expect(unknown.error.status).toBe(403);
    expect(unknown.error.code).toBe('POLICY_DENIED');

    const outOfRange = await invoke(ChatController.createGroup, {
      user: { id: 'u1', role: 'doctor', jurisdiction: 'ru' },
      body: { participantUserIds: ['u2'], fileRetentionDays: 45 },
    });
    expect(outOfRange.error).toBeDefined();
    expect(outOfRange.error.status).toBe(403);
    expect(outOfRange.error.code).toBe('POLICY_DENIED');
  });
});

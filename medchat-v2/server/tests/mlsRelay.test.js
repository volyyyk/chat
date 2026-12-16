/**
 * MLS relay input validation (no database needed).
 * Full state-machine coverage runs in tests/postgres/mlsRelay.pg.test.js.
 */

process.env.DB_NAME = process.env.DB_NAME || 'medchat_it_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ci-test-secret-1234';

jest.mock('../src/models', () => ({
  sequelize: { transaction: jest.fn() },
  MlsKeyPackage: {},
  MlsGroup: {},
  MlsGroupMember: {},
  MlsMessage: {},
  MlsMessageReceipt: {},
  User: {},
  Doctor: {},
  Patient: {},
  Chat: {},
  ChatParticipant: {},
}));

const mlsRelay = require('../src/services/mlsRelayService');

const user = { id: 'user-1', role: 'patient' };

describe('mlsRelayService validation', () => {
  test('rejects an unsupported ciphersuite before touching storage', async () => {
    await expect(
      mlsRelay.publishKeyPackage({
        user,
        deviceId: 'device-1',
        ciphersuite: 0x9999,
        keyPackage: 'AAAA',
        keyPackageRef: 'BBBB',
      })
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CIPHERSUITE', statusCode: 400 });
  });

  test('rejects malformed device ids and payloads', async () => {
    await expect(
      mlsRelay.publishKeyPackage({
        user,
        deviceId: 'bad id!',
        ciphersuite: 1,
        keyPackage: 'AAAA',
        keyPackageRef: 'BBBB',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      mlsRelay.publishKeyPackage({
        user,
        deviceId: 'device-1',
        ciphersuite: 1,
        keyPackage: '',
        keyPackageRef: 'BBBB',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      mlsRelay.publishKeyPackage({
        user: null,
        deviceId: 'device-1',
        ciphersuite: 1,
        keyPackage: 'AAAA',
        keyPackageRef: 'BBBB',
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', statusCode: 401 });
  });

  test('rejects invalid message type, epoch, and membership changes on non-commits', async () => {
    await expect(
      mlsRelay.postMessage({
        user,
        deviceId: 'device-1',
        mlsGroupId: 'Z3JvdXA',
        messageType: 'bogus',
        epoch: 0,
        ciphertext: 'AAAA',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      mlsRelay.postMessage({
        user,
        deviceId: 'device-1',
        mlsGroupId: 'Z3JvdXA',
        messageType: 'application',
        epoch: -1,
        ciphertext: 'AAAA',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      mlsRelay.postMessage({
        user,
        deviceId: 'device-1',
        mlsGroupId: 'Z3JvdXA',
        messageType: 'proposal',
        epoch: 0,
        ciphertext: 'AAAA',
        addedDevices: [{ userId: 'u2', deviceId: 'd2', identity: 'aWQ' }],
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  test('rejects an oversized ciphertext and a missing group id', async () => {
    await expect(
      mlsRelay.postMessage({
        user,
        deviceId: 'device-1',
        mlsGroupId: 'Z3JvdXA',
        messageType: 'application',
        epoch: 0,
        ciphertext: 'A'.repeat(1024 * 1024 + 1),
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      mlsRelay.createGroup({
        user,
        deviceId: 'device-1',
        mlsGroupId: '',
        ciphersuite: 1,
        identity: 'aWQ',
      })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  test('rejects an ack without a device or message id', async () => {
    await expect(
      mlsRelay.ackMessage({ user, deviceId: '', messageId: 'm-1' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      mlsRelay.ackMessage({ user, deviceId: 'device-1', messageId: '' })
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});
